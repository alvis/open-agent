import { setTimeout as delay } from 'node:timers/promises';

import { isRecord } from '#kernel/guards';
import { operationSignal, runOperation } from '#kernel/operation';
import { ProviderFault } from '#kernel/provider-fault';

import { apiFailure, streamFailure } from './failures';

/** one Sprites API request */
export interface SpritesRequest {
  /** HTTP method */
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /** path relative to the API base, starting with a slash, query included */
  path: string;
  /** JSON body, or raw bytes sent as `application/octet-stream` */
  body?: unknown;
  /** transport timeout; the default applies when absent */
  timeoutMs?: number;
  /**
   * sends the request even once the current command is cancelled, bounded by
   * its timeout alone; for ending remote work the cancelled command started
   */
  detached?: boolean;
}

/** one attempt's outcome */
type Attempt =
  | { ok: true; body: unknown }
  | {
      ok: false;
      fault: ProviderFault;
      retryAfterMs: number | undefined;
      /** the API refused the request for its rate before acting on it */
      isRateLimited: boolean;
    };

/** one successful answer, as read off the wire */
interface Answer {
  /** method and path, for the diagnostic */
  route: string;
  /** HTTP status */
  status: number;
  /** whether the API labelled the body NDJSON */
  isStream: boolean;
  /** response body */
  text: string;
}

/** one reply read off the wire in full */
interface Exchange {
  /** the response, its body already consumed */
  response: Response;
  /** response body */
  text: string;
}

/** runs one wait or IO step under, or apart from, the current command */
type Guard = <T>(action: () => Promise<T>) => Promise<T>;

/** base of every Sprites REST route */
export const API_BASE = 'https://api.sprites.dev/v1';
/** the API version every request asks for */
const API_VERSION = '2026-12-01';
const API_TIMEOUT_MS = 30_000;
const NO_CONTENT_STATUS = 204;
/** a read is tried this often in all before a transient failure is reported */
const READ_ATTEMPTS = 4;
/**
 * a request the API refuses for its rate is tried this often in all; the
 * refusal comes before the API acts, so even a write is safe to repeat
 */
const RATE_LIMIT_ATTEMPTS = 6;
const RATE_LIMITED_STATUS = 429;
const RETRY_BASE_MS = 500;
/** no wait between attempts exceeds this, whatever the API asks for */
const RETRY_LIMIT_MS = 8000;
const MILLISECONDS_PER_SECOND = 1000;
const RETRY_SECONDS = /^\d+$/u;
/** how much of an unreadable body a diagnostic quotes */
const BODY_PREVIEW_CHARS = 300;
const STREAM_TYPE = /ndjson/iu;
/** a token a header can carry: visible ASCII only, no spaces or line breaks */
const TOKEN_FORMAT = /^[\u{21}-\u{7E}]+$/u;

/**
 * names the API path of one Sprite
 * @param name the Sprite to act on
 * @returns the path relative to the API base
 */
export function spritePath(name: string): string {
  return `/sprites/${encodeURIComponent(name)}`;
}

/**
 * names the headers every Sprites request carries, the WebSocket upgrade
 * included
 * @param token Sprites API token
 * @returns the bearer authorization and the API version
 */
export function spritesHeaders(token: string): Record<string, string> {
  return {
    'authorization': `Bearer ${checkedToken(token)}`,
    'sprites-api-version': API_VERSION,
  };
}

/**
 * accepts a token only when a request header can carry it, so a malformed
 * token never reaches an error message that would quote it
 * @param token Sprites API token
 * @returns the same token
 */
export function checkedToken(token: string): string {
  if (!TOKEN_FORMAT.test(token)) {
    throw new ProviderFault({
      code: 'authentication',
      message:
        'The Sprites API token is empty or holds characters a request header cannot carry, such as spaces or line breaks',
    });
  }

  return token;
}

/**
 * sends one request, retrying a read whose failure is transient with a
 * bounded exponential backoff that honours Retry-After; a write is sent once,
 * because repeating it could act twice, unless the API refused it for its
 * rate, which happens before the API acts. A streamed reply that reports an
 * error event fails even though the API answered 200
 * @param token Sprites API token
 * @param request method, path, body and timeout
 * @returns the decoded JSON body, the events of a stream, or undefined for an empty body
 */
export async function spritesRequest(
  token: string,
  request: SpritesRequest,
): Promise<unknown> {
  const guard: Guard = request.detached
    ? async (action) => action()
    : async (action) => runOperation(action);
  const attempts = request.method === 'GET' ? READ_ATTEMPTS : 1;
  for (let attempt = 1; ; attempt += 1) {
    const outcome = await attemptRequest(token, request, guard);
    if (outcome.ok) {
      return outcome.body;
    }
    const allowed = outcome.isRateLimited
      ? Math.max(attempts, RATE_LIMIT_ATTEMPTS)
      : attempts;
    if (attempt >= allowed || outcome.fault.code !== 'transient') {
      throw outcome.fault;
    }
    const backoff = RETRY_BASE_MS * 2 ** (attempt - 1);
    await guard(async () =>
      delay(Math.min(outcome.retryAfterMs ?? backoff, RETRY_LIMIT_MS)),
    );
  }
}

/**
 * sends one bounded request and maps a refusal onto a neutral failure
 * @param token Sprites API token
 * @param request method, path, body and timeout
 * @param guard binds the IO to the current command, unless detached
 * @returns the decoded body, or the failure with any requested wait
 */
async function attemptRequest(
  token: string,
  request: SpritesRequest,
  guard: Guard,
): Promise<Attempt> {
  const route = `${request.method} ${request.path.split('?', 1)[0]}`;
  let exchanged: Exchange;
  try {
    exchanged = await guard(async () => exchange(token, request, route));
  } catch (error) {
    // a cancelled operation surfaces as its own reason, never as a fault
    if (error instanceof ProviderFault) {
      return {
        ok: false,
        fault: error,
        retryAfterMs: undefined,
        isRateLimited: false,
      };
    }
    throw error;
  }
  const { response, text } = exchanged;
  if (!response.ok) {
    return {
      ok: false,
      fault: apiFailure(route, response.status, text),
      retryAfterMs: retryAfter(response.headers.get('retry-after')),
      isRateLimited: response.status === RATE_LIMITED_STATUS,
    };
  }

  return {
    ok: true,
    body: decode({
      route,
      status: response.status,
      isStream: STREAM_TYPE.test(response.headers.get('content-type') ?? ''),
      text,
    }),
  };
}

/**
 * sends one request and reads its reply in full; a connection that fails
 * before the reply or drops during it is a transient fault, and one that
 * drops during a write's reply leaves its outcome unknown
 * @param token Sprites API token
 * @param request method, path, body and timeout
 * @param route method and path, for the diagnostic
 * @returns the response with its body
 */
async function exchange(
  token: string,
  request: SpritesRequest,
  route: string,
): Promise<Exchange> {
  const { method, path, body, timeoutMs = API_TIMEOUT_MS } = request;
  const response = await fetch(new URL(`${API_BASE}${path}`), {
    method,
    headers: requestHeaders(token, body),
    body: body instanceof Uint8Array ? body : JSON.stringify(body),
    signal: request.detached
      ? AbortSignal.timeout(timeoutMs)
      : operationSignal(timeoutMs),
  }).catch((error: unknown) => {
    throw new ProviderFault({
      code: 'transient',
      message: `Sprites API ${route} could not be reached: ${(error as Error).message}`,
      cause: error,
    });
  });
  const text = await response.text().catch((error: unknown) => {
    const outcome =
      method === 'GET' ? '' : '; the request may have taken effect';
    throw new ProviderFault({
      code: 'transient',
      message: `Sprites API ${route} dropped its reply: ${(error as Error).message}${outcome}`,
      cause: error,
    });
  });

  return { response, text };
}

/**
 * names the headers of one request: the bearer token, the API version and,
 * with a body, its content type
 * @param token Sprites API token
 * @param body JSON value, raw bytes, or undefined for none
 * @returns authorization, API version and content-type headers
 */
function requestHeaders(token: string, body: unknown): Record<string, string> {
  return {
    ...spritesHeaders(token),
    ...(body !== undefined && {
      'content-type':
        body instanceof Uint8Array
          ? 'application/octet-stream'
          : 'application/json',
    }),
  };
}

/**
 * decodes a successful body and fails on any error event it carries
 * @param reply the route, status, stream marker and body of one answer
 * @returns the decoded JSON, the stream's events, or undefined for an empty body
 */
function decode(reply: Answer): unknown {
  const { route, status, isStream, text } = reply;
  if (status === NO_CONTENT_STATUS || text.trim() === '') {
    return undefined;
  }
  const decoded = isStream ? undefined : parseJson(text);
  const value = decoded ?? parseStream(route, text);
  for (const event of [value].flat()) {
    if (isRecord(event) && event.type === 'error') {
      throw streamFailure(route, event);
    }
  }

  return value;
}

/**
 * decodes one JSON document
 * @param text response body
 * @returns the document, or undefined when the body is not one document
 */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // possibly a stream the API did not label
    return undefined;
  }
}

/**
 * decodes newline-delimited JSON events
 * @param route method and path, for the diagnostic
 * @param text response body
 * @returns the events in stream order
 */
function parseStream(route: string, text: string): unknown[] {
  try {
    return text
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as unknown);
  } catch (error) {
    throw new ProviderFault({
      code: 'failed',
      message: `Sprites API ${route} returned a body that is not JSON: ${text.slice(0, BODY_PREVIEW_CHARS)}`,
      cause: error,
    });
  }
}

/**
 * reads how long the API asks a client to wait
 * @param header Retry-After value, in seconds or as an HTTP date
 * @returns the wait in milliseconds, or undefined when absent or unreadable
 */
function retryAfter(header: string | null): number | undefined {
  if (header === null) {
    return undefined;
  }
  if (RETRY_SECONDS.test(header.trim())) {
    return Number(header.trim()) * MILLISECONDS_PER_SECOND;
  }
  const at = Date.parse(header);

  return Number.isNaN(at) ? undefined : Math.max(at - Date.now(), 0);
}
