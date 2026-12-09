#!/bin/sh
# open-agent's Sprites 2 URL proxy, run by the Sprite as the process of its
# `http` service: `url-proxy.sh <listen port> <agent port>` serves the
# Sprite's URL on the loopback listen port and forwards every request and
# WebSocket to the agent port. Every request reaches the URL over HTTPS, yet
# Sprites 2 tells the agent it arrived over HTTP in X-Forwarded-Proto, so an
# agent that signs or checks its own URL, as T3 Code's proof of possession
# does, sees a URL its client never used; the proxy forwards each request
# with X-Forwarded-Proto set to https and every other header as received. A
# request that arrives while the agent is not yet listening waits for it, up
# to a minute, as the Sprite waits for a starting service

set -u
LC_ALL=C
export LC_ALL

if [ "$#" -ne 2 ]; then
  echo 'usage: url-proxy.sh <listen port> <agent port>' >&2
  exit 2
fi

exec "$OA_TOOL_LINKS/node" --input-type=module - "$1" "$2" <<'JS'
import { createServer, request } from 'node:http';
import { connect } from 'node:net';

const HOST = '127.0.0.1';
const [listenPort, agentPort] = process.argv.slice(2).map(Number);
// longest a request waits for the agent to listen, as the Sprite waits for a starting service
const WAIT_MS = 60_000;
// pause between two attempts to reach an agent that is not listening
const RETRY_MS = 250;

let agentListening = false;

/** resolves once the agent accepts a connection, or rejects after the wait */
async function agentReady() {
  const deadline = Date.now() + WAIT_MS;
  while (!agentListening) {
    agentListening = await new Promise((resolve) => {
      const probe = connect(agentPort, HOST);
      probe.once('connect', () => {
        probe.destroy();
        resolve(true);
      });
      probe.once('error', () => resolve(false));
    });
    if (!agentListening) {
      if (Date.now() >= deadline) {
        throw new Error(`nothing listens on port ${agentPort}`);
      }
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
    }
  }
}

/** the received headers, in order, with X-Forwarded-Proto set to https */
function forwardedHeaders(rawHeaders) {
  const headers = [];
  for (let index = 0; index < rawHeaders.length; index += 2) {
    if (rawHeaders[index].toLowerCase() !== 'x-forwarded-proto') {
      headers.push(rawHeaders[index], rawHeaders[index + 1]);
    }
  }
  headers.push('X-Forwarded-Proto', 'https');

  return headers;
}

/** marks the agent unreachable after a refused connection, so the next request waits */
function noteFailure(error) {
  if (error.code === 'ECONNREFUSED') {
    agentListening = false;
  }
}

const server = createServer(async (incoming, outgoing) => {
  try {
    await agentReady();
  } catch {
    outgoing.writeHead(502).end();
    incoming.resume();

    return;
  }
  const upstream = request({
    host: HOST,
    port: agentPort,
    method: incoming.method,
    path: incoming.url,
    headers: forwardedHeaders(incoming.rawHeaders),
  });
  upstream.on('response', (response) => {
    outgoing.writeHead(
      response.statusCode,
      response.statusMessage,
      response.rawHeaders,
    );
    response.pipe(outgoing);
  });
  upstream.on('error', (error) => {
    noteFailure(error);
    if (outgoing.headersSent) {
      outgoing.destroy();
    } else {
      outgoing.writeHead(502).end();
    }
  });
  outgoing.on('close', () => upstream.destroy());
  incoming.pipe(upstream);
});

server.on('upgrade', async (incoming, socket, head) => {
  socket.on('error', () => socket.destroy());
  try {
    await agentReady();
  } catch {
    socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');

    return;
  }
  const upstream = connect(agentPort, HOST, () => {
    const headers = forwardedHeaders(incoming.rawHeaders);
    const lines = [`${incoming.method} ${incoming.url} HTTP/1.1`];
    for (let index = 0; index < headers.length; index += 2) {
      lines.push(`${headers[index]}: ${headers[index + 1]}`);
    }
    upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
    upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on('error', (error) => {
    noteFailure(error);
    socket.destroy();
  });
  socket.on('close', () => upstream.destroy());
  upstream.on('close', () => socket.destroy());
});

// a stream such as server-sent events may stay open for as long as it is used
server.requestTimeout = 0;
server.listen(listenPort, HOST);
JS
