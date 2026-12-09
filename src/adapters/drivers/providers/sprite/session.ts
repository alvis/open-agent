import { randomUUID } from 'node:crypto';
import { text } from 'node:stream/consumers';

import { recoverOperation, runOperation } from '#kernel/operation';

import { readSprites, withDeadline, writeSprites } from './calls';
import { SpriteExecSession } from './exec';

import type { Sprite } from '@fly/sprites';

import type { GuestExecResult } from '#application/ports/guest-channel';

/** one command started as a streaming session without a terminal */
export interface SessionRequest {
  /** program and arguments; each argument travels in the connection's URL, which holds about 8000 characters of one */
  argv: readonly string[];
  /** environment variables; they travel in the connection's URL, so never pass a secret here and send it on stdin instead */
  env?: Readonly<Record<string, string>>;
}

/** one command run to completion with optional input */
export interface SessionRun extends SessionRequest {
  /** bytes written to standard input before it closes */
  stdin?: string | Uint8Array;
  /** how long the command may run before it is killed */
  timeoutMs?: number;
}

/** how long a command may run when its request sets no limit */
export const DEFAULT_EXEC_TIMEOUT_MS = 120_000;
/** runs a command with one more environment variable */
const ENV_PROGRAM = '/usr/bin/env';
/** the variable that marks a command, so a listing of sessions identifies it */
const SESSION_MARK = 'OPEN_AGENT_EXEC';

/**
 * starts a streaming command under a mark of its own: the SDK does not name
 * the session a command runs in, so the mark is what finds the session again
 * when its connection is lost and the command must still be ended
 * @param sprite SDK handle of the Sprite
 * @param request program, arguments and environment
 * @returns the running session
 */
export function openSession(
  sprite: Sprite,
  request: SessionRequest,
): SpriteExecSession {
  const mark = `${SESSION_MARK}=${randomUUID()}`;

  return new SpriteExecSession({
    command: sprite.spawn(ENV_PROGRAM, [mark, ...request.argv], {
      ...(request.env && { env: request.env }),
    }),
    sprite: sprite.name,
    // both outlive a cancelled command, whose remote work they end or explain
    terminate: async () =>
      recoverOperation(async () => endMarked(sprite, mark)),
    probe: async () =>
      recoverOperation(async () =>
        readSprites(`read Sprite ${sprite.name}`, async () =>
          sprite.client.getSprite(sprite.name),
        ),
      ),
  });
}

/**
 * runs one command to its end, writing its input and capturing its output;
 * cancellation, the timeout or a lost connection kills it
 * @param sprite SDK handle of the Sprite
 * @param request command, input and timeout
 * @returns captured outcome, a non-zero exit included
 */
export async function runSession(
  sprite: Sprite,
  request: SessionRun,
): Promise<GuestExecResult> {
  const { timeoutMs = DEFAULT_EXEC_TIMEOUT_MS } = request;
  let session: SpriteExecSession | undefined;
  try {
    // nothing is sent once the current command is cancelled
    return await runOperation(async () => {
      session = openSession(sprite, request);

      return withDeadline(
        outcomeOf(session, request.stdin),
        timeoutMs,
        `The command on Sprite ${sprite.name} did not finish within ${timeoutMs} ms`,
      );
    });
  } finally {
    // a no-op once the command exited; after a lost connection it still ends
    // the command, which may be running remotely
    session?.kill('KILL');
  }
}

/**
 * writes a session's input and collects its output and exit status
 * @param session running session
 * @param input bytes for its standard input, which then closes
 * @returns captured outcome, or the session's failure
 */
async function outcomeOf(
  session: SpriteExecSession,
  input: string | Uint8Array | undefined,
): Promise<GuestExecResult> {
  const exit = new Promise<number>((resolve, reject) => {
    session.once('exit', resolve);
    // stays attached, as a killed session may still report a failure nobody awaits
    session.on('error', reject);
  });
  session.stdin.end(input);
  const [stdout, stderr, exitCode] = await Promise.all([
    text(session.stdout),
    text(session.stderr),
    exit,
  ]);

  return { exitCode, stdout, stderr };
}

/**
 * kills the command a mark identifies, wherever its connection went
 * @param sprite SDK handle of the Sprite
 * @param mark the variable assignment its command line starts with
 */
async function endMarked(sprite: Sprite, mark: string): Promise<void> {
  const sessions = await readSprites(
    `list the exec sessions of Sprite ${sprite.name}`,
    async () => sprite.listSessions(),
  );
  for (const { id, command, isActive } of sessions) {
    if (isActive && command.includes(mark)) {
      await writeSprites(
        `end an exec session of Sprite ${sprite.name}`,
        async () => {
          const events = await sprite.killSession(id, 'KILL');
          await events.processAll(() => undefined);
        },
      );
    }
  }
}
