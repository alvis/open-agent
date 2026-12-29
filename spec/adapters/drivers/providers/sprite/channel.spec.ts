import { describe, expect, it, vi } from 'vitest';

import { SpriteGuestChannel } from '#adapters/drivers/providers/sprite/channel';
import { SpritesApi } from '#adapters/drivers/providers/sprite/client';
import { SpriteServiceControl } from '#adapters/drivers/providers/sprite/services';

import type { SpriteExecSession } from '#adapters/drivers/providers/sprite/exec';
import type { GuestExecResult } from '#application/ports/guest-channel';

const SUDO = ['/usr/bin/sudo', '-n', '-E', '--'];
const AGENT = ['/usr/sbin/runuser', '-u', 'agent', '--'];

/**
 * builds an outcome the stubbed client returns
 * @param overrides fields that differ from a clean exit
 * @returns the captured result of a command
 */
function outcome(overrides: Partial<GuestExecResult> = {}): GuestExecResult {
  return {
    exitCode: 0,
    stdout: 'out',
    stderr: '',
    ...overrides,
  };
}

/**
 * binds a channel to Sprite box over a client with stubbed exec calls
 * @param result outcome every command returns
 * @returns the client and the channel
 */
function harness(result: GuestExecResult = outcome()): {
  api: SpritesApi;
  channel: SpriteGuestChannel;
} {
  const api = new SpritesApi('token');
  vi.spyOn(api, 'exec').mockResolvedValue(result);

  return {
    api,
    channel: new SpriteGuestChannel({
      api,
      sprite: 'box',
      restorableServices: [],
    }),
  };
}

describe('cl:SpriteGuestChannel', () => {
  it('should control the Sprite services through the Sprites service API', () => {
    expect(harness().channel.services).toBeInstanceOf(SpriteServiceControl);
  });

  describe('mt:exec', () => {
    it('should run a plain command as root through sudo', async () => {
      const { api, channel } = harness(outcome({ exitCode: 3, stderr: 'e' }));

      const result = await channel.exec({
        program: '/bin/ls',
        arguments: ['/'],
      });

      expect(result).toEqual({ exitCode: 3, stdout: 'out', stderr: 'e' });
      expect(api.exec).toHaveBeenCalledWith('box', {
        argv: [...SUDO, '/bin/ls', '/'],
      });
    });

    it('should run a command as the agent with its input, environment and timeout', async () => {
      const { api, channel } = harness();

      await channel.exec({
        program: '/bin/sh',
        arguments: ['-s'],
        account: 'agent',
        environment: { PATH: '/usr/bin' },
        input: 'echo hi',
        timeoutMs: 5000,
      });

      expect(api.exec).toHaveBeenCalledWith('box', {
        argv: [...SUDO, ...AGENT, '/bin/sh', '-s'],
        env: { PATH: '/usr/bin' },
        stdin: 'echo hi',
        timeoutMs: 5000,
      });
    });
  });

  describe('mt:spawn', () => {
    it('should return the exec session started through sudo', () => {
      const { api, channel } = harness();
      const session = {} as SpriteExecSession;
      const spawn = vi.spyOn(api, 'spawn').mockReturnValue(session);

      const process = channel.spawn({
        program: '/bin/bash',
        arguments: [],
        environment: { TERM: 'dumb' },
      });

      expect(process).toBe(session);
      expect(spawn).toHaveBeenCalledWith('box', {
        argv: [...SUDO, '/bin/bash'],
        env: { TERM: 'dumb' },
      });
    });
  });

  describe('mt:exists', () => {
    it('should report an existing path', async () => {
      const { api, channel } = harness();

      expect(await channel.exists('/etc/hosts')).toBe(true);
      expect(api.exec).toHaveBeenCalledWith('box', {
        argv: [...SUDO, '/usr/bin/test', '-e', '/etc/hosts'],
        timeoutMs: 30_000,
      });
    });

    it('should report a missing path', async () => {
      const { channel } = harness(outcome({ exitCode: 1 }));

      expect(await channel.exists('/nope')).toBe(false);
    });

    it('should fail when the check itself fails', async () => {
      const { channel } = harness(
        outcome({ exitCode: 2, stderr: ' sudo: denied \n' }),
      );

      await expect(channel.exists('/x')).rejects.toMatchObject({
        code: 'failed',
        message: 'test -e /x exited 2: sudo: denied',
      });
    });
  });

  describe('mt:read', () => {
    it('should read a file as root', async () => {
      const { api, channel } = harness(outcome({ stdout: 'contents' }));

      expect(await channel.read('/etc/hosts')).toBe('contents');
      expect(api.exec).toHaveBeenCalledWith('box', {
        argv: [...SUDO, '/bin/cat', '--', '/etc/hosts'],
        timeoutMs: 30_000,
      });
    });

    it('should fail when the file cannot be read', async () => {
      const { channel } = harness(
        outcome({ exitCode: 1, stderr: 'cat: /x: No such file or directory' }),
      );

      await expect(channel.read('/x')).rejects.toMatchObject({
        code: 'failed',
        message: 'cat /x exited 1: cat: /x: No such file or directory',
      });
    });
  });

  describe('mt:assertUnrestrictedNetwork', () => {
    it('should accept a Sprite without network rules', async () => {
      const { api, channel } = harness();
      vi.spyOn(api, 'getNetworkPolicy').mockResolvedValue({ rules: [] });

      await expect(
        channel.assertUnrestrictedNetwork(),
      ).resolves.toBeUndefined();
      expect(api.getNetworkPolicy).toHaveBeenCalledWith('box');
    });

    it('should refuse a Sprite whose network policy is enforced', async () => {
      const { api, channel } = harness();
      vi.spyOn(api, 'getNetworkPolicy').mockResolvedValue({
        rules: [{ action: 'deny', domain: '*' }],
      });

      await expect(channel.assertUnrestrictedNetwork()).rejects.toThrow(
        'Sprite network policy is enforced; refusing to replace its DNS configuration. No network policy was changed.',
      );
    });
  });
});
