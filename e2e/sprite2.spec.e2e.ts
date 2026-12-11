import { describe, it } from 'vitest';

import { SpritesApi } from '#adapters/drivers/providers/sprite2/client';

import { successData } from './machines/cli';
import { createMachineHarness } from './machines/harness';
import {
  readGovernor,
  startHarnessTurn,
  waitForToolCall,
  waitForTurnEnd,
  watchRunStates,
} from './machines/idle';
import { credentialVariable } from './machines/providers';
import { describeWorkstationSuite } from './machines/workstation';
import {
  COMMAND_TIMEOUT_MS,
  CREATE_TIMEOUT_MS,
} from './machines/workstation/limits';

// a real harness turn routes through the profile's CLIProxyAPI hub
const PROXY_REQUIRED = ['CLIPROXYAPI_BASE_URL', 'CLIPROXYAPI_API_KEY'];
const SECOND_MS = 1000;
// whole-second rounding and the delay between the governor's record and the lease the Sprite reports
const LEASE_EXPIRY_TOLERANCE_MS = 3 * SECOND_MS;
const HOLD_MAX_MINUTES = 2;
// a tool call that outlasts the idle timeout of 0, inside the hold maximum
const TURN_SECONDS = 75;
// inside the tool call, where nothing but the turn keeps the Sprite awake
const QUIET_MS = 50_000;
// the hold is released by the turn-end hook, and the Sprite reports it moments later
const RELEASE_TIMEOUT_MS = 15_000;
// the default disk of a Sprite, and the size it is grown to
const GROWN_STORAGE_GB = 110;

const harness = await createMachineHarness('sprite2');
const { cli, provider } = harness;
// the harness has failed already when the run supplies no Sprites 2 key
const api = new SpritesApi(process.env[credentialVariable('sprite2')] ?? '');

/**
 * reads when the Sprite's lease ends, as an instant
 * @param value ISO 8601 instant, or nothing when no lease is held
 * @returns epoch milliseconds, or NaN when none is held, so a comparison fails
 */
function instant(value: string | undefined): number {
  return value === undefined ? NaN : Date.parse(value);
}

describeWorkstationSuite(harness);

describe('Sprites 2 keep-awake hold', () => {
  it.concurrent(
    'should hold the Sprite awake through a harness turn and release the hold when it ends',
    async ({ expect, signal }) => {
      const missing = PROXY_REQUIRED.filter((key) => !harness.hasValue(key));
      if (missing.length > 0) {
        throw new Error(
          `A real harness turn routes through CLIProxyAPI and needs ${missing.join(', ')} set`,
        );
      }
      const name = harness.workstationName('w');

      await harness.withWorkstation(name, async () => {
        successData(
          await cli.json(
            [
              'create',
              '--name',
              name,
              '--no-git-identity',
              '--idle-minutes',
              '0',
              '--hold-max-minutes',
              String(HOLD_MAX_MINUTES),
              '--proxy',
              '--provider',
              'sprite2',
            ],
            CREATE_TIMEOUT_MS.sprite2,
            signal,
          ),
          'create',
        );

        // no turn, no hold: the lease is absent before the turn begins
        expect(await provider.readAwakeTask(name)).toBeUndefined();

        const turn = { tag: 'held', sleepSeconds: TURN_SECONDS };

        await startHarnessTurn(provider, name, turn);
        await waitForToolCall(provider, name, turn);
        const during = await readGovernor(provider, name);
        const leaseDuring = await provider.readAwakeTask(name);

        expect(during).toMatchObject({
          idleTimeoutMinutes: 0,
          openHolds: 1,
          holds: [{ source: 'claude', expiresAt: during.deadline }],
        });
        // the Sprite's own lease follows the governor's deadline
        expect(
          Math.abs(instant(leaseDuring) - instant(during.deadline)),
        ).toBeLessThanOrEqual(LEASE_EXPIRY_TOLERANCE_MS);

        // nothing touches the guest while the tool call runs, so only the
        // hold keeps the Sprite running
        const quiet = await watchRunStates(provider, name, {
          durationMs: QUIET_MS,
        });

        expect(quiet.length).toBeGreaterThan(0);
        expect(quiet.filter(({ status }) => status !== 'running')).toEqual([]);

        const outcome = await waitForTurnEnd(provider, name, turn);
        const after = await readGovernor(provider, name);

        expect(outcome).toMatchObject({ exitCode: 0 });
        expect(after).toMatchObject({
          openHolds: 0,
          holds: [],
          deadline: undefined,
        });
        // the last hold closing releases the lease
        await expect
          .poll(async () => provider.readAwakeTask(name), {
            timeout: RELEASE_TIMEOUT_MS,
            interval: SECOND_MS,
          })
          .toBeUndefined();
      });
    },
  );
});

describe('Sprites 2 storage', () => {
  it.concurrent(
    'should grow the disk on request with --yes, restarting the Sprite cold',
    async ({ expect, signal, annotate }) => {
      const name = harness.workstationName('g');

      await harness.withWorkstation(name, async () => {
        const create = successData(
          await cli.json(
            [
              'create',
              '--name',
              name,
              '--no-git-identity',
              '--provider',
              'sprite2',
            ],
            CREATE_TIMEOUT_MS.sprite2,
            signal,
          ),
          'create',
        );
        const before = await api.getSprite(name);

        // a Sprite starts with its default disk and grows only on request
        expect(create.storage.policy.state).toBe('unsupported');
        expect(before.config.maxDiskGb).toBe(create.storage.sizeGb);

        const setup = successData(
          await cli.json(
            [
              'setup',
              name,
              '--section',
              'system',
              '--storage',
              String(GROWN_STORAGE_GB),
              '--yes',
            ],
            COMMAND_TIMEOUT_MS,
            signal,
          ),
          'setup',
        );
        const grown = await api.getSprite(name);
        const inspection = successData(
          await cli.json(
            ['show', name, '--inspect'],
            COMMAND_TIMEOUT_MS,
            signal,
          ),
          'show',
        );

        await annotate(
          `setup --storage ${GROWN_STORAGE_GB}: ${JSON.stringify('storage' in setup ? setup.storage : undefined)}; the Sprite was ${String(before.appliedDiskGb)} GB and is now ${String(grown.appliedDiskGb)} GB (configured ${String(grown.config.maxDiskGb)} GB); inspection reported ${String(inspection.inspection?.storage?.sizeGb)} GB`,
        );
        // the cold restart applied the size, so no later restart is needed
        expect(setup).toMatchObject({
          section: 'system',
          storage: { sizeGb: GROWN_STORAGE_GB, needsRestart: false },
        });
        expect({
          configured: grown.config.maxDiskGb,
          applied: grown.appliedDiskGb,
        }).toEqual({ configured: GROWN_STORAGE_GB, applied: GROWN_STORAGE_GB });
        // the filesystem shows nearly all the size the provider gave it
        expect(inspection.inspection?.storage?.sizeGb).toBeGreaterThan(
          create.storage.sizeGb,
        );
      });
    },
  );
});
