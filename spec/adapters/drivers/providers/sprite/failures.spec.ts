import { parseAPIError } from '@fly/sprites';
import { describe, expect, it } from 'vitest';

import {
  isSpriteAbsent,
  rateLimitSeconds,
  sdkFailure,
  SpritesApiFault,
  statusFailureCode,
} from '#adapters/drivers/providers/sprite/failures';
import { ProviderFault } from '#kernel/provider-fault';

describe('fn:statusFailureCode', () => {
  it.each([
    [401, 'authentication'],
    [403, 'authentication'],
    [404, 'not-found'],
    [409, 'conflict'],
    [429, 'transient'],
    [500, 'transient'],
    [503, 'transient'],
    [400, 'failed'],
    [413, 'failed'],
  ] as const)('should classify HTTP %i as %s', (status, code) => {
    expect(statusFailureCode(status)).toBe(code);
  });
});

describe('fn:sdkFailure', () => {
  it('should keep the status, the error code and the message of a structured refusal', () => {
    const refusal = parseAPIError(
      404,
      JSON.stringify({
        error: { code: 'not_found', message: 'Sprite not found' },
      }),
    )!;

    const fault = sdkFailure('read Sprite gone', refusal);

    expect(fault).toBeInstanceOf(SpritesApiFault);
    expect(fault).toMatchObject({
      code: 'not-found',
      message:
        'The Sprites API could not read Sprite gone: Sprite not found (HTTP 404)',
      status: 404,
      apiCode: 'not_found',
      cause: refusal,
    });
  });

  it.each([
    {
      label: 'names its status',
      message:
        'Failed to list services (status 403): {"error":"denied","message":"Not allowed"}',
      expected: {
        code: 'authentication',
        status: 403,
        apiCode: 'denied',
        message: 'The Sprites API could not do it: Not allowed (HTTP 403)',
      },
    },
    {
      label: 'says a service is missing',
      message: 'Service not found: no such service',
      expected: {
        code: 'not-found',
        status: 404,
        message: 'The Sprites API could not do it: no such service (HTTP 404)',
      },
    },
    {
      label: 'says a service conflicts',
      message: 'Service conflict: in use',
      expected: {
        code: 'conflict',
        status: 409,
        message: 'The Sprites API could not do it: in use (HTTP 409)',
      },
    },
    {
      label: 'says a service is not running',
      message: 'Service not running: stopped',
      expected: { code: 'conflict', status: 409 },
    },
  ])(
    'should read the refusal in a plain SDK error that $label',
    ({ message, expected }) => {
      expect(sdkFailure('do it', new Error(message))).toMatchObject(expected);
    },
  );

  it.each([
    ['a dropped connection', new Error('Network error: fetch failed')],
    ['an unwrapped dropped connection', new TypeError('fetch failed')],
    ['a reply that broke off', new TypeError('terminated')],
    ['an SDK timeout', new DOMException('timed out', 'TimeoutError')],
  ])('should treat %s as transient, without a status', (_case, error) => {
    const fault = sdkFailure('read Sprite box', error);

    expect(fault).toMatchObject({ code: 'transient', cause: error });
    expect(fault).not.toHaveProperty('status');
  });

  it.each([
    ['an unreadable reply', new SyntaxError('Unexpected token <')],
    [
      'an unexpected success status',
      new Error('Failed to delete service (status 200): '),
    ],
  ])('should treat %s as a failure', (_case, error) => {
    expect(sdkFailure('read Sprite box', error)).toMatchObject({
      code: 'failed',
      cause: error,
    });
  });

  it('should keep a long diagnostic short and on one line', () => {
    const refusal = parseAPIError(
      502,
      `<html>\n  bad   gateway\n</html>${'x'.repeat(400)}`,
    );

    expect(sdkFailure('list the Sprites', refusal).message).toBe(
      `The Sprites API could not list the Sprites: <html> bad gateway </html>${'x'.repeat(274)} (HTTP 502)`,
    );
  });

  it('should pass a provider failure on unchanged', () => {
    const fault = new ProviderFault({ code: 'failed', message: 'own' });

    expect(sdkFailure('read Sprite box', fault)).toBe(fault);
  });
});

describe('fn:rateLimitSeconds', () => {
  it.each([
    {
      label: 'the wait the API names',
      body: '{"retry_after_seconds":7}',
      expected: 7,
    },
    { label: 'zero when the API names none', body: 'slow down', expected: 0 },
  ])('should tell $label', ({ body, expected }) => {
    const fault = sdkFailure('do it', parseAPIError(429, body));

    expect(rateLimitSeconds(fault)).toBe(expected);
  });

  it('should tell nothing for any other failure', () => {
    expect(
      [
        sdkFailure('do it', parseAPIError(500, 'broken')),
        sdkFailure('do it', new Error('fetch failed')),
      ].map(rateLimitSeconds),
    ).toEqual([undefined, undefined]);
  });
});

describe('fn:isSpriteAbsent', () => {
  it('should recognize the API reporting a missing Sprite', () => {
    expect(isSpriteAbsent(sdkFailure('read it', parseAPIError(404, '')))).toBe(
      true,
    );
  });

  it.each([
    ['another status', sdkFailure('read it', parseAPIError(403, ''))],
    [
      'a neutral not-found failure from elsewhere',
      new ProviderFault({ code: 'not-found', message: 'missing' }),
    ],
    ['an unrelated rejection', new Error('offline')],
  ])('should not treat %s as an absent Sprite', (_case, error) => {
    expect(isSpriteAbsent(error)).toBe(false);
  });
});
