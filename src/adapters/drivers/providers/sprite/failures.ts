import { APIError, parseAPIError } from '@fly/sprites';

import { ProviderFault } from '#kernel/provider-fault';

import type { ProviderErrorCode } from '#kernel/faults';
import type { ProviderFaultParams } from '#kernel/provider-fault';

/** what a Sprites API refusal records beside the neutral failure */
interface SpritesApiFaultParams extends ProviderFaultParams {
  /** HTTP status, absent for a failure reported inside a successful stream */
  status?: number;
  /** the API's machine-readable error code, such as `not_found` */
  apiCode?: string;
}

const UNAUTHENTICATED_STATUS = 401;
const ACCESS_DENIED_STATUS = 403;
const NOT_FOUND_STATUS = 404;
const CONFLICT_STATUS = 409;
const RATE_LIMITED_STATUS = 429;
const SERVER_ERROR_STATUS = 500;
const DIAGNOSTIC_LENGTH = 300;
/** how the SDK words a refusal it raises as a plain error: the status, then the body */
const STATUS_ERROR = /\(status (?<status>\d+)\): (?<body>.*)$/su;
/** how the SDK words a service refusal, whose status it names only in words */
const SERVICE_ERROR = /^Service (?<reason>[a-z ]+): (?<body>.*)$/su;
/** what the SDK and the runtime call a request that got no complete reply */
const NETWORK_ERROR = /^(?:Network error|fetch failed|terminated)/u;

/**
 * a Sprites API failure that keeps the HTTP status and the API's own error
 * code, so a caller can tell an absent Sprite from any other refusal
 */
export class SpritesApiFault extends ProviderFault {
  /** HTTP status, or undefined for a failure inside a successful stream */
  public readonly status: number | undefined;
  /** machine-readable error code, when the API names one */
  public readonly apiCode: string | undefined;

  /**
   * records the status and code beside the neutral class and the diagnostic
   * @param params failure class, diagnostic, HTTP status and API error code
   */
  constructor(params: SpritesApiFaultParams) {
    super(params);
    this.name = 'SpritesApiFault';
    this.status = params.status;
    this.apiCode = params.apiCode;
  }
}

/**
 * tells whether a rejection is the API reporting that a Sprite is absent
 * @param error caught rejection
 * @returns true for an HTTP 404 from the Sprites API
 */
export function isSpriteAbsent(error: unknown): boolean {
  return error instanceof SpritesApiFault && error.status === NOT_FOUND_STATUS;
}

/**
 * describes any rejection of a Sprites SDK call: a refusal keeps its status
 * and code, a request without a complete reply is transient, and a failure
 * this provider raised itself passes unchanged
 * @param action what the call was doing, such as `read Sprite box`
 * @param error the SDK's rejection
 * @returns the neutral failure
 */
export function sdkFailure(action: string, error: unknown): ProviderFault {
  if (error instanceof ProviderFault) {
    return error;
  }
  const refusal = error instanceof APIError ? error : refusalOf(error);
  if (refusal?.statusCode !== undefined) {
    return new SpritesApiFault({
      code: statusFailureCode(refusal.statusCode),
      message: `The Sprites API could not ${action}: ${oneLine(refusal.message)} (HTTP ${refusal.statusCode})`,
      status: refusal.statusCode,
      apiCode: refusal.errorCode,
      cause: refusal,
    });
  }
  const { name, message } = error as Error;

  return new ProviderFault({
    code:
      name === 'TimeoutError' || NETWORK_ERROR.test(message)
        ? 'transient'
        : 'failed',
    message: `The Sprites API could not ${action}: ${oneLine(message)}`,
    cause: error,
  });
}

/**
 * classifies an HTTP status independently of diagnostic text
 * @param status observed HTTP status
 * @returns neutral failure class
 */
export function statusFailureCode(status: number): ProviderErrorCode {
  switch (status) {
    case UNAUTHENTICATED_STATUS:
    case ACCESS_DENIED_STATUS:
      return 'authentication';
    case NOT_FOUND_STATUS:
      return 'not-found';
    case CONFLICT_STATUS:
      return 'conflict';
    default:
      return status === RATE_LIMITED_STATUS || status >= SERVER_ERROR_STATUS
        ? 'transient'
        : 'failed';
  }
}

/**
 * tells how long a rate-limited call should wait before it is sent again
 * @param fault the failure of the call
 * @returns the wait in seconds, zero when the API named none, or undefined when the call was not rate limited
 */
export function rateLimitSeconds(fault: ProviderFault): number | undefined {
  return fault.cause instanceof APIError && fault.cause.isRateLimitError()
    ? (fault.cause.getRetryAfterSeconds() ?? 0)
    : undefined;
}

/**
 * keeps a diagnostic short and on one line
 * @param text diagnostic
 * @returns bounded diagnostic
 */
export function oneLine(text: string): string {
  return text.replace(/\s+/gu, ' ').trim().slice(0, DIAGNOSTIC_LENGTH);
}

/**
 * reads the refusal inside a plain error, which the SDK raises for exec,
 * service and policy calls instead of its structured one
 * @param error the SDK's rejection
 * @returns the refusal in its structured form, or undefined when it is none
 */
function refusalOf(error: unknown): APIError | undefined {
  const { message } = error as Error;
  const plain = STATUS_ERROR.exec(message)?.groups;
  if (plain) {
    return parseAPIError(Number(plain.status), plain.body);
  }
  const service = SERVICE_ERROR.exec(message)?.groups;

  return service
    ? parseAPIError(
        service.reason === 'not found' ? NOT_FOUND_STATUS : CONFLICT_STATUS,
        service.body,
      )
    : undefined;
}
