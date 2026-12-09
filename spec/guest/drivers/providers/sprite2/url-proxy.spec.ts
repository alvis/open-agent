import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { connect } from 'node:net';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import type { ChildProcess } from 'node:child_process';
import type { IncomingHttpHeaders, IncomingMessage, Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/** the proxy as the guest installs it */
const PROXY = resolve(
  import.meta.dirname,
  '../../../../../guest/drivers/providers/sprite2/url-proxy.sh',
);

/** the guest's tool links, where the proxy finds node */
const ENV = { OA_TOOL_LINKS: dirname(process.execPath) };

const execFileAsync = promisify(execFile);

/** what the agent stand-in saw of one request */
interface Seen {
  method?: string;
  url?: string;
  headers: IncomingHttpHeaders;
  body: string;
}

const running: ChildProcess[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const child of running.splice(0)) {
    child.kill();
  }
  await Promise.all(
    servers.splice(0).map(async (server) => {
      server.closeAllConnections();
      server.close();
    }),
  );
});

/**
 * finds a loopback port nothing listens on
 * @returns a port free for the proxy or the agent stand-in
 */
async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');

  return port;
}

/**
 * starts an agent stand-in that answers each request with what it saw and
 * echoes back every WebSocket frame
 * @param port port to listen on
 * @returns what it saw, in order
 */
async function startAgent(port: number): Promise<Seen[]> {
  const seen: Seen[] = [];
  const server = createServer((incoming, outgoing) => {
    let body = '';
    incoming.on('data', (chunk: Buffer) => (body += chunk.toString()));
    incoming.on('end', () => {
      seen.push({
        method: incoming.method,
        url: incoming.url,
        headers: incoming.headers,
        body,
      });
      outgoing.writeHead(201, [
        'Set-Cookie',
        'a=1',
        'Set-Cookie',
        'b=2',
        'Content-Type',
        'text/plain',
      ]);
      outgoing.end('served');
    });
  });
  server.on('upgrade', (incoming, socket) => {
    seen.push({ url: incoming.url, headers: incoming.headers, body: '' });
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
    );
    socket.pipe(socket);
  });
  servers.push(server);
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');

  return seen;
}

/**
 * starts the proxy and waits until it listens
 * @param listenPort port the proxy listens on
 * @param agentPort port the proxy forwards to
 */
async function startProxy(listenPort: number, agentPort: number) {
  const child = spawn(
    '/bin/sh',
    [PROXY, String(listenPort), String(agentPort)],
    {
      env: ENV,
      stdio: 'ignore',
    },
  );
  running.push(child);
  for (;;) {
    const listening = await new Promise<boolean>((done) => {
      const probe = connect(listenPort, '127.0.0.1');
      probe.once('connect', () => {
        probe.destroy();
        done(true);
      });
      probe.once('error', () => done(false));
    });
    if (listening) {
      return;
    }
    await new Promise((done) => setTimeout(done, 50));
  }
}

/**
 * sends a request the way the Sprite does, claiming it arrived over HTTP
 * @param port the proxy's port
 * @returns the response's status, raw headers and body
 */
async function send(port: number) {
  const outgoing = request({
    host: '127.0.0.1',
    port,
    method: 'POST',
    path: '/oauth/token?x=1',
    headers: {
      'X-Forwarded-Proto': 'http',
      'X-Forwarded-Host': 'box.sprites.app',
      'DPoP': 'proof',
    },
  });
  outgoing.end('grant');
  const [response] = (await once(outgoing, 'response')) as [IncomingMessage];
  let body = '';
  for await (const chunk of response) {
    body += String(chunk);
  }

  return { status: response.statusCode, raw: response.rawHeaders, body };
}

describe('cmd:url-proxy', () => {
  it('should refuse a call without both ports with its usage', async () => {
    const result = await execFileAsync('/bin/sh', [PROXY, '37730'], {
      env: ENV,
    }).catch((error: { code: number; stderr: string }) => error);

    expect(result).toEqual(
      expect.objectContaining({
        code: 2,
        stderr: 'usage: url-proxy.sh <listen port> <agent port>\n',
      }),
    );
  });

  it('should forward a request with X-Forwarded-Proto set to https and everything else as received', async () => {
    const [listenPort, agentPort] = [await freePort(), await freePort()];
    const seen = await startAgent(agentPort);
    await startProxy(listenPort, agentPort);

    const response = await send(listenPort);

    expect(response).toEqual({
      status: 201,
      raw: expect.arrayContaining([
        'Set-Cookie',
        'a=1',
        'Set-Cookie',
        'b=2',
      ]) as unknown,
      body: 'served',
    });
    expect(seen).toEqual([
      {
        method: 'POST',
        url: '/oauth/token?x=1',
        headers: expect.objectContaining({
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'box.sprites.app',
          'dpop': 'proof',
        }) as unknown,
        body: 'grant',
      },
    ]);
  });

  it('should forward a WebSocket with X-Forwarded-Proto set to https and relay its frames both ways', async () => {
    const [listenPort, agentPort] = [await freePort(), await freePort()];
    const seen = await startAgent(agentPort);
    await startProxy(listenPort, agentPort);

    const socket = connect(listenPort, '127.0.0.1');
    await once(socket, 'connect');
    socket.write(
      'GET /ws HTTP/1.1\r\nHost: box.sprites.app\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Forwarded-Proto: http\r\n\r\n',
    );
    let received = '';
    socket.on('data', (chunk: Buffer) => {
      received += chunk.toString();
      if (received.endsWith('\r\n\r\n')) {
        socket.write('frame');
      }
    });
    await new Promise<void>((done) => {
      socket.on('data', () => received.endsWith('frame') && done());
    });
    socket.destroy();

    expect(received).toMatch(/^HTTP\/1\.1 101 Switching Protocols\r\n/);
    expect(seen).toEqual([
      {
        url: '/ws',
        headers: expect.objectContaining({
          'host': 'box.sprites.app',
          'x-forwarded-proto': 'https',
        }) as unknown,
        body: '',
      },
    ]);
  });

  it('should hold a request until the agent listens', async () => {
    const [listenPort, agentPort] = [await freePort(), await freePort()];
    await startProxy(listenPort, agentPort);

    const response = send(listenPort);
    await new Promise((done) => setTimeout(done, 500));
    const seen = await startAgent(agentPort);

    expect(await response).toEqual(
      expect.objectContaining({ status: 201, body: 'served' }),
    );
    expect(seen).toHaveLength(1);
  });
});
