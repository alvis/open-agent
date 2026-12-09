import { ProviderFault } from '#kernel/provider-fault';

import type { StorageExtension } from '#application/ports/drivers';

import type { SpritesApi } from './client';

/** the Sprites API calls that grow a disk */
export type SpriteDiskApi = Pick<
  SpritesApi,
  'getSprite' | 'updateConfig' | 'stopSprite' | 'startSprite'
>;

/** what a disk growth needs */
interface DiskGrowthParams {
  /** authenticated Sprites 2 client */
  api: SpriteDiskApi;
  /** the Sprite to grow */
  name: string;
  /** size, in whole GB, the disk must reach */
  sizeGb: number;
}

/**
 * grows a Sprite's disk to a size, judged by the size its machine runs with,
 * never by the configured size, which may not be applied: a disk already that
 * large is left alone, and a smaller one is set, unless an earlier growth that
 * broke off already set it, then applied by a cold stop and start, since a
 * Sprite applies a larger disk only when it boots cold and the filesystem is
 * grown as it boots. An earlier growth that set more than the request is
 * refused before any restart, as is any refusal from the API, such as a shrink
 * @param params client, Sprite and size
 * @returns the size the machine runs with, and whether this growth restarted it
 * @throws {ProviderFault} when a larger size is already set, or the cold restart did not apply the size
 */
export async function growSpriteDisk(
  params: DiskGrowthParams,
): Promise<StorageExtension> {
  const { api, name, sizeGb } = params;
  const sprite = await api.getSprite(name);
  const currentGb = sprite.appliedDiskGb;
  if (currentGb !== undefined && currentGb >= sizeGb) {
    return { sizeGb: currentGb, needsRestart: false };
  }
  const configuredGb = sprite.config.maxDiskGb;
  if (configuredGb !== undefined && configuredGb > sizeGb) {
    throw new ProviderFault({
      code: 'failed',
      message: `Sprite ${name} already has its disk set to ${String(configuredGb)} GB, more than the ${String(sizeGb)} GB requested, but not applied yet; pass --storage ${String(configuredGb)} to apply it`,
    });
  }
  if (configuredGb !== sizeGb) {
    await api.updateConfig(name, { maxDiskGb: sizeGb });
  }
  await api.stopSprite(name, { cold: true });
  await api.startSprite(name);
  const appliedGb = (await api.getSprite(name)).appliedDiskGb;
  if (appliedGb === undefined) {
    throw new ProviderFault({
      code: 'failed',
      message: `Sprite ${name} reported no disk size after growing it to ${String(sizeGb)} GB`,
    });
  }
  if (appliedGb < sizeGb) {
    throw new ProviderFault({
      code: 'failed',
      message: `Sprite ${name} was set to grow its disk to ${String(sizeGb)} GB, but still runs with ${String(appliedGb)} GB after a cold restart`,
    });
  }

  return { sizeGb: appliedGb, needsRestart: false, restarted: true };
}
