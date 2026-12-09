import { describe, expect, it, vi } from 'vitest';

import { SpritesApiFault } from '#adapters/drivers/providers/sprite2/failures';
import { growSpriteDisk } from '#adapters/drivers/providers/sprite2/storage';

import type { SpriteDiskApi } from '#adapters/drivers/providers/sprite2/storage';
import type { SpriteRecord } from '#adapters/drivers/providers/sprite2/wire';

const BOX: SpriteRecord = {
  id: 'sprite-1',
  name: 'box',
  organization: 'acme',
  status: 'running',
  labels: ['open-agent'],
  config: {},
};

/** the disk sizes one read of the Sprite reports */
interface DiskRead {
  /** `config.max_disk_gb`, the size set */
  configured?: number;
  /** `vm_snapshot.resources.max_disk_gb`, the size the machine runs with */
  applied?: number;
}

/**
 * a Sprite whose disk reads the given sizes on successive reads, recording
 * every call in order
 * @param reads what each read reports, the last repeating
 * @returns the API and the calls it saw
 */
function apiReading(...reads: DiskRead[]): {
  api: SpriteDiskApi;
  calls: unknown[][];
} {
  const calls: unknown[][] = [];
  let count = 0;
  const api: SpriteDiskApi = {
    getSprite: vi.fn(async (name: string) => {
      calls.push(['getSprite', name]);
      const { configured, applied } =
        reads[Math.min(count, reads.length - 1)] ?? {};
      count += 1;

      return {
        ...BOX,
        config: { maxDiskGb: configured },
        ...(applied !== undefined && { appliedDiskGb: applied }),
      };
    }),
    updateConfig: vi.fn(async (...args) => {
      calls.push(['updateConfig', ...args]);
    }),
    stopSprite: vi.fn(async (...args) => {
      calls.push(['stopSprite', ...args]);

      return { status: 'stopped' };
    }),
    startSprite: vi.fn(async (...args) => {
      calls.push(['startSprite', ...args]);

      return { booted: true };
    }),
  };

  return { api, calls };
}

/** the calls of a cold restart and the read that confirms it */
const RESTART = [
  ['stopSprite', 'box', { cold: true }],
  ['startSprite', 'box'],
  ['getSprite', 'box'],
];

describe('fn:growSpriteDisk', () => {
  it('should set the larger disk, then stop cold and start so it applies', async () => {
    const { api, calls } = apiReading(
      { configured: 100, applied: 100 },
      { configured: 250, applied: 250 },
    );

    const grown = await growSpriteDisk({ api, name: 'box', sizeGb: 250 });

    expect(grown).toEqual({
      sizeGb: 250,
      needsRestart: false,
      restarted: true,
    });
    expect(calls).toEqual([
      ['getSprite', 'box'],
      ['updateConfig', 'box', { maxDiskGb: 250 }],
      ...RESTART,
    ]);
  });

  it.each([
    { label: 'already the requested size', current: 250 },
    { label: 'larger than the requested size', current: 300 },
  ])('should neither change nor restart a disk $label', async ({ current }) => {
    const { api, calls } = apiReading({
      configured: current,
      applied: current,
    });

    const grown = await growSpriteDisk({ api, name: 'box', sizeGb: 250 });

    expect(grown).toEqual({ sizeGb: current, needsRestart: false });
    expect(calls).toEqual([['getSprite', 'box']]);
  });

  it.each([
    { label: 'a disk size it applies', applied: 100 },
    { label: 'no applied size', applied: undefined },
  ])(
    'should restart cold without setting the size again when an earlier growth set it and the Sprite reports $label',
    async ({ applied }) => {
      const { api, calls } = apiReading(
        { configured: 250, applied },
        { configured: 250, applied: 250 },
      );

      const grown = await growSpriteDisk({ api, name: 'box', sizeGb: 250 });

      expect(grown).toEqual({
        sizeGb: 250,
        needsRestart: false,
        restarted: true,
      });
      expect(calls).toEqual([['getSprite', 'box'], ...RESTART]);
    },
  );

  it('should refuse before any restart when an earlier growth set more than the requested size without applying it', async () => {
    const { api, calls } = apiReading({ configured: 300, applied: 100 });

    await expect(
      growSpriteDisk({ api, name: 'box', sizeGb: 250 }),
    ).rejects.toMatchObject({
      name: 'ProviderFault',
      code: 'failed',
      message:
        'Sprite box already has its disk set to 300 GB, more than the 250 GB requested, but not applied yet; pass --storage 300 to apply it',
    });
    expect(calls).toEqual([['getSprite', 'box']]);
  });

  it('should grow a disk whose current size the Sprite does not report', async () => {
    const { api, calls } = apiReading({}, { configured: 250, applied: 250 });

    const grown = await growSpriteDisk({ api, name: 'box', sizeGb: 250 });

    expect(grown.sizeGb).toBe(250);
    expect(calls).toEqual([
      ['getSprite', 'box'],
      ['updateConfig', 'box', { maxDiskGb: 250 }],
      ...RESTART,
    ]);
  });

  it('should surface a refused growth as a provider fault without restarting', async () => {
    const { api, calls } = apiReading({ configured: 100, applied: 100 });
    const refusal = new SpritesApiFault({
      code: 'failed',
      message:
        "Sprites API PUT /sprites/box failed: A sprite's max_disk_gb can grow but not shrink.",
      apiCode: 'disk_size_cannot_shrink',
    });
    vi.mocked(api.updateConfig).mockRejectedValueOnce(refusal);

    await expect(
      growSpriteDisk({ api, name: 'box', sizeGb: 250 }),
    ).rejects.toBe(refusal);
    expect(calls).toEqual([['getSprite', 'box']]);
  });

  it('should refuse a growth that was set but not applied by the cold restart', async () => {
    const { api } = apiReading(
      { configured: 100, applied: 100 },
      { configured: 250, applied: 100 },
    );

    await expect(
      growSpriteDisk({ api, name: 'box', sizeGb: 250 }),
    ).rejects.toMatchObject({
      name: 'ProviderFault',
      code: 'failed',
      message:
        'Sprite box was set to grow its disk to 250 GB, but still runs with 100 GB after a cold restart',
    });
  });

  it('should refuse a Sprite that reports no disk size after the restart', async () => {
    const { api } = apiReading({ configured: 100, applied: 100 }, {});

    await expect(
      growSpriteDisk({ api, name: 'box', sizeGb: 250 }),
    ).rejects.toMatchObject({
      name: 'ProviderFault',
      code: 'failed',
      message: 'Sprite box reported no disk size after growing it to 250 GB',
    });
  });
});
