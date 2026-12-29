import { PassThrough } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

import { SpritesApi } from '#adapters/drivers/providers/sprite/client';
import {
  runSessionCommand,
  sessionGuest,
} from '#adapters/guest/platform/session/channel';

import { standInSession } from '../../../../mocks/session';
import { guestOf, spriteNamed } from '../../../../mocks/sprites';

import type { SpriteExecSession } from '#adapters/drivers/providers/sprite/exec';
import type { SessionGuest } from '#adapters/guest/platform/session/channel';

const process = { stdout: new PassThrough() } as SpriteExecSession;

/**
 * opens a session channel over a fresh Sprite stand-in that reports the
 * environment and any input of each command
 * @returns a channel whose commands run over a stand-in setup session
 */
function sessionChannel(): SessionGuest {
  const provider = guestOf(
    spriteNamed('session', async (_program, _args, options) => ({
      exitCode: 0,
      stdout:
        options?.input === undefined
          ? String(options?.env?.MODE)
          : `${options.env?.MODE}:${String(options.input)}`,
      stderr: '',
    })),
  );

  return sessionGuest(standInSession(provider), provider, provider.services);
}

describe('fn:sessionGuest', () => {
  it('should keep streaming and network policy checks on the provider channel', async () => {
    const channel = sessionChannel();
    const spawn = vi
      .spyOn(SpritesApi.prototype, 'spawn')
      .mockReturnValue(process);
    const spawned = channel.spawn({
      program: '/bin/stream',
      arguments: [],
      environment: { MODE: 'stream' },
    });

    vi.spyOn(SpritesApi.prototype, 'getNetworkPolicy').mockResolvedValueOnce({
      rules: [{ domain: '*', action: 'deny' }],
    });
    await expect(channel.assertUnrestrictedNetwork()).rejects.toThrow(
      /network policy/iu,
    );
    expect(spawned.stdout).toBe(process.stdout);
    expect(spawn).toHaveBeenCalledWith('session', {
      argv: ['/usr/bin/sudo', '-n', '-E', '--', '/bin/stream'],
      env: { MODE: 'stream' },
    });
  });

  it('should preserve the environment for commands with regular and session-only input', async () => {
    const channel = sessionChannel();
    const regular = await channel.exec({
      program: '/bin/env',
      arguments: [],
      environment: { MODE: 'regular' },
    });
    const input = await runSessionCommand(
      channel,
      { program: '/bin/cat', arguments: [], environment: { MODE: 'input' } },
      { kind: 'text', value: 'hello' },
    );

    expect({ regular, input }).toEqual({
      regular: { exitCode: 0, stdout: 'regular', stderr: '' },
      input: { exitCode: 0, stdout: 'input:hello', stderr: '' },
    });
  });
});
