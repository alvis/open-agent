import { isRecord } from '#kernel/guards';
import { ProviderFault } from '#kernel/provider-fault';

import { spritePath, spritesRequest } from './transport';
import { streamEvents } from './wire';

/** one command run to completion over `POST /exec` */
export interface ExecRequest {
  /** program and arguments */
  argv: readonly string[];
  /** how long the command may run; the API kills it after this */
  timeoutMs?: number;
}

/** captured outcome of one command */
export interface ExecOutcome {
  /** process exit status */
  exitCode: number;
  /** captured standard output */
  stdout: string;
  /** captured standard error */
  stderr: string;
  /** whether the API dropped output beyond its limit */
  truncated: boolean;
}

/** how long a command may run when its request sets no limit */
export const DEFAULT_EXEC_TIMEOUT_MS = 120_000;
/** headroom past the command's own timeout for the API to report it */
const EXEC_GRACE_MS = 15_000;

/**
 * runs one command through `POST /exec` and captures its output and exit
 * status from the NDJSON stream; an error event, such as `exec_timeout`,
 * fails it. Stdin, environment and directory are not documented for this
 * route, so a command needing them runs through an exec session
 * @param token Sprites API token
 * @param sprite Sprite name
 * @param request program, arguments and timeout
 * @returns captured outcome, a non-zero exit included
 */
export async function runCommand(
  token: string,
  sprite: string,
  request: ExecRequest,
): Promise<ExecOutcome> {
  const timeoutMs = request.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
  const events = streamEvents(
    await spritesRequest(token, {
      method: 'POST',
      path: `${spritePath(sprite)}/exec`,
      body: { argv: request.argv, timeout_ms: timeoutMs },
      timeoutMs: timeoutMs + EXEC_GRACE_MS,
    }),
  );

  return execOutcome(events);
}

/**
 * reads the outcome of a `POST /exec` stream: the final `exec` event's exit
 * status and collected output, or the streamed output when it collected none
 * @param events stream events
 * @returns captured outcome
 */
function execOutcome(events: readonly unknown[]): ExecOutcome {
  const result = events.findLast(
    (event) => isRecord(event) && event.type === 'exec',
  );
  if (!isRecord(result) || typeof result.exit_status !== 'number') {
    throw new ProviderFault({
      code: 'failed',
      message: 'The Sprites API ended a command without its exit status',
    });
  }

  return {
    exitCode: result.exit_status,
    stdout:
      typeof result.stdout === 'string'
        ? result.stdout
        : streamed(events, 'stdout'),
    stderr:
      typeof result.stderr === 'string'
        ? result.stderr
        : streamed(events, 'stderr'),
    truncated: result.truncated === true,
  };
}

/**
 * joins the output a stream sent as it arrived
 * @param events stream events
 * @param stream which output to join
 * @returns the joined text
 */
function streamed(
  events: readonly unknown[],
  stream: 'stdout' | 'stderr',
): string {
  return events
    .filter(isRecord)
    .filter((event) => event.type === stream)
    .map(({ data }) => data)
    .filter((data) => typeof data === 'string')
    .join('');
}
