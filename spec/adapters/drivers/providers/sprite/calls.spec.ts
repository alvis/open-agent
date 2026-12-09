import { parseAPIError } from '@fly/sprites';
import { describe, expect, it, vi } from 'vitest';

import {
  readSprites,
  withDeadline,
  writeSprites,
} from '#adapters/drivers/providers/sprite/calls';
import { InteractionExit } from '#kernel/navigation';
import { OperationContext, withOperation } from '#kernel/operation';

const { delay } = vi.hoisted(() => ({
  delay: vi.fn(async (_ms: number) => undefined),
}));

vi.mock('node:timers/promises', () => ({ setTimeout: delay }));

/** how the SDK reports a request whose connection dropped */
const DROPPED = new Error('Network error: fetch failed');

/**
 * builds the refusal the SDK raises for a rate-limited call
 * @param retryAfter Retry-After header value, when the API sends one
 * @returns the SDK's error
 */
function limited(retryAfter?: string): Error {
  return parseAPIError(
    429,
    JSON.stringify({ error: 'rate_limited' }),
    retryAfter === undefined ? {} : { 'retry-after': retryAfter },
  )!;
}

/**
 * builds an SDK call that fails in turn before it answers
 * @param failures what the first calls reject with
 * @returns the recorded call
 */
function callFailing(...failures: readonly Error[]) {
  const call = vi.fn(async () => 'done');
  for (const failure of failures) {
    call.mockRejectedValueOnce(failure);
  }

  return call;
}

describe('fn:readSprites', () => {
  it('should send a read again after a transient failure, backing off between attempts', async () => {
    const call = callFailing(DROPPED, parseAPIError(503, 'busy')!);

    await expect(readSprites('read Sprite box', call)).resolves.toBe('done');
    expect(call).toHaveBeenCalledTimes(3);
    expect(delay.mock.calls.map(([ms]) => ms)).toEqual([500, 1000]);
  });

  it('should report a transient failure once a read has failed every attempt', async () => {
    const call = callFailing(...Array.from({ length: 9 }, () => DROPPED));

    await expect(readSprites('read Sprite box', call)).rejects.toMatchObject({
      code: 'transient',
      message:
        'The Sprites API could not read Sprite box: Network error: fetch failed',
      cause: DROPPED,
    });
    expect(call).toHaveBeenCalledTimes(4);
  });

  it('should not send a refused read again', async () => {
    const call = callFailing(parseAPIError(404, 'gone')!);

    await expect(readSprites('read Sprite box', call)).rejects.toMatchObject({
      code: 'not-found',
      status: 404,
    });
    expect(call).toHaveBeenCalledOnce();
  });

  it('should stop sending a read again once the command is cancelled during its backoff', async () => {
    const controller = new AbortController();
    const operation = new OperationContext({ signal: controller.signal });
    const call = callFailing(DROPPED);
    delay.mockImplementationOnce(async () => {
      controller.abort();
    });

    await expect(
      withOperation(operation, async () => readSprites('read it', call)),
    ).rejects.toEqual(new InteractionExit('cancel'));
    expect(call).toHaveBeenCalledOnce();
  });

  it('should surface a cancellation during a call as the cancellation', async () => {
    const controller = new AbortController();
    const operation = new OperationContext({ signal: controller.signal });

    await expect(
      withOperation(operation, async () =>
        readSprites('read it', async () => {
          controller.abort();

          return new Promise<never>(() => undefined);
        }),
      ),
    ).rejects.toEqual(new InteractionExit('cancel'));
  });
});

describe('fn:writeSprites', () => {
  it('should send a write once when it gets no reply, and say that it may have taken effect', async () => {
    const call = callFailing(DROPPED);

    await expect(writeSprites('delete Sprite box', call)).rejects.toMatchObject(
      {
        code: 'transient',
        message:
          'The Sprites API could not delete Sprite box: Network error: fetch failed; the change may have taken effect',
        cause: DROPPED,
      },
    );
    expect(call).toHaveBeenCalledOnce();
  });

  it('should report a server error as it is, since the API answered', async () => {
    const call = callFailing(parseAPIError(500, 'broken')!);

    await expect(writeSprites('delete Sprite box', call)).rejects.toMatchObject(
      {
        code: 'transient',
        message:
          'The Sprites API could not delete Sprite box: broken (HTTP 500)',
      },
    );
    expect(call).toHaveBeenCalledOnce();
  });

  it('should send a write again after a rate-limit refusal, waiting as asked within the limit', async () => {
    const call = callFailing(limited('2'), limited('60'), limited());

    await expect(writeSprites('delete Sprite box', call)).resolves.toBe('done');
    expect(call).toHaveBeenCalledTimes(4);
    expect(delay.mock.calls.map(([ms]) => ms)).toEqual([2000, 8000, 2000]);
  });

  it('should give up on a write that stays rate limited', async () => {
    const call = callFailing(...Array<Error>(9).fill(limited()));

    await expect(writeSprites('delete Sprite box', call)).rejects.toMatchObject(
      { code: 'transient', status: 429 },
    );
    expect(call).toHaveBeenCalledTimes(6);
  });
});

describe('fn:withDeadline', () => {
  it('should pass on work that ends in time', async () => {
    await expect(
      withDeadline(Promise.resolve('done'), 1000, 'too slow'),
    ).resolves.toBe('done');
  });

  it('should fail work that outlasts its deadline', async () => {
    await expect(
      withDeadline(new Promise<never>(() => undefined), 5, 'too slow'),
    ).rejects.toMatchObject({ code: 'failed', message: 'too slow' });
  });
});
