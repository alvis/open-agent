import { setTimeout as delay } from 'node:timers/promises';

import { sanitizeGuestDiagnostic } from '#kernel/diagnostics';
import { CommandFault } from '#kernel/faults';
import { currentOperation } from '#kernel/operation';

import type { GuestServiceState } from '#domain/services';

import type { SpritesApi } from './client';
import type { SpriteServiceStatus } from './service-wire';

/** one service on one Sprite */
export interface ServiceTarget {
  /** authenticated Sprites 2 client */
  api: SpritesApi;
  /** the Sprite running the service */
  sprite: string;
  /** name the service is defined under */
  name: string;
}

/** how long a started service may take to report running */
const SERVICE_STARTUP_TIMEOUT_MS = 30_000;
const SERVICE_POLL_INTERVAL_MS = 500;
/** the runtime error of a service on a Sprite that is not running, which tells nothing of the service */
const SLEEPING_ERROR = 'vm_not_running';

/**
 * projects a service's runtime onto the neutral service state: running when
 * the runtime says so, no state while the Sprite sleeps, failed when it holds
 * another error, stopped otherwise
 * @param name name the service is defined under
 * @param service its definition and runtime as the API reports them
 * @returns the neutral state
 */
export function toServiceState(
  name: string,
  service: SpriteServiceStatus,
): GuestServiceState {
  const status = runtimeStatus(service);
  const startedAt = startTime(service.runtime.started_at);

  return {
    name,
    needs: [...(service.needs ?? [])],
    ...(status && { status }),
    ...(startedAt !== undefined && { startedAt }),
  };
}

/**
 * reads the status a service's runtime reports
 * @param service definition and runtime
 * @returns the neutral status, absent while the Sprite sleeps and so cannot tell
 */
function runtimeStatus(
  service: SpriteServiceStatus,
): GuestServiceState['status'] {
  if (isRunning(service)) {
    return 'running';
  }
  const { error } = service.runtime;
  if (error === SLEEPING_ERROR) {
    return undefined;
  }

  return typeof error === 'string' && error.length > 0 ? 'failed' : 'stopped';
}

/**
 * reads a start time given as an ISO string or in Unix milliseconds
 * @param value the runtime's `started_at`
 * @returns the ISO time, absent when the value is neither form
 */
function startTime(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value !== 'number') {
    return undefined;
  }
  const date = new Date(value);

  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/**
 * tells whether a service's runtime reports it running
 * @param service definition and runtime
 * @returns true when the runtime says it is running
 */
export function isRunning(service: SpriteServiceStatus): boolean {
  return service.runtime.running === true;
}

/**
 * polls a service until its runtime reports it running
 * @param target client, Sprite and service
 */
export async function waitForService(target: ServiceTarget): Promise<void> {
  const { api, sprite, name } = target;
  const deadline = Date.now() + SERVICE_STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (isRunning(await api.getService(sprite, name))) {
      return;
    }
    await delay(SERVICE_POLL_INTERVAL_MS, undefined, {
      signal: currentOperation()?.signal,
    });
  }
  throw new CommandFault({
    code: 'PROVIDER',
    message: `Sprite service ${sanitizeGuestDiagnostic(name)} did not reach running state`,
  });
}
