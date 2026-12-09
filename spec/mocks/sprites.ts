import { EventEmitter } from 'node:events';
import {
  access,
  chmod,
  lstat,
  mkdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';

import { vi } from 'vitest';

import { SpriteProvider } from '#adapters/drivers/providers/sprite';
import { SpriteGuestChannel } from '#adapters/drivers/providers/sprite/channel';
import { SpritesApi } from '#adapters/drivers/providers/sprite/client';
import { SpritesApiFault } from '#adapters/drivers/providers/sprite/failures';
import { toRecord } from '#adapters/drivers/providers/sprite/records';
import { sessionGuest } from '#adapters/guest/platform/session/channel';
import { HOMEBREW_GH } from '#adapters/guest/tools/accounts';
import { registry } from '#composition/registry';

import { dependencies } from './dependencies';
import { standInSession } from './session';

import type { Mock } from 'vitest';

import type { ServiceAction } from '#adapters/drivers/providers/sprite/client';
import type {
  SpriteRecord,
  SpriteService,
} from '#adapters/drivers/providers/sprite/wire';
import type { SessionGuest } from '#adapters/guest/platform/session/channel';
import type { ProviderDriver } from '#application/ports/drivers';
import type {
  GuestExecResult,
  GuestProcess,
} from '#application/ports/guest-channel';
import type { SetupSession } from '#application/ports/session';
import type { WorkstationRecord } from '#domain/workstation';

// the agent services core lets a provider stop and restore, as core binds them
const restorableServices = Object.values(registry.agents).map(
  ({ service }) => service.name,
);

/** what a guest command carries besides its program and arguments */
export interface GuestExecOptions {
  /** standard input written before it closes */
  input?: string | Uint8Array;
  /** environment variables */
  env?: Readonly<Record<string, string>>;
}

/** runs one guest command, with its input when it has one */
export type GuestExecute = (
  file: string,
  args?: string[],
  options?: GuestExecOptions,
) => Promise<GuestExecResult>;

/** the guest filesystem below a spec's root, to seed and read its guest */
export interface GuestFiles {
  /** tells whether a guest path exists */
  exists: (path: string) => Promise<boolean>;
  /** reads a guest file */
  readFile: {
    (path: string, encoding: 'utf8'): Promise<string>;
    (path: string): Promise<Buffer>;
  };
  /** reads a guest file as JSON */
  readJSON: <T = unknown>(path: string) => Promise<T>;
  /** writes a guest file, making the directories above it */
  writeFile: (
    path: string,
    contents: string | Buffer,
    options?: { mode?: number },
  ) => Promise<void>;
  /** writes a value as JSON */
  writeJSON: (path: string, value: unknown) => Promise<void>;
  /** makes a guest directory */
  mkdir: (
    path: string,
    options?: { recursive?: boolean; mode?: number },
  ) => Promise<void>;
  /** removes a guest path */
  rm: (
    path: string,
    options?: { recursive?: boolean; force?: boolean },
  ) => Promise<void>;
}

/** a Sprite the Sprites client answers from an isolated local filesystem */
export interface FilesystemSprite extends SpriteRecord {
  /** the client this Sprite's exec and service calls go through */
  api: SpritesApi;
  /** the guest filesystem, to seed and read a spec's guest */
  files: GuestFiles;
  /** every command the Sprite ran */
  exec: GuestExecuteMock;
}

/** a service a Sprite stand-in holds under its name */
export type HeldService = Omit<SpriteService, 'name'>;

/** a recorded guest command runner */
export type GuestExecuteMock = Mock<GuestExecute>;

/** inputs for a Sprite backed by an isolated local filesystem */
export interface FilesystemSpriteParams {
  root: string;
  /** the workstation's name, `temporary` unless given */
  name?: string;
  /** answers every command other than the guest file programs */
  execute?: GuestExecute;
}

/** one observed native command response in execution order */
export interface NativeCommandResponse {
  argv: string[];
  result: GuestExecResult;
}

/** privilege program every guest command runs behind */
const SUDO = '/usr/bin/sudo';
/** program a command runs behind to drop to an account */
const RUNUSER = '/usr/sbin/runuser';
/** the command the service control runs to wake the Sprite */
const WAKE_PROGRAM = '/bin/true';
/** name the root write program runs under */
const WRITE_NAME = 'oa-write';
/** name a plan's file step runs its check and install under */
const FILE_STEP_NAME = 'oa-file';
/** how a file step's install program begins, where its check tests the file */
const FILE_INSTALL_START = 'umask';
/** name the home files program runs under */
const HOME_FILES_NAME = 'oa-home-files';
/** name the shell startup file read runs under */
const STARTUP_READ_NAME = 'oa-read-startup';
/** name the release guard's read runs under */
const RELEASE_NAME = 'open-agent-release';
/** status the release guard's read exits with when nothing is recorded */
const ABSENT_STATUS = 3;
/** status the startup file read exits with for a link */
const LINKED_STATUS = 3;
/** the radix the write program reads a mode in */
const OCTAL = 8;
/** mode the home files program makes a directory with */
const PRIVATE_DIRECTORY_MODE = 0o700;
/** mode the home files program writes a file with */
const PRIVATE_FILE_MODE = 0o600;
/** status the API answers for a service it does not hold */
const NOT_FOUND_STATUS = 404;

const channels = new WeakMap<FilesystemSprite, SpriteGuestChannel>();
/** the latest stand-in for each Sprite name, which every client reaches */
const standIns = new Map<string, FilesystemSprite>();
/** the services each held Sprite name has */
const heldServices = new Map<string, Map<string, HeldService>>();

/**
 * presents a Sprite stand-in through the Sprite driver's guest channel,
 * reusing one channel per Sprite so every caller acts on the same target
 * @param sprite Sprite stand-in
 * @returns the driver channel bound to the stand-in
 */
export function guestOf(sprite: FilesystemSprite): SpriteGuestChannel {
  const existing = channels.get(sprite);
  if (existing) {
    return existing;
  }
  const channel = new SpriteGuestChannel({
    api: sprite.api,
    sprite: sprite.name,
    restorableServices,
  });
  channels.set(sprite, channel);

  return channel;
}

/**
 * presents a Sprite stand-in through a setup session's guest channel, whose
 * commands, and the secrets they take as input, reach the stand-in's exec
 * @param sprite Sprite stand-in
 * @returns the session channel over the stand-in's driver channel
 */
export function sessionGuestOf(sprite: FilesystemSprite): SessionGuest {
  const channel = guestOf(sprite);

  return sessionGuest(standInSession(channel), channel, channel.services);
}

/**
 * keeps the Sprite's services in memory: a defined service runs, a stopped
 * one stops, a deleted one is gone; any Sprites client reaches them by the
 * Sprite's name
 * @param sprite Sprite stand-in
 * @returns the services the stand-in holds, by name
 */
export function holdServices(
  sprite: FilesystemSprite,
): Map<string, HeldService> {
  const services = new Map<string, HeldService>();
  heldServices.set(sprite.name, services);
  const { prototype } = SpritesApi;
  vi.spyOn(prototype, 'listServices').mockImplementation(async (name) =>
    [...servicesOf(name)].map(([service, held]) => ({
      ...held,
      name: service,
    })),
  );
  vi.spyOn(prototype, 'getService').mockImplementation(
    async (name, service) => ({
      ...heldService(name, service),
      name: service,
    }),
  );
  vi.spyOn(prototype, 'putService').mockImplementation(
    async (name, service, definition) => {
      servicesOf(name).set(service, {
        ...definition,
        args: definition.args ?? [],
        needs: definition.needs ?? [],
        state: { name: service, status: 'running' },
      });
    },
  );
  vi.spyOn(prototype, 'controlService').mockImplementation(
    async (name, service, action) => {
      heldService(name, service).state = {
        name: service,
        status: action === 'stop' ? 'stopped' : 'running',
      };
    },
  );
  vi.spyOn(prototype, 'deleteService').mockImplementation(
    async (name, service) => {
      servicesOf(name).delete(service);
    },
  );

  return services;
}

/**
 * finds the services a Sprite stand-in holds
 * @param name the Sprite
 * @returns its services, by name
 */
function servicesOf(name: string): Map<string, HeldService> {
  const services = heldServices.get(name);
  if (!services) {
    throw new Error(`Unexpected Sprites service request for ${name}`);
  }

  return services;
}

/**
 * finds one service a Sprite stand-in holds, refusing an absent one as the
 * API does
 * @param name the Sprite
 * @param service which of its services to find
 * @returns its definition and state
 */
function heldService(name: string, service: string): HeldService {
  const found = servicesOf(name).get(service);
  if (!found) {
    throw new SpritesApiFault({
      code: 'failed',
      message: `Service ${service} not found`,
      status: NOT_FOUND_STATUS,
    });
  }

  return found;
}

/**
 * describes a held service that runs
 * @param argv the program and arguments it runs
 * @param needs the services it needs
 * @returns its definition and running state
 */
export function runningService(
  argv: readonly string[],
  needs: readonly string[] = [],
): HeldService {
  const [cmd = '', ...args] = argv;

  return {
    cmd,
    args,
    needs: [...needs],
    state: { name: cmd, status: 'running' },
  };
}

/**
 * lists the services a Sprite stand-in was asked to act on, in order
 * @param sprite Sprite stand-in
 * @param action stop, restart, or delete for a removal
 * @returns each service's name
 */
export function servicesActedOn(
  sprite: FilesystemSprite,
  action: ServiceAction | 'delete',
): string[] {
  const { prototype } = SpritesApi;
  const calls =
    action === 'delete'
      ? vi.mocked(prototype.deleteService).mock.calls
      : vi
          .mocked(prototype.controlService)
          .mock.calls.filter(([, , acted]) => acted === action);

  return calls
    .filter(([name]) => name === sprite.name)
    .map(([, service]) => service);
}

/**
 * presents a Sprites client through the Sprite provider driver
 * @param api Sprites client
 * @returns the driver bound to the client
 */
export function providerOf(api: SpritesApi): ProviderDriver {
  return new SpriteProvider({
    api,
    sprites: new WeakMap(),
    channels: new Map(),
    restorableServices,
  });
}

/**
 * binds a provider to one Sprite stand-in and returns the record it would
 * have listed, so provider calls on the record reach the stand-in without
 * another lookup
 * @param sprite Sprite stand-in
 * @returns the bound provider, the workstation record for the stand-in and its setup connection
 */
export function workstationOf(sprite: FilesystemSprite): {
  provider: ProviderDriver;
  workstation: WorkstationRecord;
  connection: SetupSession;
} {
  const workstation = toRecord(sprite);
  const provider = new SpriteProvider({
    api: sprite.api,
    sprites: new WeakMap([[workstation, sprite]]),
    channels: new Map([[workstation.id, guestOf(sprite)]]),
    restorableServices,
  });

  return {
    provider,
    workstation,
    connection: dependencies.guest.session.connect({
      provider,
      workstation,
    }),
  };
}

/**
 * creates a Sprite whose client performs real temporary-file operations: the
 * guest files a spec seeds live below the root, and the guest file programs
 * and file checks setup runs through exec are carried out there too
 * @param params temporary root and optional answer to every other command
 * @returns Sprite whose guest paths are rooted in the temporary directory
 */
export function createFilesystemSprite(
  params: FilesystemSpriteParams,
): FilesystemSprite {
  const {
    root,
    name = 'temporary',
    execute = executeNativeConfiguration,
  } = params;
  const api = new SpritesApi('test-token');
  const sprite: FilesystemSprite = {
    id: '',
    name,
    status: 'running',
    labels: [],
    api,
    files: rootedFiles(root),
    exec: vi.fn<GuestExecute>(async (file, args = [], options) => {
      const command = guestCommand(file, args);

      return (
        (await emulateStartupRead(root, command)) ??
        (await emulateGuestFiles(root, command, options?.input)) ??
        (await emulateFileQuery(root, command)) ??
        execute(file, args, options)
      );
    }),
  };
  standIns.set(name, sprite);
  routeToStandIns();

  return sprite;
}

/**
 * creates a Sprite stand-in for a spec that seeds no guest file, its guest
 * root an absent temporary directory
 * @param name what the Sprite is called, which routes API calls to it
 * @param execute answers every command other than the guest file programs
 * @returns the stand-in
 */
export function spriteNamed(
  name: string,
  execute?: GuestExecute,
): FilesystemSprite {
  return createFilesystemSprite({
    root: join(tmpdir(), 'open-agent-unseeded-sprite'),
    name,
    ...(execute && { execute }),
  });
}

/**
 * finds the Sprite stand-in a request names
 * @param name the Sprite
 * @returns its stand-in
 */
function standInOf(name: string): FilesystemSprite {
  const sprite = standIns.get(name);
  if (!sprite) {
    throw new Error(`Unexpected Sprites request for ${name}`);
  }

  return sprite;
}

/**
 * runs a command on a Sprite stand-in through its exec as it is when the
 * command runs, so a spec may replace it; the wake the service API needs
 * succeeds at once
 * @param name the Sprite
 * @param argv program and arguments
 * @param options input and environment
 * @returns the command's outcome
 */
async function outcomeOn(
  name: string,
  argv: readonly string[],
  options?: GuestExecOptions,
): Promise<GuestExecResult> {
  const [file = '', ...args] = argv;

  return argv.length === 1 && file === WAKE_PROGRAM
    ? succeeded()
    : standInOf(name).exec(file, args, options);
}

/**
 * answers, for every Sprites client, the exec, label, URL and policy
 * requests that name a Sprite stand-in
 */
function routeToStandIns(): void {
  const { prototype } = SpritesApi;
  vi.spyOn(prototype, 'exec').mockImplementation(
    async (name, { argv, env, stdin }) =>
      outcomeOn(
        name,
        argv,
        env || stdin !== undefined
          ? {
              ...(env && { env }),
              ...(stdin !== undefined && { input: stdin }),
            }
          : undefined,
      ),
  );
  vi.spyOn(prototype, 'spawn').mockImplementation((_name, { argv }) => {
    throw new Error(`Unexpected Sprite spawn: ${argv.join(' ')}`);
  });
  vi.spyOn(prototype, 'getNetworkPolicy').mockResolvedValue({ rules: [] });
  vi.spyOn(prototype, 'updateLabels').mockImplementation(async (name, labels) =>
    Object.assign(standInOf(name), { labels }),
  );
  vi.spyOn(prototype, 'updateUrlSettings').mockImplementation(async (name) => {
    standInOf(name);
  });
}

/**
 * presents a directory as a guest filesystem
 * @param root directory standing for the guest filesystem
 * @returns the guest file operations below the root
 */
function rootedFiles(root: string): GuestFiles {
  function readRootFile(path: string, encoding: 'utf8'): Promise<string>;
  function readRootFile(path: string): Promise<Buffer>;
  async function readRootFile(
    path: string,
    encoding?: 'utf8',
  ): Promise<string | Buffer> {
    return encoding === 'utf8'
      ? readFile(join(root, path), encoding)
      : readFile(join(root, path));
  }
  const writeRootFile: GuestFiles['writeFile'] = async (
    path,
    contents,
    options,
  ) => {
    await mkdir(join(root, dirname(path)), { recursive: true });
    await writeFile(join(root, path), contents, options);
  };

  return {
    exists: async (path) => pathExists(join(root, path)),
    readFile: readRootFile,
    readJSON: async <T>(path: string): Promise<T> =>
      JSON.parse(await readRootFile(path, 'utf8')) as T,
    writeFile: writeRootFile,
    writeJSON: async (path, value) =>
      writeRootFile(path, JSON.stringify(value)),
    mkdir: async (path, options) => {
      await mkdir(join(root, path), options);
    },
    rm: async (path, options) => {
      await rm(join(root, path), options);
    },
  };
}

/**
 * tells whether a local path exists
 * @param path local path
 * @returns true when it exists
 */
async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);

    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }

    return false;
  }
}

/**
 * carries out the channel's own file checks below the root: `test -e` and
 * `cat --`
 * @param root directory standing for the guest filesystem
 * @param command the guest command with its privilege prefix stripped
 * @returns the check's outcome, or nothing when the command is another
 */
async function emulateFileQuery(
  root: string,
  command: readonly string[],
): Promise<GuestExecResult | undefined> {
  const [program, flag, path = ''] = command;
  if (program === '/usr/bin/test' && flag === '-e') {
    return (await pathExists(join(root, path))) ? succeeded() : notInPlace();
  }
  if (program === '/bin/cat' && flag === '--') {
    try {
      return succeeded(await readFile(join(root, path), 'utf8'));
    } catch {
      return {
        stdout: '',
        stderr: `cat: ${path}: No such file or directory\n`,
        exitCode: 1,
      };
    }
  }

  return undefined;
}

/**
 * lists the guest files a Sprite stand-in's exec wrote, in order: root files
 * the write program replaced and home files the home files program wrote
 * @param sprite Sprite stand-in from {@link createFilesystemSprite}
 * @returns each written guest path
 */
export function writtenPaths(sprite: FilesystemSprite): string[] {
  return sprite.exec.mock.calls.flatMap(([file, args]) => {
    const command = guestCommand(file, args);
    const [rootPath] = programArguments(command, WRITE_NAME) ?? [];
    const [operation, , homePath] =
      programArguments(command, HOME_FILES_NAME) ?? [];
    const path = rootPath ?? (operation === 'write' ? homePath : undefined);

    return path ?? [];
  });
}
/**
 * strips the privilege and account prefixes a guest command runs behind
 * @param file guest executable the command runs
 * @param args guest argument array
 * @returns the program and its arguments
 */
function guestCommand(file: string, args: readonly string[] = []): string[] {
  let command =
    file === SUDO ? args.slice(args.indexOf('--') + 1) : [file, ...args];
  while (command[0] === RUNUSER) {
    command = command.slice(command.indexOf('--') + 1);
  }

  return command;
}

/**
 * reads the arguments of an inline shell program run under a name
 * @param command the program and its arguments
 * @param name the name the program runs under, its `$0`
 * @returns its arguments, or nothing when the command is another
 */
function programArguments(
  command: readonly string[],
  name: string,
): string[] | undefined {
  const [, flag, , named, ...rest] = command;

  // the family's shell runs a plan's programs, `/bin/sh` the channel's own
  return flag === '-c' && named === name ? rest : undefined;
}

/**
 * carries out a guest file program below the root: the root write program,
 * a plan's file step, the home files program, a root file removal and the
 * release guard's read
 * @param root directory standing for the guest filesystem
 * @param command the guest command with its privilege prefix stripped
 * @param input the command's standard input
 * @returns the program's outcome, or nothing when the command is another
 */
async function emulateGuestFiles(
  root: string,
  command: readonly string[],
  input: string | Uint8Array | undefined,
): Promise<GuestExecResult | undefined> {
  const [writePath, writeMode] = programArguments(command, WRITE_NAME) ?? [];
  const home = programArguments(command, HOME_FILES_NAME);
  const [releasePath] = programArguments(command, RELEASE_NAME) ?? [];
  const [filePath, fileMode] = programArguments(command, FILE_STEP_NAME) ?? [];
  if (filePath !== undefined && fileMode !== undefined) {
    return emulateFileStep(root, {
      install: command[2]?.startsWith(FILE_INSTALL_START) ?? false,
      path: filePath,
      mode: Number.parseInt(fileMode, OCTAL),
      contents: String(input ?? ''),
    });
  }
  if (writePath !== undefined && writeMode !== undefined) {
    await mkdir(join(root, dirname(writePath)), { recursive: true });
    await writeFile(join(root, writePath), input ?? '');
    await chmod(join(root, writePath), Number.parseInt(writeMode, OCTAL));

    return succeeded();
  }
  if (home) {
    return emulateHomeFile(root, home, input);
  }
  if (command[0] === 'rm' && command[1] === '-f' && command[2] === '--') {
    await rm(join(root, command[3] ?? ''), { force: true });

    return succeeded();
  }
  if (releasePath !== undefined) {
    try {
      return succeeded(await readFile(join(root, releasePath), 'utf8'));
    } catch {
      return { stdout: '', stderr: '', exitCode: ABSENT_STATUS };
    }
  }

  return undefined;
}

/**
 * carries out the shell startup file read below the root, printing nothing
 * for an absent file
 * @param root directory standing for the guest filesystem
 * @param command the guest command with its privilege prefix stripped
 * @returns the read's outcome, or nothing when the command is another
 */
async function emulateStartupRead(
  root: string,
  command: readonly string[],
): Promise<GuestExecResult | undefined> {
  const [path] = programArguments(command, STARTUP_READ_NAME) ?? [];

  if (path === undefined) {
    return undefined;
  }
  const target = join(root, path);

  return (await lstat(target).then(
    (entry) => entry.isSymbolicLink(),
    () => false,
  ))
    ? { stdout: '', stderr: '', exitCode: LINKED_STATUS }
    : succeeded(await readFile(target, 'utf8').catch(() => ''));
}

/**
 * carries out a plan's file step below the root: its install writes the
 * file with its mode, its check passes once the file holds the contents with
 * that mode
 * @param root directory standing for the guest filesystem
 * @param step whether it installs, and the path, mode and contents
 * @param step.install whether the step installs rather than checks
 * @param step.path where on the guest the file lives
 * @param step.mode permission bits the file must carry
 * @param step.contents text the step's input carries
 * @returns the program's outcome
 */
async function emulateFileStep(
  root: string,
  step: { install: boolean; path: string; mode: number; contents: string },
): Promise<GuestExecResult> {
  const target = join(root, step.path);
  if (step.install) {
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, step.contents);
    await chmod(target, step.mode);

    return succeeded();
  }
  try {
    const [{ mode }, contents] = await Promise.all([
      stat(target),
      readFile(target, 'utf8'),
    ]);

    return (mode & 0o777) === step.mode && contents === step.contents
      ? succeeded()
      : notInPlace();
  } catch {
    return notInPlace();
  }
}

/**
 * carries out the home files program below the root; like the program, a
 * write needs its parent directory already made
 * @param root directory standing for the guest filesystem
 * @param home the operation, the home and the path inside it
 * @param input the written contents
 * @returns the program's outcome
 */
async function emulateHomeFile(
  root: string,
  home: readonly string[],
  input: string | Uint8Array | undefined,
): Promise<GuestExecResult> {
  const [operation, , path = ''] = home;
  const target = join(root, path);
  switch (operation) {
    case 'mkdir':
      await mkdir(target, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
      await chmod(target, PRIVATE_DIRECTORY_MODE);

      return succeeded();
    case 'write':
      try {
        await stat(dirname(target));
      } catch {
        return refused(`${dirname(path)} is not the account's own directory`);
      }
      // the program replaces the file with a private temporary one
      await writeFile(target, input ?? '');
      await chmod(target, PRIVATE_FILE_MODE);

      return succeeded();
    case 'remove':
      await rm(target, { force: true });

      return succeeded();
    default:
      return refused(`unknown operation ${operation}`);
  }
}

/**
 * the outcome of a program that succeeded
 * @param stdout what it printed
 * @returns a zero exit with the output
 */
function succeeded(stdout = ''): GuestExecResult {
  return { stdout, stderr: '', exitCode: 0 };
}

/**
 * the outcome of the home files program refusing a change
 * @param reason why it refused
 * @returns a failed exit naming the reason
 */
function refused(reason: string): GuestExecResult {
  return { stdout: '', stderr: `home files: ${reason}\n`, exitCode: 1 };
}

/**
 * builds the silent failure a file step's check exits with
 * @returns a check that found the file not in place
 */
function notInPlace(): GuestExecResult {
  return { stdout: '', stderr: '', exitCode: 1 };
}

/**
 * supplies canned results for a bounded sequence of native harness calls
 * @param responses observed command arguments and native results
 * @returns recorded command runner with numeric-account responses
 */
export function createNativeCommandExecutor(
  responses: readonly NativeCommandResponse[],
): GuestExecuteMock {
  const pending = [...responses];

  return vi.fn<GuestExecute>(async (file, args = []) => {
    const harnessIndex = args.findIndex((argument) =>
      ['claude', 'codex', 'git', 'jj', HOMEBREW_GH].includes(argument),
    );
    if (file === SUDO && harnessIndex >= 0) {
      const expected = pending.shift();
      const argv = args.slice(harnessIndex);
      if (!expected || JSON.stringify(argv) !== JSON.stringify(expected.argv)) {
        throw new Error(`Unexpected native command: ${argv.join(' ')}`);
      }

      return expected.result;
    }

    return executeNativeConfiguration(file, args);
  });
}

/**
 * supplies the numeric guest account identities native configuration reads
 * @param file guest executable the command runs
 * @param args guest argument array
 * @returns numeric guest account identity
 */
export async function executeNativeConfiguration(
  file: string,
  args: string[] = [],
): Promise<GuestExecResult> {
  const [program, flag, account] = args.slice(-3);
  if (
    file === SUDO &&
    args.includes('--') &&
    program === '/usr/bin/id' &&
    ['-u', '-g'].includes(flag ?? '')
  ) {
    return succeeded(account === 'sprite' ? '1001\n' : '1000\n');
  }
  throw new Error(`Unexpected guest command: ${file} ${args.join(' ')}`);
}

/**
 * stands in for a guest process whose exec session fails to open, as a lost
 * transport would: it reports the failure once observed, and killing it
 * reports its exit
 * @returns the failing process
 */
export function failedGuestProcess(): GuestProcess {
  const events = new EventEmitter();
  const process = Object.assign(events, {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: (): void => {
      events.emit('exit', 1);
    },
  });
  queueMicrotask(() =>
    process.emit('error', new Error('The exec session failed to open')),
  );

  return process;
}
