import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { CLAUDE_SETTINGS } from '#adapters/drivers/harnesses/claude/paths';
import { CODEX_CONFIG } from '#adapters/drivers/harnesses/codex/paths';
import { SpritesApi } from '#adapters/drivers/providers/sprite/client';
import {
  MANAGED_LABEL,
  mergeMetadataLabels,
  SCHEMA_LABEL,
} from '#adapters/drivers/providers/sprite/labels';
import { ENVIRONMENT_PATH } from '#adapters/guest/platform/layout';
import { setupAll } from '#application/setup/all';
import { registry } from '#composition/registry';
import { summarizeProfile } from '#domain/recorded';
import { agentService, CRON_SERVICE_NAME } from '#domain/services';
import { OPEN_AGENT_VERSION } from '#kernel/version';

import { profileWith } from '../../fixtures/profile';
import { dependencies, dependenciesWith } from '../../mocks/dependencies';
import {
  createFilesystemSprite,
  holdServices,
  workstationOf,
} from '../../mocks/sprites';

import type { SetupContext } from '#application/setup/context';

// setup's root session is a framed guest shell only the live specs open
vi.mock(
  '#adapters/guest/platform/session/open',
  async () => import('../../mocks/session'),
);
// Codex trusts its hooks through its app server, a guest process only the live specs run
vi.mock(
  '#adapters/drivers/harnesses/codex/hook-trust',
  () =>
    ({
      trustCodexHooks: vi.fn(async () => undefined),
    }) satisfies Pick<
      typeof import('#adapters/drivers/harnesses/codex/hook-trust'),
      'trustCodexHooks'
    >,
);

describe('fn:setupAll', () => {
  it.each([
    { isReleaseChanged: false, withPairCode: false, optionalSections: false },
    { isReleaseChanged: true, withPairCode: true, optionalSections: false },
    { isReleaseChanged: false, withPairCode: false, optionalSections: true },
  ])(
    'should complete the full setup and record readiness after configuring the guest (%o)',
    async ({ isReleaseChanged, withPairCode, optionalSections }) => {
      await using directory = await mkdtempDisposable(
        join(tmpdir(), 'open-agent-setup-all-'),
      );
      const setupFile = join(directory.path, 'setup.sh');
      if (optionalSections || isReleaseChanged) {
        await writeFile(setupFile, '#!/bin/sh\nexit 0\n');
      }
      const sprite = createFilesystemSprite({
        root: directory.path,
        execute: async (_file, args = []) => ({
          stdout: args.includes('pair')
            ? 'Token: all-setup-pairing\nExpires: 2099-01-01T00:00:00Z\n'
            : '',
          stderr: '',
          exitCode: 0,
        }),
      });
      const services = holdServices(sprite);
      const integrations = {
        network: false,
        exitNode: false,
        cliproxyapi: false,
      };
      const profile = profileWith(integrations);
      Object.assign(sprite, {
        labels: mergeMetadataLabels([MANAGED_LABEL, SCHEMA_LABEL], {
          setup: 'ready',
          profile: summarizeProfile(profile),
          version: OPEN_AGENT_VERSION,
        }),
      });
      const context: SetupContext = {
        ...workstationOf(sprite),
        options: {
          github: optionalSections ? undefined : false,
          gitIdentity: optionalSections ? true : false,
          gitName: optionalSections ? 'Ada' : undefined,
          gitEmail: optionalSections ? 'ada@example.test' : undefined,
          plugins: optionalSections ? undefined : false,
          setupFile:
            optionalSections || isReleaseChanged ? setupFile : undefined,
          localCredentials: false,
          nonInteractive: true,
          withPairCode,
        },
        input: {
          profile,
          runtimeEnv: {},
          sources: {},
          missing: [],
        },
        profile,
        persistsProfile: false,
        isReleaseChanged,
        networkEnrolled: false,
        mutation: { started: false },
      };
      const channel = await context.connection.guest();
      const agentName = registry.agents[profile.agent].service.name;
      if (isReleaseChanged) {
        await channel.services.ensure(agentService(registry, profile));
      }
      const lifecycle: Array<{
        event: 'final section' | 'service stopped';
        configured: boolean;
        running: unknown;
      }> = [];
      let configured = false;
      const control = vi.mocked(SpritesApi.prototype.controlService);
      const nativeControl = control.getMockImplementation();
      if (!nativeControl) {
        throw new Error('The native service control boundary is not installed');
      }
      control.mockImplementation(async (name, service, action) => {
        await nativeControl(name, service, action);
        if (service === agentName && action === 'stop') {
          lifecycle.push({
            event: 'service stopped',
            configured,
            running: services.get(service)?.state?.status === 'running',
          });
        }
      });
      const guest = {
        ...dependencies.guest,
        native: {
          ...dependencies.guest.native,
          configureGit: async () => undefined,
          runSetupFile: async () => {
            if (isReleaseChanged) {
              lifecycle.push({
                event: 'final section',
                configured,
                running: services.get(agentName)?.state?.status === 'running',
              });
            }
            configured = true;
          },
          inspectAgentEnvironment: async () => ({
            ok: true as const,
            serverVersion: '',
          }),
        },
        inspection: {
          ...dependencies.guest.inspection,
          inspect: async () => ({
            services: [
              registry.agents[profile.agent].service.name,
              CRON_SERVICE_NAME,
            ].map((name) => ({ name, needs: [], status: 'running' as const })),
            network: {
              online: false,
              dnsReady: false,
              skipped: true,
              reason: 'No private network is selected',
            },
            native: {
              claude: {
                gatewayConfigured: false,
                modelDiscoveryEnabled: false,
                pluginListAvailable: false,
                awakeHooksInstalled: true,
                authentication: 'not-configured' as const,
              },
              codex: {
                gatewayConfigured: false,
                modelDiscoveryEnabled: false,
                pluginListAvailable: false,
                awakeHooksInstalled: true,
                authentication: 'not-configured' as const,
              },
              agentEnvironment: { ok: true as const, serverVersion: '' },
              harnesses: {},
            },
            hub: { skipped: true, reachable: false },
            environment: await dependencies.guest.environment.read(
              await context.connection.guest(),
            ),
            probeFailures: [],
            governor: {
              recorded: false as const,
              reason: 'no awake event has been recorded yet',
            },
          }),
        },
      };

      await expect(
        setupAll(
          dependenciesWith({ guest }),
          await context.connection.guest(),
          context,
        ),
      ).resolves.toMatchObject({
        tools: 'updated',
        ...(withPairCode && { pairing: { status: 'created' } }),
        ...(optionalSections && {
          github: 'skipped',
          gitIdentity: 'configured',
          setupFile: 'ran',
        }),
      });

      expect(
        await sprite.files.exists('/opt/open-agent/workstation-name'),
      ).toBe(true);
      expect(await sprite.files.exists(CLAUDE_SETTINGS)).toBe(true);
      expect(
        JSON.parse(
          await readFile(join(directory.path, ENVIRONMENT_PATH), 'utf8'),
        ),
      ).toMatchObject({ setup: { state: 'ready' } });
      expect(sprite.api.updateUrlSettings).toHaveBeenCalledOnce();
      expect(lifecycle).toEqual(
        isReleaseChanged
          ? [
              { event: 'final section', configured: false, running: true },
              { event: 'service stopped', configured: true, running: false },
            ]
          : [],
      );
      expect(services.get(agentName)?.state?.status).toBe('running');
    },
  );

  it('should leave the previous release serving when the final setup command fails before restart', async () => {
    await using directory = await mkdtempDisposable(
      join(tmpdir(), 'open-agent-setup-release-failure-'),
    );
    const setupFile = join(directory.path, 'setup.sh');
    await writeFile(setupFile, '#!/bin/sh\nexit 23\n');
    const sprite = createFilesystemSprite({
      root: directory.path,
      execute: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
    });
    const services = holdServices(sprite);
    const exposure = vi.spyOn(sprite.api, 'updateUrlSettings');
    const profile = profileWith({
      network: false,
      exitNode: false,
      cliproxyapi: false,
    });
    const context: SetupContext = {
      ...workstationOf(sprite),
      options: {
        setupFile,
        github: false,
        gitIdentity: false,
        plugins: false,
        localCredentials: false,
        nonInteractive: true,
      },
      input: { profile, runtimeEnv: {}, sources: {}, missing: [] },
      profile,
      persistsProfile: false,
      isReleaseChanged: true,
      networkEnrolled: false,
      mutation: { started: false },
    };
    const channel = await context.connection.guest();
    const agentName = registry.agents[profile.agent].service.name;
    await channel.services.ensure(agentService(registry, profile));
    const failure = new Error(
      'The selected setup command exited with status 23',
    );
    const observed: Array<{ running: unknown; script: string }> = [];
    const wired = dependenciesWith({
      guest: {
        ...dependencies.guest,
        native: {
          ...dependencies.guest.native,
          runSetupFile: async (_guest, bytes) => {
            observed.push({
              running: services.get(agentName)?.state?.status === 'running',
              script: bytes.toString(),
            });
            throw failure;
          },
        },
      },
    });

    await expect(setupAll(wired, channel, context)).rejects.toBe(failure);

    expect(observed).toEqual([
      { running: true, script: '#!/bin/sh\nexit 23\n' },
    ]);
    expect(services.get(agentName)?.state?.status).toBe('running');
    expect(
      JSON.parse(
        await readFile(join(directory.path, ENVIRONMENT_PATH), 'utf8'),
      ),
    ).toMatchObject({ setup: { state: 'incomplete' } });
    expect(exposure.mock.calls).toEqual([]);
    await context.connection.close();
  });

  it('should name the guest and apply native proxy settings before rejecting a restricted env file and before services or exposure', async () => {
    await using directory = await mkdtempDisposable(
      join(tmpdir(), 'open-agent-setup-order-'),
    );
    const envPath = join(directory.path, 'restricted.env');
    await writeFile(envPath, 'PATH=/untrusted/path\n');
    const sprite = createFilesystemSprite({
      root: directory.path,
      execute: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
    });
    const services = vi.spyOn(sprite.api, 'listServices');
    const exposure = vi.spyOn(sprite.api, 'updateUrlSettings');
    const integrations = {
      network: false,
      exitNode: false,
      cliproxyapi: true,
    };
    const context: SetupContext = {
      ...workstationOf(sprite),
      options: {
        envFile: envPath,
        github: false,
        gitIdentity: false,
        plugins: false,
        localCredentials: false,
        nonInteractive: true,
      },
      input: {
        profile: profileWith(integrations),
        runtimeEnv: {},
        sources: {},
        missing: [],
        proxyUrl: 'https://proxy.example/v1',
        proxyApiKey: 'client-key',
      },
      profile: profileWith(integrations),
      persistsProfile: false,
      isReleaseChanged: false,
      networkEnrolled: false,
      mutation: { started: false },
    };

    await expect(
      setupAll(dependencies, await context.connection.guest(), context),
    ).rejects.toMatchObject({
      code: 'INPUT',
    });

    expect(await sprite.files.exists('/opt/open-agent/workstation-name')).toBe(
      true,
    );
    expect(await sprite.files.exists(CLAUDE_SETTINGS)).toBe(true);
    expect(await sprite.files.exists(CODEX_CONFIG)).toBe(true);
    expect(await sprite.files.exists('/home/agent/.codex/hooks.json')).toBe(
      true,
    );
    expect(services).not.toHaveBeenCalled();
    expect(exposure).not.toHaveBeenCalled();
  });
});
