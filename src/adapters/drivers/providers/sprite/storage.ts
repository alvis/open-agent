import { setTimeout as delay } from 'node:timers/promises';

import { currentOperation } from '#kernel/operation';
import { ProviderFault } from '#kernel/provider-fault';

import type { StorageExtension } from '#application/ports/drivers';

import type { SpritesApi } from './client';

/** the Sprites calls that measure and grow a disk */
export type SpriteDiskApi = Pick<
  SpritesApi,
  'exec' | 'setDiskSize' | 'restartSprite'
>;

/** what a disk growth needs */
interface DiskGrowthParams {
  /** authenticated Sprites client */
  api: SpriteDiskApi;
  /** the Sprite to grow */
  name: string;
  /** size, in whole GB, the disk must reach */
  sizeGb: number;
}

/** prints the size of the root disk in sectors, readable by the login account */
const MEASURE_PROGRAM =
  'exec cat "/sys/class/block/$(basename "$(findmnt -no SOURCE /)")/size"';
const MEASURE_TIMEOUT_MS = 30_000;
/** the kernel counts block device sizes in 512-byte sectors, whatever the device uses */
const SECTORS_PER_GIB = 2_097_152;
const SECTORS_FORMAT = /^\d+$/u;
/** how long a restarted Sprite may take to run with its larger disk */
const RESTART_TIMEOUT_MS = 120_000;
const RESTART_POLL_MS = 2000;

/**
 * measures the disk a Sprite runs with, on the Sprite itself, since the SDK
 * does not report it; this wakes a sleeping Sprite
 * @param api authenticated Sprites client
 * @param name the Sprite to measure
 * @returns the size in whole GB
 * @throws {ProviderFault} when the Sprite reports no size
 */
export async function measureSpriteDisk(
  api: Pick<SpriteDiskApi, 'exec'>,
  name: string,
): Promise<number> {
  const { exitCode, stdout } = await api.exec(name, {
    argv: ['/bin/sh', '-c', MEASURE_PROGRAM],
    timeoutMs: MEASURE_TIMEOUT_MS,
  });
  const sectors = stdout.trim();
  if (exitCode !== 0 || !SECTORS_FORMAT.test(sectors)) {
    throw new ProviderFault({
      code: 'failed',
      message: `The disk size of Sprite ${name} could not be measured`,
    });
  }

  return Math.floor(Number(sectors) / SECTORS_PER_GIB);
}

/**
 * grows a Sprite's disk to a size, judged by the size its machine runs with:
 * a disk already that large is left alone, and a smaller one is set and then
 * applied by a restart, since a Sprite applies a larger disk only when it
 * boots, growing the filesystem as it does. A size the API refuses, such as
 * one below what an earlier growth set, fails before any restart
 * @param params client, Sprite and size
 * @returns the size the machine runs with, and whether this growth restarted it
 * @throws {ProviderFault} when the size is refused, or the restart did not apply it in time
 */
export async function growSpriteDisk(
  params: DiskGrowthParams,
): Promise<StorageExtension> {
  const { api, name, sizeGb } = params;
  const currentGb = await measureSpriteDisk(api, name);
  if (currentGb >= sizeGb) {
    return { sizeGb: currentGb, needsRestart: false };
  }
  await api.setDiskSize(name, sizeGb);
  await api.restartSprite(name);
  const deadline = Date.now() + RESTART_TIMEOUT_MS;
  let appliedGb = currentGb;
  while (appliedGb < sizeGb) {
    if (Date.now() >= deadline) {
      throw new ProviderFault({
        code: 'failed',
        message: `Sprite ${name} was set to grow its disk to ${sizeGb} GB, but still runs with ${appliedGb} GB after a restart`,
      });
    }
    await delay(RESTART_POLL_MS, undefined, {
      signal: currentOperation()?.signal,
    });
    appliedGb = await measureSpriteDisk(api, name).catch((error: unknown) => {
      // a restarting Sprite refuses or drops a command until it is up again
      if (error instanceof ProviderFault) {
        return appliedGb;
      }
      throw error;
    });
  }

  return { sizeGb: appliedGb, needsRestart: false, restarted: true };
}
