import { EventEmitter } from 'node:events';
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { parseAPIError } from '@fly/sprites';
import { describe, expect, it, vi } from 'vitest';

import { CLAUDE_WORK_HOOKS } from '#adapters/drivers/harnesses/claude/hooks';
import { CLAUDE_SETTINGS } from '#adapters/drivers/harnesses/claude/paths';
import { CODEX_WORK_HOOKS } from '#adapters/drivers/harnesses/codex/hooks';
import { CODEX_HOOKS } from '#adapters/drivers/harnesses/codex/paths';
import { mergeWorkHooks } from '#adapters/drivers/harnesses/shared/hooks';
import { SpriteGuestChannel } from '#adapters/drivers/providers/sprite/channel';
import { SpritesApi } from '#adapters/drivers/providers/sprite/client';
import { sdkFailure } from '#adapters/drivers/providers/sprite/failures';
import {
  MANAGED_LABEL,
  SCHEMA_LABEL,
  mergeMetadataLabels,
} from '#adapters/drivers/providers/sprite/labels';
import { AWAKE_COMMAND } from '#adapters/guest/platform/awake';
import { ENVIRONMENT_PATH } from '#adapters/guest/platform/layout';
import { awakeHookCommand } from '#application/catalog/awake';
import { doctorWorkstation, showWorkstation } from '#application/inspection';
import { runCommand } from '#application/workstation';
import { chooseWorkstationAction } from '#application/workstation/actions';
import { resultExitCode } from '#cli/exit';
import { prepareResult, writePreparedResult } from '#cli/output';
import { projectResult } from '#cli/output/project';
import { serializeResult } from '#cli/serialization';
import { summarizeProfile } from '#domain/recorded';

import { OperationContext } from '#kernel/operation';

import { rememberSecret } from '#kernel/redaction';

import { OPEN_AGENT_VERSION } from '#kernel/version';

import { ESCAPE } from '../fixtures/control-characters';
import { environmentOf } from '../fixtures/environment';
import { driveInk } from '../fixtures/ink';
import { profileWith } from '../fixtures/profile';

import { dependencies } from '../mocks/dependencies';
import {
  createFilesystemSprite,
  holdServices,
  providerOf,
  runningService,
  writtenPaths,
} from '../mocks/sprites';

import type { Mock } from 'vitest';

import type { WorkHooks } from '#adapters/drivers/harnesses/shared/hooks';
import type { GuestProcess } from '#application/ports/guest-channel';

import type { FilesystemSprite, GuestExecute } from '../mocks/sprites';

// setup's root session is a framed guest shell only the live specs open
vi.mock(
  '#adapters/guest/platform/session/open',
  async () => import('../mocks/session'),
);

/**
 * a streaming guest program no spec here reaches: it never starts, and fails
 * as a lost transport would, after the caller has begun to listen
 */
class UnreachedProcess extends EventEmitter implements GuestProcess {
  public readonly stdin = new PassThrough();
  public readonly stdout = new PassThrough();
  public readonly stderr = new PassThrough();

  /**
   * reports the failure on the next turn
   * @param argv the program and its arguments
   */
  constructor(argv: readonly string[]) {
    super();
    queueMicrotask(() =>
      this.emit('error', new Error(`Unexpected spawn: ${argv.join(' ')}`)),
    );
  }

  /** closes its output and reports the exit a killed program would */
  public kill(): void {
    this.stdout.end();
    this.stderr.end();
    queueMicrotask(() => this.emit('exit', 137));
  }
}

/** the profile the installed workstation recorded */
const PROFILE = profileWith({
  network: false,
  exitNode: false,
  cliproxyapi: false,
});

/** what df prints for a 20 GB filesystem two thirds full */
const MEASURE = [
  'Filesystem     1024-blocks     Used Available Capacity Mounted on',
  '/dev/vdb          20971520 13736345   7235175      66% /',
].join('\n');

/**
 * creates a managed SDK boundary with one installed disposable workstation
 * @param root isolated guest filesystem root
 * @param ready whether the guest serves ready service and endpoint evidence
 * @param measure what df prints for the storage path; null when it fails
 * @returns provider client, managed Sprite and the guest's answer to every
 * command other than a file program
 */
async function installedSprite(
  root: string,
  ready = false,
  measure: string | null = MEASURE,
): Promise<{
  client: SpritesApi;
  sprite: FilesystemSprite;
  execute: Mock<GuestExecute>;
}> {
  const client = new SpritesApi('fm2_test-org-key');
  const agentEnvironment = {
    ok: true,
    serverVersion: '0.0.46-nightly.20261014.3118',
    orchestrationProtocolVersion: 2,
  };
  const execute = vi.fn<GuestExecute>(async (_file, args) => {
    const isStorage = args.includes('oa-storage');

    return {
      stdout: isStorage
        ? (measure ?? '')
        : ready && args.includes('/usr/bin/curl')
          ? `${JSON.stringify(agentEnvironment)}\n200`
          : '[]',
      stderr: '',
      exitCode: isStorage && measure === null ? 1 : 0,
    };
  });
  const sprite = Object.assign(createFilesystemSprite({ root, execute }), {
    id: 'sprite-temporary',
    organization: 'test-org',
    // set up by this release, so a section run leaves its labels as they are
    labels: mergeMetadataLabels([MANAGED_LABEL, SCHEMA_LABEL], {
      setup: 'ready',
      profile: summarizeProfile(PROFILE),
      version: OPEN_AGENT_VERSION,
    }),
    url: 'https://temporary.sprites.app',
    status: 'running',
  });
  // Claude's initialization probe streams; its failure leaves the rest
  vi.spyOn(SpriteGuestChannel.prototype, 'spawn').mockImplementation(
    ({ program, arguments: args }) => new UnreachedProcess([program, ...args]),
  );
  const services = holdServices(sprite);
  if (ready) {
    services.set(
      't3-code',
      runningService(['/opt/open-agent/drivers/agents/t3/launcher.sh']),
    );
    services.set(
      'open-agent-cron',
      runningService(['/opt/open-agent/update-schedule']),
    );
  }
  vi.spyOn(client, 'listSprites').mockResolvedValue([sprite]);
  vi.spyOn(client, 'getSprite').mockResolvedValue(sprite);
  vi.spyOn(client, 'deleteSprite').mockResolvedValue(undefined);
  await sprite.files.writeFile(
    ENVIRONMENT_PATH,
    JSON.stringify(environmentOf(PROFILE)),
  );
  if (ready) {
    const hooks = (owned: WorkHooks): Record<string, unknown> =>
      mergeWorkHooks(
        {},
        { owned, command: awakeHookCommand({ awakeCommand: AWAKE_COMMAND }) },
      );
    await sprite.files.mkdir('/home/agent/.claude', { recursive: true });
    await sprite.files.mkdir('/home/agent/.codex', { recursive: true });
    await sprite.files.writeFile(
      CLAUDE_SETTINGS,
      JSON.stringify({ hooks: hooks(CLAUDE_WORK_HOOKS) }),
    );
    await sprite.files.writeFile(
      CODEX_HOOKS,
      JSON.stringify({ hooks: hooks(CODEX_WORK_HOOKS) }),
    );
  }

  return { client, sprite, execute };
}

/**
 * creates a managed SDK boundary whose guest mints one pairing code
 * @param root isolated guest filesystem root
 * @param pairingCode the code the agent's pairing command prints
 * @returns provider client and the guest's answer to every command other
 * than a file program
 */
async function managedSprite(
  root: string,
  pairingCode: string,
): Promise<{ client: SpritesApi; execute: Mock<GuestExecute> }> {
  const client = new SpritesApi('fm2_test-org-key');
  const execute = vi.fn<GuestExecute>(async () => ({
    stdout: `Token: ${pairingCode}\nExpires: 2099-01-01T00:00:00Z\n`,
    stderr: '',
    exitCode: 0,
  }));
  const sprite = Object.assign(
    createFilesystemSprite({ root, name: 'primary', execute }),
    {
      id: 'sprite-primary',
      organization: 'test-org',
      labels: [MANAGED_LABEL, SCHEMA_LABEL],
      url: 'https://primary.sprites.app',
      status: 'running',
    },
  );
  vi.spyOn(client, 'getSprite').mockResolvedValue(sprite);
  // pairing reads the recorded agent from the guest environment
  await sprite.files.writeFile(
    ENVIRONMENT_PATH,
    JSON.stringify(environmentOf(PROFILE)),
  );

  return { client, execute };
}

describe('cmd:show', () => {
  it('should serialize a non-Error SDK rejection as one redacted JSON failure', async () => {
    const privateRejection = 'sdk-private-rejection';
    rememberSecret(privateRejection);
    vi.stubEnv('SPRITES_API_KEY', 'fm2_test-org-key');
    vi.spyOn(SpritesApi.prototype, 'getSprite').mockRejectedValueOnce(
      privateRejection,
    );
    const result = await runCommand(dependencies, {
      command: 'show',
      machine: 'primary',
      options: { json: true, nonInteractive: true, localCredentials: false },
    });
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let json = '';
    let diagnostic = '';
    stdout.on('data', (chunk: Buffer) => {
      json += chunk.toString();
    });
    stderr.on('data', (chunk: Buffer) => {
      diagnostic += chunk.toString();
    });
    try {
      writePreparedResult(
        prepareResult({
          result,
          options: { json: true },
          streams: { stdout, stderr },
        }),
        { stdout, stderr },
      );
    } finally {
      stdout.destroy();
      stderr.destroy();
    }

    expect(result).toMatchObject({ command: 'show', ok: false });
    expect(json.trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(json)).toMatchObject({
      schemaVersion: 1,
      command: 'show',
      ok: false,
      error: { code: 'UNEXPECTED', machine: 'primary' },
    });
    expect(json).not.toContain('sdk-private-rejection');
    expect(diagnostic).toBe('');
  });

  it('should report the executed menu action when its provider lookup fails', async () => {
    for (const [label, command] of [
      ['Configure a section', 'setup'],
      ['Permanently terminate', 'terminate'],
    ] as const) {
      await using directory = await mkdtempDisposable(
        join(tmpdir(), 'open-agent-action-failure-'),
      );
      const { client, sprite } = await installedSprite(directory.path);
      vi.mocked(client.getSprite)
        .mockResolvedValueOnce(sprite)
        .mockRejectedValueOnce(new Error('provider lookup unavailable'));

      const observed = await driveInk(
        async (interaction) =>
          chooseWorkstationAction(dependencies, {
            request: { command: 'show', machine: 'temporary', options: {} },
            provider: providerOf(client),
            interaction,
          }),
        [
          { waitFor: 'Workstation action', input: label },
          { waitFor: `Search: ${label}`, input: '\r' },
          ...(command === 'setup'
            ? [
                { waitFor: 'Choose setup section', input: 'Managed tools' },
                { waitFor: 'Search: Managed tools', input: '\r' },
              ]
            : []),
        ],
      );

      expect(observed.matchedSteps, observed.output).toBe(
        command === 'setup' ? 4 : 2,
      );
      expect(observed.result).toMatchObject({
        command,
        ok: false,
        error: {
          code: 'UNEXPECTED',
          machine: 'temporary',
          machineId: 'sprite-temporary',
        },
      });
      expect(client.deleteSprite).not.toHaveBeenCalled();
    }
  }, 15_000);

  it('should return a ready doctor result only from current service and environment endpoint evidence', async () => {
    await using directory = await mkdtempDisposable(
      join(tmpdir(), 'open-agent-doctor-ready-'),
    );
    const { client } = await installedSprite(directory.path, true);

    const result = await doctorWorkstation(dependencies, {
      provider: providerOf(client),
      requestedName: 'temporary',
    });

    expect(result).toMatchObject({
      command: 'doctor',
      ok: true,
      data: {
        currentReadiness: {
          ready: true,
          failures: [],
          services: expect.arrayContaining([
            { name: 't3-code', state: 'running' },
            { name: 'open-agent-cron', state: 'running' },
          ]),
          native: {
            agentEnvironment: {
              ok: true,
              serverVersion: '0.0.46-nightly.20261014.3118',
              orchestrationProtocolVersion: 2,
            },
          },
        },
      },
    });
    expect(serializeResult(projectResult(result))).toMatchObject({
      schemaVersion: 1,
      command: 'doctor',
      ok: true,
      data: { currentReadiness: { ready: true } },
    });
  });

  it.each([
    {
      storage: 'nearly full',
      measure: [
        'Filesystem     1024-blocks     Used Available Capacity Mounted on',
        '/dev/vdb          20971520 20132659    838861      96% /',
      ].join('\n'),
      expected: {
        storage: {
          sizeGb: 20,
          usedGb: 19.2,
          usedPercent: 96,
          policy: { state: 'not-recorded' },
        },
        warnings: [expect.stringContaining('96% full')],
        probeFailures: [],
      },
    },
    {
      storage: 'not measurable',
      measure: null,
      expected: {
        warnings: [expect.stringContaining('storage inspection unavailable')],
        probeFailures: [{ probe: 'storage', reason: expect.any(String) }],
      },
    },
  ])(
    'should keep a doctor result ready while warning of storage that is $storage',
    async ({ measure, expected }) => {
      await using directory = await mkdtempDisposable(
        join(tmpdir(), 'open-agent-doctor-storage-'),
      );
      const { client } = await installedSprite(directory.path, true, measure);

      const result = await doctorWorkstation(dependencies, {
        provider: providerOf(client),
        requestedName: 'temporary',
      });

      expect(result).toMatchObject({
        command: 'doctor',
        ok: true,
        data: { currentReadiness: { ready: true, failures: [], ...expected } },
      });
      expect(serializeResult(projectResult(result))).toMatchObject({
        data: { currentReadiness: { ready: true, ...expected } },
      });
    },
  );

  it('should return typed failed doctor readiness from a real guest inspection', async () => {
    await using directory = await mkdtempDisposable(
      join(tmpdir(), 'open-agent-doctor-'),
    );
    const { client } = await installedSprite(directory.path);

    const result = await doctorWorkstation(dependencies, {
      provider: providerOf(client),
      requestedName: 'temporary',
    });

    expect(result).toMatchObject({
      command: 'doctor',
      ok: false,
      error: {
        code: 'PREFLIGHT',
        machine: 'temporary',
        machineId: 'sprite-temporary',
      },
      data: {
        machine: { name: 'temporary', id: 'sprite-temporary' },
        currentReadiness: {
          ready: false,
          failures: expect.arrayContaining(['T3 service']),
          skipped: expect.arrayContaining([
            'private network',
            'CLIProxyAPI gateway',
          ]),
        },
      },
    });
    expect(serializeResult(projectResult(result))).toMatchObject({
      schemaVersion: 1,
      command: 'doctor',
      ok: false,
      data: { currentReadiness: { ready: false } },
    });
  });

  it('should report a failed service probe with sibling evidence in doctor and both output modes', async () => {
    await using directory = await mkdtempDisposable(
      join(tmpdir(), 'open-agent-doctor-probe-failure-'),
    );
    const { client, sprite } = await installedSprite(directory.path);
    const secret = 'cor02-service-private-token';
    rememberSecret(secret);
    vi.mocked(sprite.api.listServices).mockRejectedValue(
      sdkFailure(
        'list the services of Sprite temporary',
        parseAPIError(
          500,
          JSON.stringify({ message: `service list failed ${secret}` }),
        ),
      ),
    );

    const result = await doctorWorkstation(dependencies, {
      provider: providerOf(client),
      requestedName: 'temporary',
    });
    expect(result).toMatchObject({
      command: 'doctor',
      ok: false,
      error: { code: 'PREFLIGHT', machineId: 'sprite-temporary' },
      data: {
        currentReadiness: {
          ready: false,
          failures: expect.arrayContaining(['services inspection unavailable']),
          probeFailures: [
            {
              probe: 'services',
              reason:
                'The Sprites API could not list the services of Sprite temporary: service list failed [REDACTED] (HTTP 500)',
            },
          ],
          network: { skipped: true },
          native: expect.any(Object),
        },
      },
    });

    for (const json of [false, true]) {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      let out = '';
      let errorOutput = '';
      stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString();
      });
      stderr.on('data', (chunk: Buffer) => {
        errorOutput += chunk.toString();
      });
      writePreparedResult(
        prepareResult({
          result,
          options: { json },
          streams: { stdout, stderr },
        }),
        { stdout, stderr },
      );
      stdout.destroy();
      stderr.destroy();
      expect(out + errorOutput).toContain('services');
      expect(out + errorOutput).not.toContain(secret);
      if (json) {
        expect(errorOutput).toBe('');
        expect(out.trim().split('\n')).toHaveLength(1);
        expect(JSON.parse(out)).toMatchObject({
          schemaVersion: 1,
          command: 'doctor',
          ok: false,
          error: { code: 'PREFLIGHT' },
          data: { currentReadiness: { ready: false } },
        });
      } else {
        expect(out).toBe('');
        expect(errorOutput.replaceAll(/\s+/g, ' ')).toContain(
          'Unavailable probes services Reason: The Sprites API could not list the services of Sprite temporary: service list failed [REDACTED] (HTTP 500)',
        );
      }
    }
  });

  it('should keep failed native inspection visible in show --inspect', async () => {
    await using directory = await mkdtempDisposable(
      join(tmpdir(), 'open-agent-show-probe-failure-'),
    );
    const { client, execute } = await installedSprite(directory.path);
    execute.mockImplementation(async (_file, args) => {
      if (args.includes('plugin') && args.includes('list')) {
        throw new Error('native SDK probe unavailable');
      }

      return {
        stdout: args.includes('oa-storage') ? MEASURE : '[]',
        stderr: '',
        exitCode: 0,
      };
    });

    const result = await showWorkstation(dependencies, {
      request: {
        command: 'show',
        machine: 'temporary',
        options: { inspect: true },
      },
      provider: providerOf(client),
    });
    expect(result).toMatchObject({
      command: 'show',
      ok: true,
      data: {
        inspection: {
          probeFailures: [
            { probe: 'native', reason: 'native SDK probe unavailable' },
          ],
          readiness: {
            ready: false,
            failures: expect.arrayContaining(['native inspection unavailable']),
          },
        },
      },
    });
    expect(serializeResult(projectResult(result))).toMatchObject({
      data: { inspection: { probeFailures: [{ probe: 'native' }] } },
    });
  });

  it('should return cancellation exit 130 during a deferred doctor probe', async () => {
    await using directory = await mkdtempDisposable(
      join(tmpdir(), 'open-agent-doctor-cancel-'),
    );
    const { sprite } = await installedSprite(directory.path);
    // the service listing reaches the API and stays unanswered until the
    // operation's signal ends its request
    vi.mocked(sprite.api.listServices).mockRestore();
    const fetch = vi.fn<typeof globalThis.fetch>(
      async (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () =>
              reject(
                new DOMException('This operation was aborted', 'AbortError'),
              ),
            { once: true },
          );
        }),
    );
    vi.stubGlobal('fetch', fetch);
    vi.spyOn(SpritesApi.prototype, 'getSprite').mockResolvedValue(sprite);
    vi.stubEnv('SPRITES_API_KEY', 'fm2_test-org-key');
    const controller = new AbortController();
    const context = new OperationContext({ signal: controller.signal });
    const resultPromise = runCommand(
      dependencies,
      {
        command: 'doctor',
        machine: 'temporary',
        options: { nonInteractive: true, localCredentials: false },
      },
      { operation: context },
    );
    await vi.waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        expect.stringMatching(/\/sprites\/temporary\/services$/),
        expect.anything(),
      ),
    );
    controller.abort();
    const result = await resultPromise;

    expect(result).toMatchObject({
      command: 'doctor',
      ok: false,
      error: { code: 'CANCELLED', machineId: 'sprite-temporary' },
    });
    expect(resultExitCode(result)).toBe(130);
  });

  it('should not carry show --yes into termination after selecting a workstation', async () => {
    await using directory = await mkdtempDisposable(
      join(tmpdir(), 'open-agent-show-terminate-'),
    );
    const { client, execute } = await installedSprite(directory.path);

    const observed = await driveInk(
      async (interaction) =>
        chooseWorkstationAction(dependencies, {
          request: { command: 'show', options: { yes: true } },
          provider: providerOf(client),
          interaction,
        }),
      [
        { waitFor: 'Select a workstation', input: '\r' },
        { waitFor: 'Workstation action', input: 'Permanently terminate' },
        { waitFor: 'Search: Permanently terminate', input: '\r' },
        { waitFor: 'Type temporary to delete it', input: 'wrong-name' },
        { waitFor: 'wrong-name', input: '\r' },
      ],
    );

    expect(observed.matchedSteps, observed.output).toBe(5);
    expect(observed.result).toMatchObject({
      command: 'terminate',
      ok: false,
      error: { code: 'CANCELLED' },
    });
    expect(client.deleteSprite).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  }, 15_000);

  it('should offer an upgrade of the recorded tools that goes back to the actions before upgrading', async () => {
    await using directory = await mkdtempDisposable(
      join(tmpdir(), 'open-agent-show-upgrade-'),
    );
    const { client, execute } = await installedSprite(directory.path);

    const observed = await driveInk(
      async (interaction) =>
        chooseWorkstationAction(dependencies, {
          request: { command: 'show', machine: 'temporary', options: {} },
          provider: providerOf(client),
          interaction,
        }),
      [
        { waitFor: 'Workstation action', input: 'Upgrade tools' },
        { waitFor: 'Search: Upgrade tools', input: '\r' },
        { waitFor: 'Tools to upgrade', input: ESCAPE },
        { waitFor: 'Workstation action', input: '\r' },
      ],
    );

    expect(observed.matchedSteps, observed.output).toBe(4);
    expect(observed.result).toMatchObject({ command: 'show', ok: true });
    expect(
      execute.mock.calls
        .map(([file, args = []]) => [file, ...args].join(' '))
        .filter((command) =>
          command.includes(dependencies.guest.facts.updateGateCommand),
        ),
    ).toEqual([]);
  }, 15_000);

  it('should not carry show consent into setup tools, and still navigates real sections', async () => {
    await using directory = await mkdtempDisposable(
      join(tmpdir(), 'open-agent-show-setup-'),
    );
    const { client, sprite, execute } = await installedSprite(directory.path);
    const observed = await driveInk(
      async (interaction) =>
        chooseWorkstationAction(dependencies, {
          request: {
            command: 'show',
            options: {
              yes: true,
              withPairCode: true,
              inspect: true,
              localCredentials: false,
              github: false,
            },
          },
          provider: providerOf(client),
          interaction,
        }),
      [
        { waitFor: 'Select a workstation', input: '\r' },
        { waitFor: 'Workstation action', input: 'Configure a section' },
        { waitFor: 'Search: Configure a section', input: '\r' },
        { waitFor: 'Choose setup section', input: 'Managed tools' },
        { waitFor: 'Search: Managed tools', input: '\r' },
        { waitFor: 'Managed tools', input: 'Update tools now' },
        { waitFor: 'Search: Update tools now', input: '\r' },
        {
          waitFor:
            'Install latest stable tools now? Running services are not restarted.',
          input: '\r',
        },
      ],
    );

    expect(observed.matchedSteps, observed.output).toBe(8);
    expect(observed.result).toMatchObject({
      command: 'setup',
      ok: true,
      data: { section: 'tools', tools: 'unchanged' },
    });
    expect(writtenPaths(sprite)).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
    expect(sprite.api.listServices).not.toHaveBeenCalled();
    expect(client.deleteSprite).not.toHaveBeenCalled();
  }, 15_000);

  it('should keep inspection and pairing off for details, then inspects only when selected', async () => {
    await using directory = await mkdtempDisposable(
      join(tmpdir(), 'open-agent-show-inspect-'),
    );
    const { client, sprite, execute } = await installedSprite(directory.path);
    const details = await driveInk(
      async (interaction) =>
        chooseWorkstationAction(dependencies, {
          request: {
            command: 'show',
            machine: 'temporary',
            options: {
              inspect: true,
              withPairCode: true,
            },
          },
          provider: providerOf(client),
          interaction,
        }),
      [{ waitFor: 'Workstation action', input: '\r' }],
    );

    expect(details.matchedSteps, details.output).toBe(1);
    expect(details.result).toMatchObject({ command: 'show', ok: true });
    expect(details.result.data).not.toHaveProperty('inspection');
    expect(details.result.data).not.toHaveProperty('pairing');
    expect(sprite.api.listServices).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();

    const inspection = await driveInk(
      async (interaction) =>
        chooseWorkstationAction(dependencies, {
          request: { command: 'show', machine: 'temporary', options: {} },
          provider: providerOf(client),
          interaction,
        }),
      [
        { waitFor: 'Workstation action', input: 'Inspect workstation' },
        { waitFor: 'Search: Inspect workstation', input: '\r' },
      ],
    );

    expect(inspection.matchedSteps, inspection.output).toBe(2);
    expect(inspection.result).toMatchObject({
      command: 'show',
      ok: true,
      data: { inspection: { services: [] } },
    });
    expect(sprite.api.listServices).toHaveBeenCalledOnce();
    expect(client.deleteSprite).not.toHaveBeenCalled();
  }, 15_000);

  it('should copy the selected workstation URL without opening its guest', async () => {
    await using directory = await mkdtempDisposable(
      join(tmpdir(), 'open-agent-show-copy-'),
    );
    const { client, sprite, execute } = await installedSprite(directory.path);
    const copyUrl = vi.spyOn(dependencies.host.clipboard, 'copyUrl');
    copyUrl.mockResolvedValue(undefined);

    const observed = await driveInk(
      async (interaction) =>
        chooseWorkstationAction(dependencies, {
          request: { command: 'show', machine: 'temporary', options: {} },
          provider: providerOf(client),
          interaction,
        }),
      [
        { waitFor: 'Workstation action', input: 'Copy T3 Code URL' },
        { waitFor: 'Search: Copy T3 Code URL', input: '\r' },
      ],
    );

    expect(observed.matchedSteps, observed.output).toBe(2);
    expect(observed.result).toMatchObject({
      command: 'show',
      ok: true,
      data: { action: 'copy' },
    });
    expect(copyUrl).toHaveBeenCalledExactlyOnceWith(sprite.url);
    expect(execute).not.toHaveBeenCalled();
  }, 15_000);

  it('should report a missing provider URL without writing to the clipboard', async () => {
    await using directory = await mkdtempDisposable(
      join(tmpdir(), 'open-agent-show-copy-no-url-'),
    );
    const { client, sprite } = await installedSprite(directory.path);
    Object.assign(sprite, { url: undefined });
    const copyUrl = vi.spyOn(dependencies.host.clipboard, 'copyUrl');

    const observed = await driveInk(
      async (interaction) =>
        chooseWorkstationAction(dependencies, {
          request: { command: 'show', machine: 'temporary', options: {} },
          provider: providerOf(client),
          interaction,
        }),
      [
        { waitFor: 'Workstation action', input: 'Copy T3 Code URL' },
        { waitFor: 'Search: Copy T3 Code URL', input: '\r' },
      ],
    );

    expect(observed.matchedSteps, observed.output).toBe(2);
    expect(observed.result).toMatchObject({
      command: 'show',
      ok: false,
      error: { code: 'PROVIDER', machine: 'temporary' },
    });
    expect(copyUrl).not.toHaveBeenCalled();
  }, 15_000);

  it('should return from the action menu to workstation selection before a new action', async () => {
    await using directory = await mkdtempDisposable(
      join(tmpdir(), 'open-agent-show-back-'),
    );
    const { client } = await installedSprite(directory.path);
    const observed = await driveInk(
      async (interaction) =>
        chooseWorkstationAction(dependencies, {
          request: { command: 'show', options: {} },
          provider: providerOf(client),
          interaction,
        }),
      [
        { waitFor: 'Select a workstation', input: '\r' },
        { waitFor: 'Workstation action', input: ESCAPE },
        { waitFor: 'Select a workstation', input: '\r' },
        { waitFor: 'Workstation action', input: '\r' },
      ],
    );

    expect(observed.matchedSteps, observed.output).toBe(4);
    expect(observed.result).toMatchObject({ command: 'show', ok: true });
    expect(client.getSprite).toHaveBeenCalledTimes(3);
    expect(client.deleteSprite).not.toHaveBeenCalled();
  }, 15_000);

  it('should return from setup section selection to the same workstation action menu', async () => {
    await using directory = await mkdtempDisposable(
      join(tmpdir(), 'open-agent-show-setup-back-'),
    );
    const { client, sprite } = await installedSprite(directory.path);
    const observed = await driveInk(
      async (interaction) =>
        chooseWorkstationAction(dependencies, {
          request: { command: 'show', machine: 'temporary', options: {} },
          provider: providerOf(client),
          interaction,
        }),
      [
        { waitFor: 'Workstation action', input: 'Configure a section' },
        { waitFor: 'Search: Configure a section', input: '\r' },
        { waitFor: 'Choose setup section', input: ESCAPE },
        { waitFor: 'Workstation action', input: '\r' },
      ],
    );

    expect(observed.matchedSteps, observed.output).toBe(4);
    expect(observed.result).toMatchObject({ command: 'show', ok: true });
    expect(writtenPaths(sprite)).toEqual([]);
    expect(client.deleteSprite).not.toHaveBeenCalled();
  }, 15_000);

  it('should disclose one pairing URL, code and expiry after a real menu choice without leaking the SDK token', async () => {
    await using directory = await mkdtempDisposable(
      join(tmpdir(), 'open-agent-show-pairing-'),
    );
    const pairingCode = 'menu-pairing-code-' + 'abc123'.repeat(24);
    const { client, execute } = await managedSprite(
      directory.path,
      pairingCode,
    );
    const observed = await driveInk(
      async (interaction) =>
        chooseWorkstationAction(dependencies, {
          request: {
            command: 'show',
            machine: 'primary',
            options: {},
          },
          provider: providerOf(client),
          interaction,
        }),
      [
        { waitFor: 'Workstation action', input: 'Pair another' },
        { waitFor: 'Search: Pair another', input: '\r' },
      ],
    );
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let human = '';
    let diagnostic = '';
    stdout.on('data', (chunk: Buffer) => {
      human += chunk.toString();
    });
    stderr.on('data', (chunk: Buffer) => {
      diagnostic += chunk.toString();
    });
    try {
      writePreparedResult(
        prepareResult({
          result: observed.result,
          options: {},
          streams: { stdout, stderr },
        }),
        { stdout, stderr },
      );
    } finally {
      stdout.destroy();
      stderr.destroy();
    }

    expect(observed.matchedSteps, observed.output).toBe(2);
    expect(observed.result).toMatchObject({
      ok: true,
      data: {
        pairing: { expiresAt: '2099-01-01T00:00:00Z' },
      },
    });
    expect(human).toContain(`Pairing code: ${pairingCode}`);
    expect(human).toContain(
      `https://primary.sprites.app/#token=${pairingCode}`,
    );
    expect(human).toContain('2099-01-01T00:00:00Z');
    expect(human.match(/https:\/\/primary\.sprites\.app/gu)).toHaveLength(1);
    expect(human).not.toContain('Pairing URL:');
    expect(human).not.toContain('fm2_test-org-key');
    expect(diagnostic).toBe('');
    expect(observed.output).not.toContain('fm2_test-org-key');
    expect(execute).toHaveBeenCalledOnce();
  });

  it('should create pairing only when explicitly requested', async () => {
    await using directory = await mkdtempDisposable(
      join(tmpdir(), 'open-agent-show-pairing-'),
    );
    const pairingCode = 'direct-pairing-code-' + 'abc123'.repeat(24);
    const { client, execute } = await managedSprite(
      directory.path,
      pairingCode,
    );

    const result = await showWorkstation(dependencies, {
      request: {
        command: 'show',
        machine: 'primary',
        options: { withPairCode: true },
      },
      provider: providerOf(client),
    });

    expect(serializeResult(projectResult(result))).toMatchObject({
      ok: true,
      data: {
        machine: {
          agentUrl: `https://primary.sprites.app/#token=${pairingCode}`,
        },
        pairing: { token: pairingCode, expiresAt: '2099-01-01T00:00:00Z' },
      },
    });
    expect(execute).toHaveBeenCalledOnce();
  });

  it('should show the ordinary URL without opening the guest or minting pairing', async () => {
    await using directory = await mkdtempDisposable(
      join(tmpdir(), 'open-agent-show-pairing-'),
    );
    const { client, execute } = await managedSprite(
      directory.path,
      'unused-pairing-code',
    );

    const result = await showWorkstation(dependencies, {
      request: {
        command: 'show',
        machine: 'primary',
        options: {},
      },
      provider: providerOf(client),
    });

    expect(result).toMatchObject({
      ok: true,
      data: { machine: { agentUrl: 'https://primary.sprites.app' } },
    });
    expect(result.data).not.toHaveProperty('pairing');
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('provider choice on an existing workstation', () => {
  it.each(['show', 'doctor', 'terminate'] as const)(
    'should answer %s from the provider --provider names without searching the others',
    async (command) => {
      vi.stubEnv('SPRITES_API_KEY', 'fm2_test-org-key');
      vi.stubEnv('FLY_API_KEY', undefined);
      const getSprite = vi.spyOn(SpritesApi.prototype, 'getSprite');
      const listSprites = vi.spyOn(SpritesApi.prototype, 'listSprites');

      const result = await runCommand(dependencies, {
        command,
        machine: 'primary',
        options: {
          provider: 'fly-machine',
          json: true,
          nonInteractive: true,
          localCredentials: false,
          yes: true,
        },
      });

      expect(result).toMatchObject({
        command,
        ok: false,
        error: {
          code: 'INPUT',
          message: 'Provider prerequisites are missing or misconfigured',
          details: expect.arrayContaining([
            expect.stringContaining('FLY_API_KEY'),
          ]),
        },
      });
      expect(getSprite).not.toHaveBeenCalled();
      expect(listSprites).not.toHaveBeenCalled();
    },
  );

  it('should answer with sprite when only a provider token source is given', async () => {
    vi.stubEnv('OPEN_AGENT_TEST_SOURCE', 'FlyV1 fm2_generated-macaroon');
    vi.stubEnv('SPRITES_API_KEY', undefined);
    vi.stubEnv('FLY_API_KEY', undefined);

    const result = await runCommand(dependencies, {
      command: 'show',
      machine: 'primary',
      options: {
        providerTokenSource: 'env:OPEN_AGENT_TEST_SOURCE',
        json: true,
        nonInteractive: true,
        localCredentials: false,
      },
    });

    expect(result).toMatchObject({
      command: 'show',
      ok: false,
      error: {
        code: 'INPUT',
        details: [expect.stringContaining('holds a Fly API token')],
      },
    });
  });
});
