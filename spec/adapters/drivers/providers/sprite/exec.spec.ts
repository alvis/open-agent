import { createServer } from 'node:http';
import { text } from 'node:stream/consumers';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';

import { SpritesApi } from '#adapters/drivers/providers/sprite/client';
import { isSpriteAbsent } from '#adapters/drivers/providers/sprite/failures';
import { InteractionExit } from '#kernel/navigation';
import { OperationContext, withOperation } from '#kernel/operation';

import type { IncomingHttpHeaders } from 'node:http';

import type { SpriteExecSession } from '#adapters/drivers/providers/sprite/exec';

const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 3;

/** the program and variable every command runs behind, so its session can be found */
const MARKED = /^OPEN_AGENT_EXEC=[\da-f-]{36}$/u;

/** what the SDK reads off a socket and how a test drives it */
class SocketStandIn extends EventTarget {
  public static readonly CONNECTING = CONNECTING;
  public static readonly OPEN = OPEN;
  public binaryType = 'blob';
  public readyState = CONNECTING;
  public readonly bufferedAmount = 0;
  public readonly url: URL;
  public readonly sent: Array<string | number[]> = [];
  public readonly close = vi.fn(() => {
    this.readyState = CLOSED;
  });

  /**
   * records the upgrade request
   * @param url upgrade URL
   */
  constructor(url: string) {
    super();
    this.url = new URL(url);
  }

  /** the program and arguments the connection asks for */
  public get argv(): string[] {
    return this.url.searchParams.getAll('cmd');
  }

  /**
   * records one message the SDK sent
   * @param data text or frame bytes
   */
  public send(data: string | Uint8Array): void {
    this.sent.push(typeof data === 'string' ? data : [...data]);
  }

  /** accepts the connection */
  public open(): void {
    this.readyState = OPEN;
    this.dispatchEvent(new Event('open'));
  }

  /**
   * delivers one frame as the API would
   * @param frame stream identity and payload
   */
  public deliver(...frame: number[]): void {
    this.dispatchEvent(
      new MessageEvent('message', { data: Uint8Array.from(frame).buffer }),
    );
  }

  /** loses the connection, as a refused upgrade or a network failure does */
  public drop(): void {
    this.readyState = CLOSED;
    this.dispatchEvent(new Event('error'));
    this.dispatchEvent(Object.assign(new Event('close'), { code: 1006 }));
  }
}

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
       */
      constructor(url: string) {
        super(url);
        sockets.push(this);
      }
    },
  );

  return sockets;
}

/**
 * serves the REST API at the fetch boundary
 * @param respond answers one request from its method and path
 * @returns the requests served, as method and path
 */
function stubFetch(respond: (request: string) => Response): string[] {
  const seen: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const { pathname, search } = new URL(url);
      const request = `${init?.method} ${pathname}${search}`;
      seen.push(request);

      return respond(request);
    }),
  );

  return seen;
}

/**
 * serves the sessions of a Sprite that runs the socket's command beside
 * another one and an earlier one that ended
 * @param sockets sockets opened so far
 * @returns the requests served, as method and path
 */
function stubSessions(sockets: readonly SocketStandIn[]): string[] {
  return stubFetch((request) => {
    const command = sockets[0]!.argv.join(' ');

    return request.startsWith('GET')
      ? Response.json({
          sessions: [
            { id: 's-0', command, is_active: false },
            { id: 's-1', command, is_active: true },
            { id: 's-2', command: 'other', is_active: true },
          ],
        })
      : new Response('{"type":"complete"}\n');
  });
}

/**
 * accepts a connection and waits until the session acts on it
 * @param socket the session's socket
 */
async function connect(socket: SocketStandIn): Promise<void> {
  socket.open();
  await settled();
}

/** waits until every callback already due has run */
async function settled(): Promise<void> {
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/** the requests that end the command of a lost session */
const ENDED = [
  'GET /v1/sprites/box/exec',
  'POST /v1/sprites/box/exec/s-1/kill?signal=KILL',
];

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

describe('mt:spawn', () => {
  it('should run the command under a mark of its own with its environment', () => {
    const sockets = stubSockets();

    api.spawn('box', { argv: ['sh', '-c', 'cat'], env: { A: '1' } });
    api.spawn('box', { argv: ['true'] });

    const [first, second] = sockets;
    expect(first!.url.origin + first!.url.pathname).toBe(
      'wss://api.sprites.dev/v1/sprites/box/exec',
    );
    expect(first!.argv).toEqual([
      '/usr/bin/env',
      expect.stringMatching(MARKED),
      'sh',
      '-c',
      'cat',
    ]);
    expect(first!.url.searchParams.getAll('env')).toEqual(['A=1']);
    expect(second!.argv[1]).not.toBe(first!.argv[1]);
  });

  it('should stream input once connected, relay output, then exit', async () => {
    const sockets = stubSockets();
    const session = api.spawn('box', { argv: ['cat'] });
    const [socket] = sockets;
    const ended = ending(session);
    const output = Promise.all([text(session.stdout), text(session.stderr)]);

    session.stdin.write('hi');
    expect(socket!.sent).toEqual([]);
    socket!.open();
    session.stdin.end();
    await vi.waitFor(() => expect(socket!.sent).toEqual([[0, 104, 105], [4]]));
    socket!.deliver(1, 104, 105);
    socket!.deliver(2, 33);
    socket!.deliver(3, 0);
    // output after the exit is dropped, and takes none before it along
    socket!.deliver(1, 33);
    socket!.deliver(2, 33);

    await expect(ended).resolves.toEqual({ exit: 0 });
    await expect(output).resolves.toEqual(['hi', '!']);
    expect(socket!.close).toHaveBeenCalled();
  });

  it('should discard input that arrives after the command exited', async () => {
    const sockets = stubSockets();
    const session = api.spawn('box', { argv: ['true'] });
    const [socket] = sockets;
    const ended = ending(session);

    await connect(socket!);
    session.stdin.write('late');
    socket!.deliver(3, 0);

    await expect(ended).resolves.toEqual({ exit: 0 });
    await settled();
    expect(socket!.sent).toEqual([]);
  });

  it.each([
    [401, 'authentication', false],
    [403, 'authentication', false],
    [404, 'not-found', true],
  ])(
    'should classify a refused connection by the %i a plain read of the Sprite gets',
    async (status, code, isAbsent) => {
      const seen = stubFetch(() =>
        Response.json({ error: 'refused' }, { status }),
      );
      const sockets = stubSockets();
      const session = api.spawn('box', { argv: ['secret-argument'] });
      const ended = ending(session);
      session.stdin.write('lost');

      sockets[0]!.drop();
      const outcome = (await ended) as { error: Error };

      expect(outcome).toEqual({ error: expect.objectContaining({ code }) });
      expect(isSpriteAbsent(outcome.error)).toBe(isAbsent);
      expect(outcome.error.message).not.toContain('secret-argument');
      expect(seen).toEqual(['GET /v1/sprites/box']);
    },
  );

  it('should fail a refused connection when the Sprite itself reads fine', async () => {
    stubFetch(() => Response.json({ id: 'sprite-1', name: 'box' }));
    const sockets = stubSockets();
    const ended = ending(api.spawn('box', { argv: ['true'] }));

    sockets[0]!.drop();

    await expect(ended).resolves.toEqual({
      error: expect.objectContaining({
        code: 'failed',
        message:
          'The exec session on Sprite box was refused its connection although the Sprite is reachable',
      }),
    });
  });

  it('should fail a session whose connection drops, and still end its command when killed', async () => {
    const sockets = stubSockets();
    const seen = stubSessions(sockets);
    const session = api.spawn('box', { argv: ['sleep', '9'] });
    const ended = ending(session);
    await connect(sockets[0]!);

    sockets[0]!.drop();

    await expect(ended).resolves.toEqual({
      error: expect.objectContaining({
        code: 'failed',
        message: expect.stringContaining('may still be running'),
      }),
    });
    expect(seen).toEqual([]);

    session.kill('KILL');
    session.kill();

    await vi.waitFor(() => expect(seen).toEqual(ENDED));
  });

  it('should keep a kill that fails after the session already failed from reporting twice', async () => {
    const sockets = stubSockets();
    const seen = stubFetch(() => new Response('gone', { status: 404 }));
    const session = api.spawn('box', { argv: ['sleep', '9'] });
    const errors: unknown[] = [];
    session.on('error', (error) => {
      errors.push(error);
    });
    await connect(sockets[0]!);
    sockets[0]!.drop();
    await vi.waitFor(() => expect(errors).toHaveLength(1));

    session.kill();

    await vi.waitFor(() => expect(seen).toHaveLength(1));
    await settled();
    expect(errors).toHaveLength(1);
  });

  it('should fail a session that does not connect in time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const sockets = stubSockets();
    const ended = ending(api.spawn('box', { argv: ['true'] }));

    vi.advanceTimersByTime(30_000);

    await expect(ended).resolves.toEqual({
      error: expect.objectContaining({ code: 'transient' }),
    });
    expect(sockets[0]!.close).toHaveBeenCalled();
  });
});

describe('mt:kill', () => {
  it('should signal a connected command once, then exit as the signal ended it', async () => {
    const sockets = stubSockets();
    const session = api.spawn('box', { argv: ['sleep', '9'] });
    const [socket] = sockets;
    const ended = ending(session);
    socket!.open();

    session.kill();
    session.kill('KILL');
    await vi.waitFor(() =>
      expect(socket!.sent).toEqual(['{"type":"signal","signal":"TERM"}']),
    );
    socket!.deliver(3, 143);

    await expect(ended).resolves.toEqual({ exit: 143 });
  });

  it('should wait for the connection before signalling the command', async () => {
    const sockets = stubSockets();
    const session = api.spawn('box', { argv: ['sleep', '9'] });
    const [socket] = sockets;

    session.kill('KILL');
    await settled();
    expect(socket!.sent).toEqual([]);
    socket!.open();

    await vi.waitFor(() =>
      expect(socket!.sent).toEqual(['{"type":"signal","signal":"KILL"}']),
    );
  });

  it('should report a refused connection rather than a kill it never sent', async () => {
    const sockets = stubSockets();
    stubFetch(() => new Response('gone', { status: 404 }));
    const session = api.spawn('box', { argv: ['sleep', '9'] });
    const ended = ending(session);

    session.kill();
    sockets[0]!.drop();

    await expect(ended).resolves.toEqual({
      error: expect.objectContaining({ code: 'not-found' }),
    });
    expect(sockets[0]!.sent).toEqual([]);
  });

  it('should also end a killed command without its connection, which may be dead', async () => {
    const sockets = stubSockets();
    const seen = stubSessions(sockets);
    const session = api.spawn('box', { argv: ['sleep', '9'] });
    const ended = ending(session);
    await connect(sockets[0]!);

    session.kill('KILL');

    await vi.waitFor(() => expect(seen).toEqual(ENDED));
    sockets[0]!.deliver(3, 137);
    await expect(ended).resolves.toEqual({ exit: 137 });
  });

  it('should end a signalled command whose connection drops before it exits', async () => {
    const sockets = stubSockets();
    const seen = stubSessions(sockets);
    const session = api.spawn('box', { argv: ['sleep', '9'] });
    const ended = ending(session);
    await connect(sockets[0]!);

    session.kill();
    await settled();
    sockets[0]!.drop();

    await expect(ended).resolves.toEqual({
      error: expect.objectContaining({ code: 'failed' }),
    });
    await vi.waitFor(() => expect(seen).toEqual(ENDED));
  });

  it('should fail a command that outlasts the signal and end it without its connection', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const sockets = stubSockets();
    const seen = stubSessions(sockets);
    const session = api.spawn('box', { argv: ['stubborn'] });
    const ended = ending(session);
    sockets[0]!.open();

    session.kill();
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(ended).resolves.toEqual({
      error: expect.objectContaining({
        message: 'The exec session on Sprite box did not end on TERM',
      }),
    });
    await vi.waitFor(() => expect(seen).toEqual(ENDED));

    // what the command still prints is dropped
    sockets[0]!.deliver(1, 33);
    await expect(text(session.stdout)).resolves.toBe('');
  });

  it('should not report a kill failure after an exit that arrived with the kill', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const sockets = stubSockets();
    const session = api.spawn('box', { argv: ['true'] });
    const errors = vi.fn();
    session.on('error', errors);
    const ended = ending(session);
    await connect(sockets[0]!);

    session.kill();
    sockets[0]!.deliver(3, 0);
    await expect(ended).resolves.toEqual({ exit: 0 });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(errors).not.toHaveBeenCalled();
    expect(sockets[0]!.sent).toEqual([]);
  });

  it('should do nothing once the command has exited', async () => {
    const sockets = stubSockets();
    const session = api.spawn('box', { argv: ['true'] });
    const ended = ending(session);
    await connect(sockets[0]!);
    sockets[0]!.deliver(3, 0);
    await ended;

    session.kill();
    await settled();

    expect(sockets[0]!.sent).toEqual([]);
  });
});

describe('mt:exec', () => {
  it('should write the input and capture output and exit status', async () => {
    const sockets = stubSockets();

    const pending = api.exec('box', { argv: ['cat'], stdin: 'in' });
    const [socket] = sockets;
    socket!.open();
    await vi.waitFor(() => expect(socket!.sent).toEqual([[0, 105, 110], [4]]));
    socket!.deliver(1, 111, 117, 116);
    socket!.deliver(2, 101);
    socket!.deliver(3, 3);

    await expect(pending).resolves.toEqual({
      exitCode: 3,
      stdout: 'out',
      stderr: 'e',
    });
  });

  it('should kill a command that outlasts its timeout', async () => {
    const sockets = stubSockets();

    const pending = api.exec('box', { argv: ['sleep', '9'], timeoutMs: 20 });
    sockets[0]!.open();

    await expect(pending).rejects.toMatchObject({
      code: 'failed',
      message: 'The command on Sprite box did not finish within 20 ms',
    });
    await vi.waitFor(() =>
      expect(sockets[0]!.sent).toContain('{"type":"signal","signal":"KILL"}'),
    );
  });

  it('should kill the command when the caller cancels, even though the caller is gone', async () => {
    const sockets = stubSockets();
    const controller = new AbortController();
    const operation = new OperationContext({ signal: controller.signal });

    const pending = withOperation(operation, async () =>
      api.exec('box', { argv: ['sleep', '9'] }),
    );
    sockets[0]!.open();
    controller.abort();

    await expect(pending).rejects.toEqual(new InteractionExit('cancel'));
    await vi.waitFor(() =>
      expect(sockets[0]!.sent).toContain('{"type":"signal","signal":"KILL"}'),
    );
  });

  it('should end a command whose connection dropped, since it may still be running', async () => {
    const sockets = stubSockets();
    const seen = stubSessions(sockets);

    const pending = api.exec('box', { argv: ['sh', '-c', 'install'] });
    sockets[0]!.open();
    await vi.waitFor(() => expect(sockets[0]!.sent).toEqual([[4]]));
    sockets[0]!.drop();

    await expect(pending).rejects.toMatchObject({ code: 'failed' });
    await vi.waitFor(() => expect(seen).toEqual(ENDED));
  });
});

describe('global WebSocket upgrade', () => {
  it('should send the bearer token on a real upgrade request', async () => {
    const upgrades: IncomingHttpHeaders[] = [];
    const server = createServer();
    const endpoint = new WebSocketServer({ server });
    endpoint.on('connection', (socket, request) => {
      upgrades.push(request.headers);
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
    const Native = WebSocket;
    vi.stubGlobal(
      'WebSocket',
      class extends Native {
        /**
         * sends the SDK's own handshake to the local server instead
         * @param _url upgrade URL the SDK asked for
         * @param init handshake settings the SDK chose
         */
        constructor(_url: string, init?: WebSocketInit) {
          super(local, init);
        }
      },
    );

    try {
      await expect(api.exec('box', { argv: ['true'] })).resolves.toEqual({
        exitCode: 0,
        stdout: 'ok',
        stderr: '',
      });
      expect(upgrades).toEqual([
        expect.objectContaining({ authorization: 'Bearer token-1' }),
      ]);
    } finally {
      endpoint.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });
});
