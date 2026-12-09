import { text } from 'node:stream/consumers';

import { runOperation } from '#kernel/operation';
import { ProviderFault } from '#kernel/provider-fault';

import { DEFAULT_EXEC_TIMEOUT_MS } from './command';
import { SpriteExecSession } from './exec';
import {
  API_BASE,
  spritePath,
  spritesHeaders,
  spritesRequest,
} from './transport';

import type { ExecOutcome } from './command';
import type { SessionKill, SessionRequest, SessionRun } from './exec';

/**
 * opens a streaming session over the WebSocket upgrade of `GET /exec`,
 * sending the bearer token and the API version header on the upgrade
 * @param token Sprites API token
 * @param sprite Sprite name
 * @param request program, arguments, environment, directory and account
 * @returns the running session
 */
export function openSession(
  token: string,
  sprite: string,
  request: SessionRequest,
): SpriteExecSession {
  const url = new URL(`${API_BASE}${spritePath(sprite)}/exec`);
  url.protocol = 'wss:';
  for (const argument of request.argv) {
    url.searchParams.append('cmd', argument);
  }
  url.searchParams.set('tty', 'false');
  for (const [name, value] of Object.entries(request.env ?? {})) {
    url.searchParams.append('env', `${name}=${value}`);
  }
  if (request.dir !== undefined) {
    url.searchParams.set('dir', request.dir);
  }
  if (request.user !== undefined) {
    url.searchParams.set('user', request.user);
  }

  return new SpriteExecSession({
    socket: new WebSocket(url, { headers: spritesHeaders(token) }),
    sprite,
    terminate: async (sessionId, signal) =>
      killSession(token, { sprite, sessionId, signal }),
    probe: async () => {
      await spritesRequest(token, {
        method: 'GET',
        path: spritePath(sprite),
        detached: true,
      });
    },
  });
}

/**
 * runs one command through a session, writing its input and capturing its
 * output; cancellation, the timeout or a dropped connection kills it
 * @param token Sprites API token
 * @param sprite Sprite name
 * @param request command, input and timeout
 * @returns captured outcome, a non-zero exit included
 */
export async function runSession(
  token: string,
  sprite: string,
  request: SessionRun,
): Promise<ExecOutcome> {
  const session = openSession(token, sprite, request);
  session.stdin.end(request.stdin);
  const finished = Promise.all([
    text(session.stdout),
    text(session.stderr),
    exitOf(session),
  ]);
  // an abandoned run is killed below and reports nothing further
  finished.catch(() => undefined);
  const timeoutMs = request.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
  try {
    const [stdout, stderr, exitCode] = await runOperation(async () =>
      withDeadline(
        finished,
        timeoutMs,
        `The command on Sprite ${sprite} did not finish within ${timeoutMs} ms`,
      ),
    );

    return { exitCode, stdout, stderr, truncated: false };
  } finally {
    // a no-op once the command exited; after a dropped connection it still
    // ends the command, which may be running remotely
    session.kill('KILL');
  }
}

/**
 * signals an exec session, including one still running from `POST /exec`;
 * sent even once the current command is cancelled, because it ends remote
 * work that command started
 * @param token Sprites API token
 * @param session Sprite, session identity and signal
 */
export async function killSession(
  token: string,
  session: SessionKill,
): Promise<void> {
  await spritesRequest(token, {
    method: 'POST',
    path: `${spritePath(session.sprite)}/exec/${encodeURIComponent(session.sessionId)}/kill`,
    body: { signal: session.signal },
    detached: true,
  });
}

/**
 * waits for a session's exit status
 * @param session running session
 * @returns the exit status, or the session's failure
 */
async function exitOf(session: SpriteExecSession): Promise<number> {
  return new Promise((resolve, reject) => {
    session.once('exit', resolve);
    session.once('error', reject);
  });
}

/**
 * bounds a wait, failing when it outlasts its deadline
 * @param pending work to wait for
 * @param timeoutMs longest wait
 * @param message diagnostic for an expired wait
 * @returns the work's result
 */
async function withDeadline<T>(
  pending: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  const deadline = AbortSignal.timeout(timeoutMs);
  const expired = Promise.withResolvers<never>();
  const onExpiry = (): void =>
    expired.reject(new ProviderFault({ code: 'failed', message }));
  deadline.addEventListener('abort', onExpiry, { once: true });
  try {
    return await Promise.race([pending, expired.promise]);
  } finally {
    deadline.removeEventListener('abort', onExpiry);
  }
}
