import { describe, expect, it } from 'vitest';

import {
  apiFailure,
  isSpriteAbsent,
  SpritesApiFault,
  statusFailureCode,
  streamFailure,
} from '#adapters/drivers/providers/sprite2/failures';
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

describe('fn:apiFailure', () => {
  it('should keep the status, the structured error code and its message', () => {
    const fault = apiFailure(
      'GET /sprites/gone',
      404,
      JSON.stringify({
        error: {
          code: 'not_found',
          message: 'Sprite not found',
          details: {},
          request_id: null,
        },
      }),
    );

    expect(fault).toEqual(
      new SpritesApiFault({
        code: 'not-found',
        message: 'Sprites API GET /sprites/gone returned 404: Sprite not found',
        status: 404,
        apiCode: 'not_found',
      }),
    );
    expect(fault).toMatchObject({ status: 404, apiCode: 'not_found' });
  });

  it('should read a message error, preferring its longer explanation', () => {
    expect(
      apiFailure(
        'POST /sprites',
        429,
        JSON.stringify({
          error: 'sprite_creation_rate_limited',
          message: 'Slow down',
        }),
      ),
    ).toMatchObject({
      code: 'transient',
      message: 'Sprites API POST /sprites returned 429: Slow down',
      apiCode: 'sprite_creation_rate_limited',
    });
  });

  it('should read a refusal streamed as one error event', () => {
    expect(
      apiFailure(
        'POST /sprites/other/exec',
        403,
        `${JSON.stringify({
          type: 'error',
          error: { code: 'sprite_action_not_allowed', message: 'Not allowed' },
        })}\n`,
      ),
    ).toMatchObject({
      code: 'authentication',
      message: 'Sprites API POST /sprites/other/exec returned 403: Not allowed',
      apiCode: 'sprite_action_not_allowed',
    });
  });

  it('should list validation errors by field', () => {
    expect(
      apiFailure(
        'POST /sprites',
        400,
        JSON.stringify({ errors: { name: ['is invalid', 'is too long'] } }),
      ).message,
    ).toBe(
      'Sprites API POST /sprites returned 400: name: is invalid, is too long',
    );
  });

  it('should list plain validation errors', () => {
    expect(
      apiFailure(
        'POST /sprites',
        400,
        JSON.stringify({ errors: ['name is required'] }),
      ).message,
    ).toBe('Sprites API POST /sprites returned 400: name is required');
  });

  it('should read a billing problem by its detail', () => {
    expect(
      apiFailure(
        'POST /sprites',
        402,
        JSON.stringify({ title: 'Limit', detail: 'Sprite limit reached' }),
      ),
    ).toMatchObject({
      code: 'failed',
      message: 'Sprites API POST /sprites returned 402: Sprite limit reached',
      apiCode: undefined,
    });
  });

  it('should report an unreadable body on one short line', () => {
    const fault = apiFailure(
      'GET /sprites',
      502,
      `<html>\n  bad   gateway\n</html>${'x'.repeat(400)}`,
    );

    expect(fault.message).toBe(
      `Sprites API GET /sprites returned 502: <html> bad gateway </html>${'x'.repeat(274)}`,
    );
  });

  it('should report a JSON body that names no error as it is', () => {
    expect(apiFailure('GET /sprites', 500, '{"ok":false}').message).toBe(
      'Sprites API GET /sprites returned 500: {"ok":false}',
    );
  });
});

describe('fn:streamFailure', () => {
  it('should turn an error event inside a successful stream into a failure', () => {
    expect(
      streamFailure('PUT /sprites/box', {
        type: 'error',
        error: {
          code: 'disk_size_cannot_shrink',
          message: "A sprite's max_disk_gb can grow but not shrink.",
        },
      }),
    ).toEqual(
      new SpritesApiFault({
        code: 'failed',
        message:
          "Sprites API PUT /sprites/box failed: A sprite's max_disk_gb can grow but not shrink.",
        apiCode: 'disk_size_cannot_shrink',
      }),
    );
  });

  it('should read an error event that puts its code and message at the top level', () => {
    expect(
      streamFailure('POST /sprites/box/checkpoint', {
        type: 'error',
        code: 'ephemeral_disk',
        error: 'The Sprite has an ephemeral disk',
      }),
    ).toMatchObject({
      message:
        'Sprites API POST /sprites/box/checkpoint failed: The Sprite has an ephemeral disk',
      apiCode: 'ephemeral_disk',
      status: undefined,
    });
  });

  it('should show an error event that carries no message as it arrived', () => {
    expect(
      streamFailure('POST /sprites/box/exec', { type: 'error' }).message,
    ).toBe('Sprites API POST /sprites/box/exec failed: {"type":"error"}');
  });

  it('should show a structured error that carries no message as it arrived', () => {
    expect(
      streamFailure('POST /sprites/box/exec', {
        type: 'error',
        error: { code: 'exec_timeout' },
      }),
    ).toMatchObject({
      message:
        'Sprites API POST /sprites/box/exec failed: {"code":"exec_timeout"}',
      apiCode: 'exec_timeout',
    });
  });
});

describe('fn:isSpriteAbsent', () => {
  it('should recognize the API reporting a missing Sprite', () => {
    expect(isSpriteAbsent(apiFailure('GET /sprites/gone', 404, ''))).toBe(true);
  });

  it.each([
    ['another status', apiFailure('GET /sprites/box', 403, '')],
    [
      'a neutral not-found failure from elsewhere',
      new ProviderFault({ code: 'not-found', message: 'missing' }),
    ],
    ['an unrelated rejection', new Error('offline')],
  ])('should not treat %s as an absent Sprite', (_case, error) => {
    expect(isSpriteAbsent(error)).toBe(false);
  });
});
