import { createServer } from 'node:http';
import { text } from 'node:stream/consumers';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';

import { SpritesApi } from '#adapters/drivers/providers/sprite/client';
import { isSpriteAbsent } from '#adapters/drivers/providers/sprite/failures';
import { InteractionExit } from '#kernel/navigation';
import { OperationContext, withOperation } from '#kernel/operation';

import type { IncomingHttpHeaders } from 'node:http';

import type { Mock } from 'vitest';

import type { SpriteExecSession } from '#adapters/drivers/providers/sprite/exec';

/** what the session reads off an upgraded socket and how a test drives it */
class SocketStandIn extends EventTarget {
  public binaryType = 'blob';
  public readonly url: string;
  public readonly headers: Record<string, string>;
  public readonly sent: number[][] = [];
  public readonly close = vi.fn(() => undefined);

  /**
   * records the upgrade request
   * @param url upgrade URL
   * @param init handshake settings
   * @param init.headers handshake headers
   */
  constructor(url: string | URL, init?: { headers?: Record<string, string> }) {
    super();
    this.url = String(url);
    this.headers = { ...init?.headers };
  }

  /**
   * records one frame the session sent
   * @param data frame bytes
   */
  public send(data: Uint8Array): void {
    this.sent.push([...data]);
  }

  /**
   * delivers one message as the API would
   * @param data text, frame bytes, or anything else the socket might carry
   */
  public deliver(data: unknown): void {
    this.dispatchEvent(
      new MessageEvent('message', {
        data: Array.isArray(data) ? Uint8Array.from(data).buffer : data,
      }),
    );
  }

  /** reports the session's identity, as the API does first */
  public start(): void {
    this.deliver(
      JSON.stringify({ type: 'session_info', session_id: 's-1', tty: false }),
    );
  }

  /**
   * closes the socket from the far side
   * @param code close code
   */
  public drop(code: number): void {
    this.dispatchEvent(Object.assign(new Event('close'), { code }));
  }
}

/** the fetch boundary as the client calls it: always with a URL */
type FetchDouble = (url: URL, init?: RequestInit) => Promise<Response>;

const api = new SpritesApi('token-1');

/**
 * replaces the global WebSocket with stand-ins
 * @returns every socket opened, in order
 */
function stubSockets(): SocketStandIn[] {
  const sockets: SocketStandIn[] = [];
  vi.stubGlobal(
    'WebSocket',
    class extends SocketStandIn {
      /**
       * records the socket for the test
       * @param url upgrade URL
       * @param init handshake settings
       * @param init.headers handshake headers
       */
      constructor(
        url: string | URL,
        init?: { headers?: Record<string, string> },
      ) {
        super(url, init);
        sockets.push(this);
      }
    },
  );

  return sockets;
}

/**
 * serves the REST API at the fetch boundary
 * @param respond answers one request from its URL and settings
 * @returns the fetch double
 */
function stubFetch(
  respond: (url: URL, init?: RequestInit) => Response = () =>
    Response.json({ type: 'complete' }),
): Mock<FetchDouble> {
  const served = vi.fn<FetchDouble>(async (url, init) => respond(url, init));
  vi.stubGlobal('fetch', served);

  return served;
}

/**
 * answers with newline-delimited JSON events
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
 * waits for how a session ends
 * @param session running session
 * @returns its exit status or failure
 */
async function ending(
  session: SpriteExecSession,
): Promise<{ exit: number } | { error: unknown }> {
  return new Promise((resolve) => {
    session.once('exit', (exit) => resolve({ exit }));
    session.once('error', (error) => resolve({ error }));
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('mt:exec', () => {
  it('should run a command and capture its output and exit status from the stream', async () => {
    const fetch = stubFetch(() =>
      stream(
        { type: 'exec_status', status: 'started', argv: ['ls'] },
        { type: 'stdout', data: 'a\n' },
        { type: 'exec', exit_status: 2, stdout: 'a\n', stderr: 'oops\n' },
      ),
    );

    await expect(
      api.exec('box', { argv: ['ls', '/'], timeoutMs: 5000 }),
    ).resolves.toEqual({
      exitCode: 2,
      stdout: 'a\n',
      stderr: 'oops\n',
      truncated: false,
    });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url.href).toBe('https://api.sprites.dev/v1/sprites/box/exec');
    expect(init?.body).toBe(
      JSON.stringify({ argv: ['ls', '/'], timeout_ms: 5000 }),
    );
  });

  it('should join streamed output when the result collected none', async () => {
    stubFetch(() =>
      stream(
        { type: 'stdout', data: 'a' },
        { type: 'stderr', data: 'b' },
        { type: 'stdout', data: 'c' },
        { type: 'exec', exit_status: 0, truncated: true },
      ),
    );

    await expect(api.exec('box', { argv: ['true'] })).resolves.toEqual({
      exitCode: 0,
      stdout: 'ac',
      stderr: 'b',
      truncated: true,
    });
  });

  it('should fail a command the stream reports as failed', async () => {
    stubFetch(() =>
      stream({
        type: 'error',
        error: { code: 'exec_timeout', message: 'timed out' },
      }),
    );

    await expect(
      api.exec('box', { argv: ['sleep', '9'] }),
    ).rejects.toMatchObject({
      code: 'failed',
      apiCode: 'exec_timeout',
    });
  });

  it('should fail a stream that ends without an exit status', async () => {
    stubFetch(() => stream({ type: 'exec_status', status: 'started' }));

    await expect(api.exec('box', { argv: ['true'] })).rejects.toMatchObject({
      code: 'failed',
    });
  });
});

describe('mt:spawn', () => {
  it('should open the session with the auth and API version headers on the upgrade', () => {
    const sockets = stubSockets();

    api.spawn('box', {
      argv: ['sh', '-c', 'cat'],
      env: { A: '1' },
      dir: '/work',
      user: 'agent',
    });

    expect(
      sockets.map(({ url, headers, binaryType }) => ({
        url,
        headers,
        binaryType,
      })),
    ).toEqual([
      {
        url: 'wss://api.sprites.dev/v1/sprites/box/exec?cmd=sh&cmd=-c&cmd=cat&tty=false&env=A%3D1&dir=%2Fwork&user=agent',
        headers: {
          'authorization': 'Bearer token-1',
          'sprites-api-version': '2026-12-01',
        },
        binaryType: 'arraybuffer',
      },
    ]);
  });

  it('should stream input once started, relay output, then exit', async () => {
    const sockets = stubSockets();
    const session = api.spawn('box', { argv: ['cat'] });
    const [socket] = sockets;
    const ended = ending(session);
    const output = Promise.all([text(session.stdout), text(session.stderr)]);

    session.stdin.write('hi');
    expect(socket!.sent).toEqual([]);
    socket!.start();
    session.stdin.end();
    await vi.waitFor(() => expect(socket!.sent).toEqual([[0, 104, 105], [4]]));
    socket!.deliver([1, 104, 105]);
    socket!.deliver([2, 33]);
    socket!.deliver([3, 0]);
    socket!.deliver([1, 33]);
    socket!.deliver([2, 33]);

    await expect(ended).resolves.toEqual({ exit: 0 });
    await expect(output).resolves.toEqual(['hi', '!']);
    expect(session.sessionId).toBe('s-1');
    expect(socket!.close).toHaveBeenCalled();
  });

  it('should ignore messages it does not read', async () => {
    const sockets = stubSockets();
    const session = api.spawn('box', { argv: ['true'] });
    const [socket] = sockets;
    const ended = ending(session);

    socket!.deliver('not json');
    socket!.deliver('42');
    socket!.deliver('{"type":"resize"}');
    socket!.deliver(new Blob(['x']));
    socket!.deliver([9, 1]);
    socket!.deliver(JSON.stringify({ type: 'exit', exit_code: 5 }));
    socket!.deliver([3, 1]);

    await expect(ended).resolves.toEqual({ exit: 5 });
  });

  it('should fail an exit frame without a status', async () => {
    const sockets = stubSockets();
    const session = api.spawn('box', { argv: ['true'] });
    const ended = ending(session);

    sockets[0]!.deliver([3]);

    await expect(ended).resolves.toEqual({
      error: expect.objectContaining({ code: 'failed' }),
    });
  });

  it.each([
    [401, 'authentication', false],
    [403, 'authentication', false],
    [404, 'not-found', true],
  ])(
    'should classify a refused upgrade by the %i a plain read of the Sprite gets',
    async (status, code, isAbsent) => {
      const fetch = stubFetch(() =>
        Response.json({ error: 'refused' }, { status }),
      );
      const sockets = stubSockets();
      const session = api.spawn('box', { argv: ['true'] });
      const ended = ending(session);
      session.stdin.write('lost');

      sockets[0]!.drop(1006);
      const outcome = await ended;

      expect(outcome).toEqual({ error: expect.objectContaining({ code }) });
      expect(isSpriteAbsent((outcome as { error: unknown }).error)).toBe(
        isAbsent,
      );
      expect(
        fetch.mock.calls.map(([url, init]) => [init?.method, url.href]),
      ).toEqual([['GET', 'https://api.sprites.dev/v1/sprites/box']]);
    },
  );

  it('should fail a refused upgrade when the Sprite itself reads fine', async () => {
    stubFetch(() => Response.json({ id: 'sprite-1', name: 'box' }));
    const sockets = stubSockets();
    const session = api.spawn('box', { argv: ['true'] });
    const ended = ending(session);

    sockets[0]!.drop(1006);

    await expect(ended).resolves.toEqual({
      error: expect.objectContaining({
        code: 'failed',
        message: expect.stringContaining('refused'),
      }),
    });
  });

  it('should fail a session whose socket drops after it started, keeping its identity so kill still reaches the command', async () => {
    const fetch = stubFetch();
    const sockets = stubSockets();
    const session = api.spawn('box', { argv: ['sleep', '9'] });
    const ended = ending(session);
    sockets[0]!.start();

    sockets[0]!.drop(1006);

    await expect(ended).resolves.toEqual({
      error: expect.objectContaining({
        code: 'failed',
        message: expect.stringContaining('may still be running'),
      }),
    });
    expect(session.sessionId).toBe('s-1');
    expect(fetch).not.toHaveBeenCalled();

    session.kill('KILL');
    session.kill();

    await vi.waitFor(() =>
      expect(
        fetch.mock.calls.map(([url, init]) => [url.href, init?.body]),
      ).toEqual([
        [
          'https://api.sprites.dev/v1/sprites/box/exec/s-1/kill',
          '{"signal":"KILL"}',
        ],
      ]),
    );
  });

  it('should keep a kill that fails after the session already failed from reporting twice', async () => {
    const fetch = stubFetch(() =>
      Response.json({ error: 'down' }, { status: 500 }),
    );
    const sockets = stubSockets();
    const session = api.spawn('box', { argv: ['sleep', '9'] });
    const errors: unknown[] = [];
    session.on('error', (error) => {
      errors.push(error);
    });
    sockets[0]!.start();
    sockets[0]!.drop(1006);

    session.kill();

    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setImmediate(resolve));
    expect(errors).toEqual([expect.objectContaining({ code: 'failed' })]);
  });

  it('should fail a session that does not start in time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    stubSockets();
    const session = api.spawn('box', { argv: ['true'] });
    const ended = ending(session);

    vi.advanceTimersByTime(30_000);

    await expect(ended).resolves.toEqual({
      error: expect.objectContaining({ code: 'transient' }),
    });
  });
});

describe('mt:kill', () => {
  it('should signal a started session through the API, then exit as the signal ended it', async () => {
    const fetch = stubFetch();
    const sockets = stubSockets();
    const session = api.spawn('box', { argv: ['sleep', '9'] });
    const ended = ending(session);
    sockets[0]!.start();

    session.kill();
    session.kill('KILL');

    await expect(ended).resolves.toEqual({ exit: 143 });
    expect(
      fetch.mock.calls.map(([url, init]) => [url.href, init?.body]),
    ).toEqual([
      [
        'https://api.sprites.dev/v1/sprites/box/exec/s-1/kill',
        '{"signal":"TERM"}',
      ],
    ]);
    expect(sockets[0]!.close).toHaveBeenCalled();
  });

  it('should wait for the session to start before signalling it', async () => {
    const fetch = stubFetch();
    const sockets = stubSockets();
    const session = api.spawn('box', { argv: ['sleep', '9'] });
    const ended = ending(session);

    session.kill('KILL');
    expect(fetch).not.toHaveBeenCalled();
    sockets[0]!.start();

    await expect(ended).resolves.toEqual({ exit: 137 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('should not report a kill it never sent when the socket closes before the session started', async () => {
    const fetch = stubFetch();
    const sockets = stubSockets();
    const session = api.spawn('box', { argv: ['sleep', '9'] });
    const ended = ending(session);

    session.kill();
    sockets[0]!.drop(1006);

    await expect(ended).resolves.toEqual({
      error: expect.objectContaining({ code: 'failed' }),
    });
    expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual(['GET']);
  });

  it('should exit as killed once the kill request succeeds, even after the socket closed', async () => {
    const fetch = stubFetch();
    const sockets = stubSockets();
    const session = api.spawn('box', { argv: ['sleep', '9'] });
    const ended = ending(session);
    sockets[0]!.start();

    session.kill();
    sockets[0]!.drop(1006);

    await expect(ended).resolves.toEqual({ exit: 143 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('should report a kill whose request fails after the socket closed, not a signal exit', async () => {
    stubFetch(() => Response.json({ error: 'down' }, { status: 500 }));
    const sockets = stubSockets();
    const session = api.spawn('box', { argv: ['sleep', '9'] });
    const ended = ending(session);
    sockets[0]!.start();

    session.kill();
    sockets[0]!.drop(1006);

    await expect(ended).resolves.toEqual({
      error: expect.objectContaining({ code: 'transient' }),
    });
  });

  it('should report a kill the API refused, since the command may still run', async () => {
    stubFetch(() => Response.json({ error: 'gone' }, { status: 404 }));
    const sockets = stubSockets();
    const session = api.spawn('box', { argv: ['sleep', '9'] });
    const ended = ending(session);
    sockets[0]!.start();

    session.kill();

    await expect(ended).resolves.toEqual({
      error: expect.objectContaining({ code: 'not-found' }),
    });
  });

  it('should do nothing once the command has exited', async () => {
    const fetch = stubFetch();
    const sockets = stubSockets();
    const session = api.spawn('box', { argv: ['true'] });
    const ended = ending(session);
    sockets[0]!.start();
    sockets[0]!.deliver([3, 0]);
    await ended;

    session.kill();

    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('mt:execSession', () => {
  it('should write the input and capture output and exit status', async () => {
    const sockets = stubSockets();

    const pending = api.execSession('box', {
      argv: ['cat'],
      stdin: 'in',
      env: { A: '1' },
    });
    const [socket] = sockets;
    socket!.start();
    await vi.waitFor(() => expect(socket!.sent).toEqual([[0, 105, 110], [4]]));
    socket!.deliver([1, 111, 117, 116]);
    socket!.deliver([2, 101]);
    socket!.deliver([3, 3]);

    await expect(pending).resolves.toEqual({
      exitCode: 3,
      stdout: 'out',
      stderr: 'e',
      truncated: false,
    });
  });

  it('should kill a command that outlasts its timeout', async () => {
    const fetch = stubFetch();
    const sockets = stubSockets();

    const pending = api.execSession('box', {
      argv: ['sleep', '9'],
      timeoutMs: 20,
    });
    sockets[0]!.start();

    await expect(pending).rejects.toMatchObject({ code: 'failed' });
    await vi.waitFor(() =>
      expect(fetch.mock.calls.map(([, init]) => init?.body)).toEqual([
        '{"signal":"KILL"}',
      ]),
    );
  });

  it('should kill the command when the caller cancels, even though the caller is gone', async () => {
    const fetch = stubFetch();
    const sockets = stubSockets();
    const controller = new AbortController();
    const operation = new OperationContext({ signal: controller.signal });

    const pending = withOperation(operation, async () =>
      api.execSession('box', { argv: ['sleep', '9'] }),
    );
    sockets[0]!.start();
    controller.abort();

    await expect(pending).rejects.toEqual(new InteractionExit('cancel'));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  });

  it('should report a session whose upgrade was refused', async () => {
    stubFetch();
    const sockets = stubSockets();

    const pending = api.execSession('box', { argv: ['true'] });
    sockets[0]!.drop(1011);

    await expect(pending).rejects.toMatchObject({ code: 'failed' });
  });

  it('should kill a command whose session dropped, since it may still be running', async () => {
    const fetch = stubFetch();
    const sockets = stubSockets();

    const pending = api.execSession('box', { argv: ['sh', '-c', 'install'] });
    sockets[0]!.start();
    sockets[0]!.drop(1006);

    await expect(pending).rejects.toMatchObject({ code: 'failed' });
    await vi.waitFor(() =>
      expect(fetch.mock.calls.map(([, init]) => init?.body)).toEqual([
        '{"signal":"KILL"}',
      ]),
    );
  });
});

describe('global WebSocket upgrade', () => {
  it('should send the bearer token and API version header on a real upgrade request', async () => {
    const upgrades: IncomingHttpHeaders[] = [];
    const server = createServer();
    const endpoint = new WebSocketServer({ server });
    endpoint.on('connection', (socket, request) => {
      upgrades.push(request.headers);
      socket.send(
        JSON.stringify({ type: 'session_info', session_id: 's-9', tty: false }),
      );
      socket.send(Buffer.of(1, 111, 107));
      socket.send(Buffer.of(3, 0));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Local upgrade server has no TCP address');
    }
    const local = `ws://127.0.0.1:${address.port}/`;
    const requested: string[] = [];
    const Native = WebSocket;
    vi.stubGlobal(
      'WebSocket',
      class extends Native {
        /**
         * sends the client's own handshake to the local server instead
         * @param url upgrade URL the client asked for
         * @param init handshake settings the client chose
         */
        constructor(url: string | URL, init?: WebSocketInit) {
          requested.push(String(url));
          super(local, init);
        }
      },
    );

    try {
      const session = api.spawn('box', { argv: ['true'] });
      const output = text(session.stdout);

      await expect(ending(session)).resolves.toEqual({ exit: 0 });
      await expect(output).resolves.toBe('ok');
      expect(requested).toEqual([
        'wss://api.sprites.dev/v1/sprites/box/exec?cmd=true&tty=false',
      ]);
      expect(upgrades).toEqual([
        expect.objectContaining({
          'authorization': 'Bearer token-1',
          'sprites-api-version': '2026-12-01',
        }),
      ]);
    } finally {
      endpoint.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
