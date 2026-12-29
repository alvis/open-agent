import { parseAPIError } from '@fly/sprites';
import { describe, expect, it } from 'vitest';

import { sdkFailure } from '#adapters/drivers/providers/sprite/failures';
import { commandError } from '#application/failures';
import { resultExitCode } from '#cli/exit';
import { CommandFault } from '#kernel/faults';

describe('D10 failure boundaries', () => {
  it.each([401, 403])(
    'should map a Sprites API HTTP %i credential rejection to AUTH and status one',
    (status) => {
      const failure = sdkFailure(
        'list the Sprites',
        parseAPIError(
          status,
          JSON.stringify({
            message: 'Supplied provider credential was rejected',
          }),
        ),
      );
      const error = commandError(failure);

      expect(error).toMatchObject({
        code: 'AUTH',
        message: `The Sprites API could not list the Sprites: Supplied provider credential was rejected (HTTP ${status})`,
      });
      expect(resultExitCode({ command: 'show', ok: false, error })).toBe(1);
    },
  );

  it('should retain nested aggregate causes in public failure details', () => {
    const error = commandError(
      new Error('Request failed', {
        cause: new AggregateError(
          [new Error('First failure'), 'Second failure'],
          'Batch failed',
        ),
      }),
    );

    expect(error).toMatchObject({
      code: 'UNEXPECTED',
      details: [
        'Cause: Batch failed',
        'Cause: First failure',
        'Cause: Second failure',
      ],
    });
  });

  it('should follow a nested fault cause only when the fault keeps its cause public', () => {
    const error = commandError(
      new Error('Request failed', {
        cause: new AggregateError(
          [
            new CommandFault({
              code: 'PROVIDER',
              message: 'Public fault',
              cause: new Error('Shown cause'),
            }),
            new CommandFault({
              code: 'PROVIDER',
              message: 'Private fault',
              causeVisibility: 'private',
              cause: new Error('Hidden cause'),
            }),
          ],
          'Batch failed',
        ),
      }),
    );

    expect(error.details).toEqual([
      'Cause: Batch failed',
      'Cause: Public fault',
      'Cause: Private fault',
      'Cause: Shown cause',
    ]);
  });

  it('should normalize a non-Error rejection as an unexpected failure with status one', () => {
    const error = commandError({
      reason: 'provider returned an invalid shape',
    });

    expect(error).toMatchObject({ code: 'UNEXPECTED' });
    expect(resultExitCode({ command: 'show', ok: false, error })).toBe(1);
  });

  it('should use the same status table for usage, input and successful results', () => {
    expect(
      resultExitCode({
        command: null,
        ok: false,
        error: { code: 'USAGE', message: 'Unknown flag' },
      }),
    ).toBe(2);
    expect(
      resultExitCode({
        command: 'show',
        ok: false,
        error: {
          code: 'INPUT',
          message: 'Selected env file could not be read',
        },
      }),
    ).toBe(1);
    expect(
      resultExitCode({ command: 'list', ok: true, data: { machines: [] } }),
    ).toBe(0);
  });
});
