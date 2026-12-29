import { setTimeout as delay } from 'node:timers/promises';

import { sanitizeGuestDiagnostic } from '#kernel/diagnostics';
import { CommandFault } from '#kernel/faults';
import { currentOperation } from '#kernel/operation';

import type { GuestServiceState } from '#domain/services';

import type { SpritesApi } from './client';
import type { SpriteService } from './wire';

/** one service on one Sprite */
export interface ServiceTarget {
  /** authenticated Sprites client */
  api: SpritesApi;
  /** the Sprite running the service */
  sprite: string;
  /** name the service is defined under */
  name: string;
}

/** how long a started service may take to report running */
const SERVICE_STARTUP_TIMEOUT_MS = 30_000;
const SERVICE_POLL_INTERVAL_MS = 500;
/** the state error of a service on a Sprite that is not running, which tells nothing of the service */
const SLEEPING_ERROR = 'vm_not_running';

/**
 * projects a service onto the neutral service state: running when the API
 * says so, no status while the Sprite sleeps, failed when it holds another
 * error, and the reported status otherwise
 * @param service its definition and state as the API reports them
 * @returns the neutral state
 */
export function toServiceState(service: SpriteService): GuestServiceState {
  const { name, needs, state } = service;
  const status = statusOf(state);

  return {
    name,
    needs: [...needs],
    ...(status && { status }),
    ...(state?.startedAt && { startedAt: state.startedAt }),
  };
}

/**
 * reads the status a service state reports
 * @param state state as the API reports it, when it reports one
 * @returns the neutral status, absent while the Sprite sleeps and so cannot tell
 */
function statusOf(state: SpriteService['state']): GuestServiceState['status'] {
  if (state?.status === 'running' || !state?.error) {
    return state?.status;
  }

  return state.error === SLEEPING_ERROR ? undefined : 'failed';
}

/**
 * tells whether the API reports a service running
 * @param service definition and state
 * @returns true when its state says it is running
 */
export function isRunning(service: SpriteService): boolean {
  return service.state?.status === 'running';
}

/**
 * polls a service until the API reports it running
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
