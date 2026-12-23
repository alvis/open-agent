import { describe, expect, it, vi } from 'vitest';

import { spritesRequest } from '#adapters/drivers/providers/sprite/transport';
import { InteractionExit } from '#kernel/navigation';
import { OperationContext, withOperation } from '#kernel/operation';

const { delay } = vi.hoisted(() => ({
  delay: vi.fn(async (_ms: number) => undefined),
}));

vi.mock('node:timers/promises', () => ({ setTimeout: delay }));

/** what undici throws when a connection drops before an answer */
const DROPPED = new TypeError('fetch failed');

/**
 * answers with newline-delimited JSON events, as mutating routes do
 * @param events events in stream order
 * @returns a 200 NDJSON response
 */
function stream(...events: readonly unknown[]): Response {
  return new Response(
    events.map((event) => `${JSON.stringify(event)}\n`).join(''),
    { headers: { 'content-type': 'application/x-ndjson' } },
  );
}

/**
 * answers 200 with a body that breaks off after its first bytes, as a
 * connection reset mid-reply does
 * @param error what reading the rest of the body raises
 * @returns a response whose body read fails
 */
function brokenOff(error: Error = new TypeError('terminated')): Response {
  return new Response(
    new ReadableStream({
      start: (controller) => {
        controller.enqueue(new TextEncoder().encode('{"type":'));
        controller.error(error);
      },
    }),
    { headers: { 'content-type': 'application/x-ndjson' } },
  );
}

/**
 * answers with a rate-limit refusal
 * @param retryAfter Retry-After header value
 * @returns a 429 response
 */
function refused(retryAfter: string): Response {
  return Response.json(
    { error: 'rate limited' },
    { status: 429, headers: { 'retry-after': retryAfter } },
  );
}

describe('fn:spritesRequest', () => {
  it('should send the bearer token and the API version header with a JSON body', async () => {
    const fetch = vi.fn<(url: URL, init?: RequestInit) => Promise<Response>>(
      async () => Response.json({ name: 'box' }),
    );
    vi.stubGlobal('fetch', fetch);

    const reply = await spritesRequest('token-1', {
      method: 'POST',
      path: '/sprites',
      body: { name: 'box' },
    });

    expect(reply).toEqual({ name: 'box' });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url.href).toBe('https://api.sprites.dev/v1/sprites');
    expect(Object.fromEntries(new Headers(init?.headers))).toEqual({
      'authorization': 'Bearer token-1',
      'content-type': 'application/json',
      'sprites-api-version': '2026-12-01',
    });
    expect(init?.body).toBe('{"name":"box"}');
  });

  it('should send raw bytes as an octet stream', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({}));
    vi.stubGlobal('fetch', fetch);
    const bytes = new TextEncoder().encode('hello');

    await spritesRequest('token-1', {
      method: 'PUT',
      path: '/sprites/box/fs/write?path=%2Ftmp%2Fa',
      body: bytes,
    });

    const [, init] = fetch.mock.calls[0]!;
    expect(new Headers(init?.headers).get('content-type')).toBe(
      'application/octet-stream',
    );
    expect(init?.body).toBe(bytes);
  });

  it('should return the events of a successful stream', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof globalThis.fetch>(async () =>
        stream(
          { type: 'sprite_status', status: 'stopping' },
          {
            type: 'sprite_stopped',
            status: 'suspended',
          },
        ),
      ),
    );

    await expect(
      spritesRequest('token-1', { method: 'POST', path: '/sprites/box/stop' }),
    ).resolves.toEqual([
      { type: 'sprite_status', status: 'stopping' },
      { type: 'sprite_stopped', status: 'suspended' },
    ]);
  });

  it('should read an unlabelled stream of several events as a stream', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof globalThis.fetch>(
        async () => new Response('{"type":"a"}\n{"type":"b"}\n'),
      ),
    );

    await expect(
      spritesRequest('token-1', { method: 'POST', path: '/sprites/box/stop' }),
    ).resolves.toEqual([{ type: 'a' }, { type: 'b' }]);
  });

  it('should fail on an error event inside a 200 stream', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof globalThis.fetch>(async () =>
        stream(
          { type: 'sprite_status', accepted: 'update' },
          {
            type: 'error',
            error: {
              code: 'disk_size_cannot_shrink',
              message: 'cannot shrink',
            },
          },
        ),
      ),
    );

    await expect(
      spritesRequest('token-1', {
        method: 'PUT',
        path: '/sprites/box',
        body: { config: { max_disk_gb: 10 } },
      }),
    ).rejects.toMatchObject({
      code: 'failed',
      apiCode: 'disk_size_cannot_shrink',
      message: 'Sprites API PUT /sprites/box failed: cannot shrink',
    });
  });

  it('should fail on a lone error event answered as JSON', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof globalThis.fetch>(async () =>
        Response.json({ type: 'error', code: 'busy', error: 'Busy' }),
      ),
    );

    await expect(
      spritesRequest('token-1', { method: 'POST', path: '/sprites/box/start' }),
    ).rejects.toMatchObject({ code: 'failed', apiCode: 'busy' });
  });

  it('should return nothing for an empty answer', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof globalThis.fetch>(
        async () => new Response(null, { status: 204 }),
      ),
    );

    await expect(
      spritesRequest('token-1', { method: 'DELETE', path: '/sprites/box' }),
    ).resolves.toBeUndefined();
  });

  it('should reject a successful body that is not JSON', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof globalThis.fetch>(async () => new Response('<html>')),
    );

    await expect(
      spritesRequest('token-1', { method: 'GET', path: '/sprites/box' }),
    ).rejects.toMatchObject({ code: 'failed' });
  });

  it('should map an error status onto a neutral failure without retrying it', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json(
        { error: { code: 'not_found', message: 'Sprite not found' } },
        { status: 404 },
      ),
    );
    vi.stubGlobal('fetch', fetch);

    await expect(
      spritesRequest('token-1', { method: 'GET', path: '/sprites/gone' }),
    ).rejects.toMatchObject({ code: 'not-found', status: 404 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('should send a read again after its connection drops, backing off between attempts', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>(async () => Response.json({ name: 'box' }))
      .mockRejectedValueOnce(DROPPED)
      .mockResolvedValueOnce(new Response('busy', { status: 503 }));
    vi.stubGlobal('fetch', fetch);

    await expect(
      spritesRequest('token-1', { method: 'GET', path: '/sprites/box' }),
    ).resolves.toEqual({ name: 'box' });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(delay.mock.calls.map(([ms]) => ms)).toEqual([500, 1000]);
  });

  it('should report a transient failure once a read has failed every attempt', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      throw DROPPED;
    });
    vi.stubGlobal('fetch', fetch);

    await expect(
      spritesRequest('token-1', { method: 'GET', path: '/sprites/box' }),
    ).rejects.toMatchObject({ code: 'transient', cause: DROPPED });
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('should send a write once when its connection drops', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      throw DROPPED;
    });
    vi.stubGlobal('fetch', fetch);

    await expect(
      spritesRequest('token-1', { method: 'POST', path: '/sprites' }),
    ).rejects.toMatchObject({ code: 'transient', cause: DROPPED });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('should send a read again when its reply drops mid-body', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>(async () => Response.json({ name: 'box' }))
      .mockResolvedValueOnce(brokenOff());
    vi.stubGlobal('fetch', fetch);

    await expect(
      spritesRequest('token-1', { method: 'GET', path: '/sprites/box' }),
    ).resolves.toEqual({ name: 'box' });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(delay.mock.calls.map(([ms]) => ms)).toEqual([500]);
  });

  it('should fail a write whose reply drops mid-body as transient with an unknown outcome, after one send', async () => {
    const timeout = new DOMException('timed out', 'TimeoutError');
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      brokenOff(timeout),
    );
    vi.stubGlobal('fetch', fetch);

    const failure: unknown = await spritesRequest('token-1', {
      method: 'POST',
      path: '/sprites/box/start',
    }).catch((error: unknown) => error);

    expect(failure).toMatchObject({
      code: 'transient',
      cause: timeout,
      message: expect.stringContaining('may have taken effect'),
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('should surface a cancellation while the reply is read as the cancellation', async () => {
    const controller = new AbortController();
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof globalThis.fetch>(async () => {
        controller.abort();

        return new Response(new ReadableStream({ start: () => undefined }));
      }),
    );
    const operation = new OperationContext({ signal: controller.signal });

    await expect(
      withOperation(operation, async () =>
        spritesRequest('token-1', { method: 'GET', path: '/sprites/box' }),
      ),
    ).rejects.toEqual(new InteractionExit('cancel'));
  });

  it.each([
    ['an empty token', ''],
    ['a token with a line break', 'secret-part\nrest'],
    ['a token with a space', 'secret-part rest'],
  ])(
    'should refuse %s as an authentication failure without quoting it',
    async (_case, token) => {
      const fetch = vi.fn<typeof globalThis.fetch>(async () =>
        Response.json({}),
      );
      vi.stubGlobal('fetch', fetch);

      const failure: unknown = await spritesRequest(token, {
        method: 'GET',
        path: '/sprites/box',
      }).catch((error: unknown) => error);

      expect(failure).toMatchObject({ code: 'authentication' });
      expect((failure as Error).message).not.toContain('secret');
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it('should send a write again after a rate-limit refusal, waiting as asked', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>(async () => Response.json({ name: 'box' }))
      .mockResolvedValueOnce(refused('2'))
      .mockResolvedValueOnce(
        refused(new Date(Date.now() + 60_000).toUTCString()),
      )
      .mockResolvedValueOnce(refused('not a date'));
    vi.stubGlobal('fetch', fetch);

    await expect(
      spritesRequest('token-1', { method: 'POST', path: '/sprites' }),
    ).resolves.toEqual({ name: 'box' });
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(delay.mock.calls.map(([ms]) => ms)).toEqual([2000, 8000, 2000]);
  });

  it('should stop sending a read again once the command is cancelled during its backoff', async () => {
    const controller = new AbortController();
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      throw DROPPED;
    });
    vi.stubGlobal('fetch', fetch);
    delay.mockImplementationOnce(async () => {
      controller.abort();
    });
    const operation = new OperationContext({ signal: controller.signal });

    await expect(
      withOperation(operation, async () =>
        spritesRequest('token-1', { method: 'GET', path: '/sprites/box' }),
      ),
    ).rejects.toEqual(new InteractionExit('cancel'));
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('should abort a request in flight with the command', async () => {
    const controller = new AbortController();
    const signals: AbortSignal[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof globalThis.fetch>(async (_url, init) => {
        signals.push(init!.signal!);
        controller.abort();

        return new Promise<never>(() => undefined);
      }),
    );
    const operation = new OperationContext({ signal: controller.signal });

    await expect(
      withOperation(operation, async () =>
        spritesRequest('token-1', { method: 'GET', path: '/sprites/box' }),
      ),
    ).rejects.toEqual(new InteractionExit('cancel'));
    expect(signals[0]?.aborted).toBe(true);
  });

  it('should still send a detached request after the command is cancelled', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ type: 'complete' }),
    );
    vi.stubGlobal('fetch', fetch);
    const operation = new OperationContext({
      signal: new AbortController().signal,
    });

    const reply = await withOperation(operation, async () => {
      operation.close();

      return spritesRequest('token-1', {
        method: 'POST',
        path: '/sprites/box/exec/s1/kill',
        detached: true,
      });
    });

    expect(reply).toEqual({ type: 'complete' });
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
  });
});
