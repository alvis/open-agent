import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { tailscaleLauncher } from '#adapters/drivers/networks/tailscale/service';
import { SpritesApi } from '#adapters/drivers/providers/sprite/client';
import { ENVIRONMENT_PATH } from '#adapters/guest/platform/layout';
import {
  persistSetupProfile,
  profileUpdateSelected,
  targetedProfile,
} from '#application/setup/integrations';

import { environmentOf } from '../../fixtures/environment';
import {
  DISABLED_NETWORK_PROFILE,
  TAILSCALE_PROFILE,
  profileWith,
} from '../../fixtures/profile';
import { dependencies } from '../../mocks/dependencies';
import {
  createFilesystemSprite,
  guestOf,
  holdServices,
  servicesActedOn,
} from '../../mocks/sprites';

import type { SpriteServiceStatus } from '#adapters/drivers/providers/sprite/service-wire';
import type { WorkstationProfile } from '#domain/profile';

import type { FilesystemSprite } from '../../mocks/sprites';

const LAUNCHER_PATH = tailscaleLauncher.asset.installAs;

const tailscaled = {
  process: { argv: ['/usr/bin/sudo'] },
  needs: [],
  runtime: { running: false },
} satisfies SpriteServiceStatus;

/**
 * stands up a set-up workstation whose guest holds the Tailscale launcher
 * @param root directory standing for the guest filesystem
 * @param recorded selection the environment records
 * @param services services the provider reports as registered, by name
 * @returns the sprite, holding those services
 */
async function workstation(
  root: string,
  recorded: WorkstationProfile,
  services: Readonly<Record<string, SpriteServiceStatus>>,
): Promise<FilesystemSprite> {
  const sprite = createFilesystemSprite({
    root,
    execute: async (_file, args = []) => ({
      stdout: args.includes('/usr/bin/id') ? '1000' : '',
      stderr: '',
      exitCode: 0,
    }),
  });
  const filesystem = sprite.files;
  await filesystem.writeFile(LAUNCHER_PATH, '# staged launcher\n');
  await filesystem.writeFile(
    ENVIRONMENT_PATH,
    JSON.stringify(environmentOf(recorded)),
  );
  const held = holdServices(sprite);
  for (const [name, service] of Object.entries(services)) {
    held.set(name, structuredClone(service));
  }

  return sprite;
}

/**
 * counts the launcher restore runs a sprite received
 * @param sprite workstation under test
 * @returns how many times the guest ran the Tailscale launcher
 */
function launcherRuns(sprite: FilesystemSprite): number {
  return vi
    .mocked(sprite.exec)
    .mock.calls.filter(
      ([, args = []]) =>
        args.includes(LAUNCHER_PATH) && !args.includes('/usr/bin/test'),
    ).length;
}

describe('fn:persistSetupProfile network section', () => {
  it('should release nothing for a workstation that never recorded or registered a network', async () => {
    await using directory = await mkdtempDisposable(
      join(tmpdir(), 'open-agent-network-none-'),
    );
    const sprite = await workstation(
      directory.path,
      DISABLED_NETWORK_PROFILE,
      {},
    );

    await persistSetupProfile(dependencies, {
      guest: guestOf(sprite),
      profile: DISABLED_NETWORK_PROFILE,
      context: {
        mutation: { started: false },
        expected: DISABLED_NETWORK_PROFILE,
        section: 'network',
      },
    });

    expect(launcherRuns(sprite)).toBe(0);
    expect(servicesActedOn(sprite, 'stop')).toEqual([]);
    expect(servicesActedOn(sprite, 'delete')).toEqual([]);
    expect(SpritesApi.prototype.putService).not.toHaveBeenCalled();
  });

  it('should release the recorded network when the selection replaces it', async () => {
    await using directory = await mkdtempDisposable(
      join(tmpdir(), 'open-agent-network-recorded-'),
    );
    const sprite = await workstation(directory.path, TAILSCALE_PROFILE, {
      tailscaled,
    });

    await persistSetupProfile(dependencies, {
      guest: guestOf(sprite),
      profile: DISABLED_NETWORK_PROFILE,
      context: {
        mutation: { started: false },
        expected: TAILSCALE_PROFILE,
        section: 'network',
      },
    });

    expect(servicesActedOn(sprite, 'delete')).toEqual(['tailscaled']);
    expect(launcherRuns(sprite)).toBe(1);
  });

  it('should release a stray daemon on a workstation whose profile records no network', async () => {
    await using directory = await mkdtempDisposable(
      join(tmpdir(), 'open-agent-network-stray-'),
    );
    const sprite = await workstation(directory.path, DISABLED_NETWORK_PROFILE, {
      tailscaled,
    });

    await persistSetupProfile(dependencies, {
      guest: guestOf(sprite),
      profile: DISABLED_NETWORK_PROFILE,
      context: {
        mutation: { started: false },
        expected: DISABLED_NETWORK_PROFILE,
        section: 'network',
      },
    });

    expect(servicesActedOn(sprite, 'delete')).toEqual(['tailscaled']);
    expect(launcherRuns(sprite)).toBe(1);
  });

  it('should leave the daemon of a network the selection keeps', async () => {
    await using directory = await mkdtempDisposable(
      join(tmpdir(), 'open-agent-network-kept-'),
    );
    const sprite = await workstation(directory.path, TAILSCALE_PROFILE, {
      tailscaled,
    });

    await persistSetupProfile(dependencies, {
      guest: guestOf(sprite),
      profile: TAILSCALE_PROFILE,
      context: {
        mutation: { started: false },
        expected: TAILSCALE_PROFILE,
        section: 'network',
      },
    });

    expect(servicesActedOn(sprite, 'delete')).toEqual([]);
    expect(launcherRuns(sprite)).toBe(0);
  });
});

describe('fn:profileUpdateSelected machine requirements', () => {
  it.each([
    {
      requirement: 'CPU',
      options: {
        minCpus: DISABLED_NETWORK_PROFILE.options.minCpus + 1,
      },
    },
    {
      requirement: 'memory',
      options: {
        minMemoryGb: DISABLED_NETWORK_PROFILE.options.minMemoryGb + 1,
      },
    },
  ])(
    'should persist a changed $requirement minimum even for a tools section with no interval change',
    ({ options }) => {
      const profile = {
        ...DISABLED_NETWORK_PROFILE,
        options: { ...DISABLED_NETWORK_PROFILE.options, ...options },
      };

      expect(
        profileUpdateSelected('tools', profile, DISABLED_NETWORK_PROFILE),
      ).toBe(true);
    },
  );
});

describe('fn:targetedProfile', () => {
  it.each([
    { section: 'agent', network: 'none', exitNode: false, proxy: false },
    {
      section: 'network',
      network: 'tailscale',
      exitNode: true,
      proxy: false,
    },
    { section: 'proxy', network: 'none', exitNode: false, proxy: true },
    { section: 'all', network: 'tailscale', exitNode: true, proxy: true },
  ] as const)(
    'should limit preflight integration choices to the $section section',
    ({ section, network, exitNode, proxy }) => {
      const selected = profileWith({
        network: true,
        exitNode: true,
        cliproxyapi: true,
      });

      expect(targetedProfile(section, selected)).toMatchObject({
        network,
        options: {
          isExitNodeEnabled: exitNode,
          isProxyEnabled: proxy,
        },
      });
    },
  );
});
