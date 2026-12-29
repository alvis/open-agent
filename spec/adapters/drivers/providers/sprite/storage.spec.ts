import { describe, expect, it, vi } from 'vitest';

import {
  growSpriteDisk,
  measureSpriteDisk,
} from '#adapters/drivers/providers/sprite/storage';
import { ProviderFault } from '#kernel/provider-fault';

import type { SpriteDiskApi } from '#adapters/drivers/providers/sprite/storage';
import type { GuestExecResult } from '#application/ports/guest-channel';

const { delay } = vi.hoisted(() => ({
  delay: vi.fn(async (_ms: number) => undefined),
}));

vi.mock('node:timers/promises', () => ({ setTimeout: delay }));

const SECTORS_PER_GIB = 2_097_152;

/** what one measuring command does: report a size, or fail */
type Measurement = number | Partial<GuestExecResult> | Error;

/**
 * a Sprite whose disk measures as given on successive commands, recording
 * every call in order
 * @param measurements what each command reports, the last repeating
 * @returns the API and the calls it saw
 */
function apiMeasuring(...measurements: Measurement[]): {
  api: SpriteDiskApi;
  calls: unknown[][];
} {
  const calls: unknown[][] = [];
  let count = 0;
  const api: SpriteDiskApi = {
    exec: vi.fn(async (name) => {
      calls.push(['measure', name]);
      const measured = measurements[Math.min(count, measurements.length - 1)];
      count += 1;
      if (measured instanceof Error) {
        throw measured;
      }

      return {
        exitCode: 0,
        stderr: '',
        stdout: `${Number(measured) * SECTORS_PER_GIB}\n`,
        ...(typeof measured === 'object' && measured),
      };
    }),
    setDiskSize: vi.fn(async (...args) => {
      calls.push(['setDiskSize', ...args]);
    }),
    restartSprite: vi.fn(async (...args) => {
      calls.push(['restartSprite', ...args]);
    }),
  };

  return { api, calls };
}

describe('fn:measureSpriteDisk', () => {
  it('should read the size of the root disk as the login account', async () => {
    const { api } = apiMeasuring(100);

    await expect(measureSpriteDisk(api, 'box')).resolves.toBe(100);
    expect(api.exec).toHaveBeenCalledWith('box', {
      argv: ['/bin/sh', '-c', expect.stringContaining('findmnt')],
      timeoutMs: 30_000,
    });
  });

  it.each([
    { label: 'a command that fails', measured: { exitCode: 1 } },
    { label: 'output that is no size', measured: { stdout: 'none\n' } },
  ])('should fail on $label', async ({ measured }) => {
    const { api } = apiMeasuring(measured);

    await expect(measureSpriteDisk(api, 'box')).rejects.toMatchObject({
      code: 'failed',
      message: 'The disk size of Sprite box could not be measured',
    });
  });
});

describe('fn:growSpriteDisk', () => {
  it('should set the larger disk, then restart so it applies', async () => {
    const { api, calls } = apiMeasuring(100, 250);

    const grown = await growSpriteDisk({ api, name: 'box', sizeGb: 250 });

    expect(grown).toEqual({
      sizeGb: 250,
      needsRestart: false,
      restarted: true,
    });
    expect(calls).toEqual([
      ['measure', 'box'],
      ['setDiskSize', 'box', 250],
      ['restartSprite', 'box'],
      ['measure', 'box'],
    ]);
  });

  it.each([
    { label: 'already the requested size', current: 250 },
    { label: 'larger than the requested size', current: 300 },
  ])('should neither change nor restart a disk $label', async ({ current }) => {
    const { api, calls } = apiMeasuring(current);

    const grown = await growSpriteDisk({ api, name: 'box', sizeGb: 250 });

    expect(grown).toEqual({ sizeGb: current, needsRestart: false });
    expect(calls).toEqual([['measure', 'box']]);
  });

  it('should wait out the old machine and commands the restart breaks', async () => {
    const { api } = apiMeasuring(
      100,
      100,
      new ProviderFault({ code: 'transient', message: 'restarting' }),
      250,
    );

    await expect(
      growSpriteDisk({ api, name: 'box', sizeGb: 250 }),
    ).resolves.toMatchObject({ sizeGb: 250, restarted: true });
    expect(delay).toHaveBeenCalledTimes(3);
  });

  it('should surface a failure that is not the restarting Sprite', async () => {
    const broken = new Error('broken');
    const { api } = apiMeasuring(100, broken);

    await expect(
      growSpriteDisk({ api, name: 'box', sizeGb: 250 }),
    ).rejects.toBe(broken);
  });

  it('should surface a refused size without restarting', async () => {
    const { api, calls } = apiMeasuring(100);
    const refusal = new ProviderFault({ code: 'failed', message: 'refused' });
    vi.mocked(api.setDiskSize).mockRejectedValueOnce(refusal);

    await expect(
      growSpriteDisk({ api, name: 'box', sizeGb: 250 }),
    ).rejects.toBe(refusal);
    expect(calls).toEqual([['measure', 'box']]);
  });

  it('should fail when the restart does not apply the size in time', async () => {
    const { api } = apiMeasuring(100);
    const now = vi.spyOn(Date, 'now').mockReturnValue(0);
    delay.mockImplementationOnce(async () => {
      now.mockReturnValue(120_000);
    });

    await expect(
      growSpriteDisk({ api, name: 'box', sizeGb: 250 }),
    ).rejects.toMatchObject({
      code: 'failed',
      message:
        'Sprite box was set to grow its disk to 250 GB, but still runs with 100 GB after a restart',
    });
  });
});
