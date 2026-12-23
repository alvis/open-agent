import { isRecord } from '#kernel/guards';
import { ProviderFault } from '#kernel/provider-fault';

import type { ProviderErrorCode } from '#kernel/faults';
import type { ProviderFaultParams } from '#kernel/provider-fault';

/** what a Sprites API refusal records beside the neutral failure */
interface SpritesApiFaultParams extends ProviderFaultParams {
  /** HTTP status, absent for a failure reported inside a successful stream */
  status?: number;
  /** the API's machine-readable error code, such as `already_running` */
  apiCode?: string;
}

/** the message and code an API error body carries */
interface ErrorText {
  /** human-readable diagnostic */
  message: string;
  /** machine-readable error code, when the body names one */
  apiCode?: string;
}

const UNAUTHENTICATED_STATUS = 401;
const ACCESS_DENIED_STATUS = 403;
const NOT_FOUND_STATUS = 404;
const CONFLICT_STATUS = 409;
const RATE_LIMITED_STATUS = 429;
const SERVER_ERROR_STATUS = 500;
const DIAGNOSTIC_LENGTH = 300;

/**
 * a Sprites API failure that keeps the HTTP status and the API's own error
 * code, so a caller can tell `already_running` from any other refusal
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
 * describes a refusal the API answered with an error status
 * @param route method and path, for the diagnostic
 * @param status HTTP status
 * @param text response body
 * @returns the neutral failure, keeping the status and the API's code
 */
export function apiFailure(
  route: string,
  status: number,
  text: string,
): SpritesApiFault {
  const { message, apiCode } = errorText(firstDocument(text)) ?? {
    message: text,
  };

  return new SpritesApiFault({
    code: statusFailureCode(status),
    message: `Sprites API ${route} returned ${status}: ${oneLine(message)}`,
    status,
    apiCode,
  });
}

/**
 * describes an error event inside a stream the API answered with 200, which
 * it sends when an operation fails after its stream started
 * @param route method and path, for the diagnostic
 * @param event the `{"type":"error"}` event
 * @returns the neutral failure, keeping the API's code
 */
export function streamFailure(
  route: string,
  event: Record<string, unknown>,
): SpritesApiFault {
  const { message, apiCode } = errorText(event) ?? {
    message: JSON.stringify(event),
  };

  return new SpritesApiFault({
    code: 'failed',
    message: `Sprites API ${route} failed: ${oneLine(message)}`,
    apiCode,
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
 * decodes a body as one JSON document, or as the first line of a stream
 * @param text response body
 * @returns the decoded document, or undefined when it is not JSON
 */
function firstDocument(text: string): unknown {
  for (const candidate of [text, ...text.split('\n', 1)]) {
    try {
      return JSON.parse(candidate) as unknown;
    } catch {
      // the next candidate, or no document at all
    }
  }

  return undefined;
}

/**
 * reads the message and code of every error body shape the API documents: a
 * structured error, a message error, an error event, validation errors and a
 * billing problem
 * @param document decoded body or event
 * @returns the diagnostic and code, or undefined when the body names no error
 */
function errorText(document: unknown): ErrorText | undefined {
  if (!isRecord(document)) {
    return undefined;
  }
  const { error, message, detail, code, errors } = document;
  if (isRecord(error)) {
    return {
      message:
        typeof error.message === 'string'
          ? error.message
          : JSON.stringify(error),
      ...(typeof error.code === 'string' && { apiCode: error.code }),
    };
  }
  if (typeof error === 'string') {
    const explained = typeof message === 'string' ? message : error;

    return {
      message: explained,
      ...(typeof code === 'string'
        ? { apiCode: code }
        : explained !== error && { apiCode: error }),
    };
  }
  if (errors !== undefined) {
    return { message: validationText(errors) };
  }

  return typeof detail === 'string' ? { message: detail } : undefined;
}

/**
 * lists validation errors, by field when the API groups them so
 * @param errors validation errors as a list or a field map
 * @returns one line naming every error
 */
function validationText(errors: unknown): string {
  return isRecord(errors)
    ? Object.entries(errors)
        .map(([field, problems]) => `${field}: ${[problems].flat().join(', ')}`)
        .join('; ')
    : [errors].flat().join('; ');
}

/**
 * keeps a diagnostic short and on one line
 * @param text diagnostic
 * @returns bounded diagnostic
 */
function oneLine(text: string): string {
  return text.replace(/\s+/gu, ' ').trim().slice(0, DIAGNOSTIC_LENGTH);
}
