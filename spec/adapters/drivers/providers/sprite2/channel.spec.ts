import { describe, expect, it, vi } from 'vitest';

import { Sprite2GuestChannel } from '#adapters/drivers/providers/sprite2/channel';
import { SpritesApi } from '#adapters/drivers/providers/sprite2/client';
import { Sprite2ServiceControl } from '#adapters/drivers/providers/sprite2/services';

import type { ExecOutcome } from '#adapters/drivers/providers/sprite2/command';
import type { SpriteExecSession } from '#adapters/drivers/providers/sprite2/exec';

const SUDO = ['/usr/bin/sudo', '-n', '-E', '--'];
const AGENT = ['/usr/sbin/runuser', '-u', 'agent', '--'];

/**
 * builds an outcome the stubbed client returns
 * @param overrides fields that differ from a clean exit
 * @returns the captured result of a command
 */
function outcome(overrides: Partial<ExecOutcome> = {}): ExecOutcome {
  return {
    exitCode: 0,
    stdout: 'out',
    stderr: '',
    truncated: false,
    ...overrides,
  };
}

/**
 * binds a channel to Sprite box over a client with stubbed exec calls
 * @param result outcome every command returns
 * @returns the client and the channel
 */
function harness(result: ExecOutcome = outcome()): {
  api: SpritesApi;
  channel: Sprite2GuestChannel;
} {
  const api = new SpritesApi('token');
  vi.spyOn(api, 'exec').mockResolvedValue(result);
  vi.spyOn(api, 'execSession').mockResolvedValue(result);

  return {
    api,
    channel: new Sprite2GuestChannel({
      api,
      sprite: 'box',
      restorableServices: [],
    }),
  };
}

describe('cl:Sprite2GuestChannel', () => {
  it('should control the Sprite services through the Sprites 2 service API', () => {
    expect(harness().channel.services).toBeInstanceOf(Sprite2ServiceControl);
  });

  describe('mt:exec', () => {
    it('should run a plain command as root through sudo on the REST endpoint', async () => {
      const { api, channel } = harness(outcome({ exitCode: 3, stderr: 'e' }));

      const result = await channel.exec({
        program: '/bin/ls',
        arguments: ['/'],
      });

      expect(result).toEqual({ exitCode: 3, stdout: 'out', stderr: 'e' });
      expect(api.exec).toHaveBeenCalledWith('box', {
        argv: [...SUDO, '/bin/ls', '/'],
        timeoutMs: 120_000,
      });
      expect(api.execSession).not.toHaveBeenCalled();
    });

    it('should run a command with input or environment as the agent through a session', async () => {
      const { api, channel } = harness();

      await channel.exec({
        program: '/bin/sh',
        arguments: ['-s'],
        account: 'agent',
        environment: { PATH: '/usr/bin' },
        input: 'echo hi',
        timeoutMs: 5000,
      });

      expect(api.execSession).toHaveBeenCalledWith('box', {
        argv: [...SUDO, ...AGENT, '/bin/sh', '-s'],
        env: { PATH: '/usr/bin' },
        stdin: 'echo hi',
        timeoutMs: 5000,
      });
      expect(api.exec).not.toHaveBeenCalled();
    });

    it('should use a session for environment alone', async () => {
      const { api, channel } = harness();

      await channel.exec({
        program: '/bin/env',
        arguments: [],
        environment: { HOME: '/root' },
      });

      expect(api.execSession).toHaveBeenCalledOnce();
    });

    it('should fail when the API cut the output short', async () => {
      const { channel } = harness(outcome({ truncated: true }));

      await expect(
        channel.exec({ program: '/bin/cat', arguments: ['/big'] }),
      ).rejects.toMatchObject({
        code: 'failed',
        message:
          'A command on Sprite box wrote more output than the Sprites API returns, so its output was cut short',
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
