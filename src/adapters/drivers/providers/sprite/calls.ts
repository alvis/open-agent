import { setTimeout as delay } from 'node:timers/promises';

import { runOperation } from '#kernel/operation';
import { ProviderFault } from '#kernel/provider-fault';

import { rateLimitSeconds, sdkFailure } from './failures';

/** a read is tried this often in all before a transient failure is reported */
const READ_ATTEMPTS = 4;
/**
 * a call the API refuses for its rate is tried this often in all; the refusal
 * comes before the API acts, so even a write is safe to repeat
 */
const RATE_LIMIT_ATTEMPTS = 6;
const RETRY_BASE_MS = 500;
/** no wait between attempts exceeds this, whatever the API asks for */
const RETRY_LIMIT_MS = 8000;
const MILLISECONDS_PER_SECOND = 1000;

/**
 * makes an SDK call that changes nothing, so it is safe to send again after a
 * transient failure
 * @param action what the call does, for the diagnostic
 * @param call the SDK call
 * @returns the call's result
 */
export async function readSprites<T>(
  action: string,
  call: () => Promise<T>,
): Promise<T> {
  return callSprites(READ_ATTEMPTS, action, call);
}

/**
 * makes an SDK call that changes something, sent once, because repeating it
 * could act twice, unless the API refused it for its rate; one that got no
 * complete reply is reported as possibly done
 * @param action what the call does, for the diagnostic
 * @param call the SDK call
 * @returns the call's result
 */
export async function writeSprites<T>(
  action: string,
  call: () => Promise<T>,
): Promise<T> {
  try {
    return await callSprites(1, action, call);
  } catch (error) {
    if (error instanceof ProviderFault && isUnanswered(error)) {
      throw new ProviderFault({
        code: error.code,
        message: `${error.message}; the change may have taken effect`,
        cause: error.cause,
      });
    }
    throw error;
  }
}

/**
 * bounds a wait, failing when it outlasts its deadline
 * @param pending work to wait for
 * @param timeoutMs longest wait
 * @param message diagnostic for an expired wait
 * @returns the work's result
 */
export async function withDeadline<T>(
  pending: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  const expired = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => expired.reject(new ProviderFault({ code: 'failed', message })),
    timeoutMs,
  );
  try {
    return await Promise.race([pending, expired.promise]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * makes an SDK call within the current operation, backing off between
 * attempts and honouring the wait the API asks for; cancellation surfaces as
 * its own reason, never as a provider failure
 * @param attempts how often a transient failure may be tried in all
 * @param action what the call does, for the diagnostic
 * @param call the SDK call
 * @returns the call's result
 */
async function callSprites<T>(
  attempts: number,
  action: string,
  call: () => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await runOperation(async () =>
        call().catch((error: unknown) => {
          throw sdkFailure(action, error);
        }),
      );
    } catch (error) {
      if (!(error instanceof ProviderFault) || error.code !== 'transient') {
        throw error;
      }
      const limitedSeconds = rateLimitSeconds(error);
      if (
        attempt >=
        (limitedSeconds === undefined ? attempts : RATE_LIMIT_ATTEMPTS)
      ) {
        throw error;
      }
      const waitMs = Math.max(
        RETRY_BASE_MS * 2 ** (attempt - 1),
        (limitedSeconds ?? 0) * MILLISECONDS_PER_SECOND,
      );
      await runOperation(async () => delay(Math.min(waitMs, RETRY_LIMIT_MS)));
    }
  }
}

/**
 * tells whether a call ended without a complete reply, so its effect is unknown
 * @param fault the failure of the call
 * @returns true for a transient failure that carries no HTTP status
 */
function isUnanswered(fault: ProviderFault): boolean {
  return fault.code === 'transient' && !('status' in fault);
}
