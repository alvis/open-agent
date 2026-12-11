import { ProviderFault } from '#kernel/provider-fault';

import { privilegedArguments, SUDO_PROGRAM } from '../sprite/privilege';

import { DEFAULT_EXEC_TIMEOUT_MS } from './command';
import { Sprite2ServiceControl } from './services';

import type {
  GuestChannel,
  GuestExecResult,
  GuestProcess,
  GuestServiceControl,
} from '#application/ports/guest-channel';
import type { GuestCommand } from '#domain/guest-command';

import type { SpritesApi } from './client';
import type { ExecOutcome } from './command';

const CHECK_TIMEOUT_MS = 30_000;
const MISSING_PATH_STATUS = 1;
const DIAGNOSTIC_LENGTH = 300;
const NETWORK_POLICY_MESSAGE =
  'Sprite network policy is enforced; refusing to replace its DNS configuration. No network policy was changed.';

/** binds a guest channel to one Sprite */
interface Sprite2GuestChannelParams {
  /** authenticated Sprites 2 client */
  api: SpritesApi;
  /** exact target Sprite */
  sprite: string;
  /** managed services that may be stopped and restored around a replacement */
  restorableServices: readonly string[];
}

/**
 * the Sprites 2 exec, policy and service APIs behind the guest contract;
 * every command runs through sudo, a plain one through `POST /exec` and one
 * with input or environment through a WebSocket session
 */
export class Sprite2GuestChannel implements GuestChannel {
  public readonly services: GuestServiceControl;
  readonly #api: SpritesApi;
  readonly #sprite: string;

  /**
   * binds the channel to one Sprite
   * @param params client, exact target Sprite and the services it may restore
   */
  constructor(params: Sprite2GuestChannelParams) {
    const { api, sprite, restorableServices } = params;
    this.#api = api;
    this.#sprite = sprite;
    this.services = new Sprite2ServiceControl({
      api,
      sprite,
      restorableServices,
    });
  }

  /**
   * runs a privileged command, returning a non-zero exit as a result
   * @param command command to run
   * @returns captured outcome
   */
  public async exec(command: GuestCommand): Promise<GuestExecResult> {
    const argv = commandArgv(command);
    const timeoutMs = command.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
    const outcome =
      command.input === undefined && command.environment === undefined
        ? await this.#api.exec(this.#sprite, { argv, timeoutMs })
        : await this.#api.execSession(this.#sprite, {
            argv,
            env: command.environment,
            stdin: command.input,
            timeoutMs,
          });

    return complete(this.#sprite, outcome);
  }

  /**
   * starts a privileged streaming process without a terminal
   * @param command command to start
   * @returns the running exec session
   */
  public spawn(command: GuestCommand): GuestProcess {
    return this.#api.spawn(this.#sprite, {
      argv: commandArgv(command),
      env: command.environment,
    });
  }

  /**
   * tells whether a guest path exists
   * @param path absolute guest path
   * @returns true when the path exists
   */
  public async exists(path: string): Promise<boolean> {
    const result = await this.exec({
      program: '/usr/bin/test',
      arguments: ['-e', path],
      timeoutMs: CHECK_TIMEOUT_MS,
    });
    if (result.exitCode !== 0 && result.exitCode !== MISSING_PATH_STATUS) {
      throw guestFailure(`test -e ${path}`, result);
    }

    return result.exitCode === 0;
  }

  /**
   * reads a guest file as UTF-8 text
   * @param path absolute guest path
   * @returns file contents
   */
  public async read(path: string): Promise<string> {
    const result = await this.exec({
      program: '/bin/cat',
      arguments: ['--', path],
      timeoutMs: CHECK_TIMEOUT_MS,
    });
    if (result.exitCode !== 0) {
      throw guestFailure(`cat ${path}`, result);
    }

    return result.stdout;
  }

  /** rejects when a Sprite network policy is enforced; never changes it */
  public async assertUnrestrictedNetwork(): Promise<void> {
    const policy = await this.#api.getNetworkPolicy(this.#sprite);
    if (policy.rules.length > 0) {
      throw new Error(NETWORK_POLICY_MESSAGE);
    }
  }
}

/**
 * renders a neutral command as a sudo command line
 * @param command neutral guest command
 * @returns program and arguments
 */
function commandArgv(command: GuestCommand): string[] {
  return [
    SUDO_PROGRAM,
    ...privilegedArguments(command.account, command.program, command.arguments),
  ];
}

/**
 * keeps a command's outcome only when the API returned all of its output
 * @param sprite Sprite that ran the command, for diagnostics
 * @param outcome captured outcome
 * @returns the outcome without the truncation flag
 */
function complete(sprite: string, outcome: ExecOutcome): GuestExecResult {
  if (outcome.truncated) {
    throw new ProviderFault({
      code: 'failed',
      message: `A command on Sprite ${sprite} wrote more output than the Sprites API returns, so its output was cut short`,
    });
  }

  return {
    exitCode: outcome.exitCode,
    stdout: outcome.stdout,
    stderr: outcome.stderr,
  };
}

/**
 * describes a guest check that failed
 * @param action the check, for diagnostics
 * @param result its outcome
 * @returns a failed provider fault quoting the end of stderr
 */
function guestFailure(action: string, result: GuestExecResult): ProviderFault {
  return new ProviderFault({
    code: 'failed',
    message: `${action} exited ${result.exitCode}: ${result.stderr.trim().slice(-DIAGNOSTIC_LENGTH)}`,
  });
}
