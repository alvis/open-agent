import { describe, expect, it, vi } from 'vitest';

import { SpriteGuestChannel } from '#adapters/drivers/providers/sprite/channel';
import { SpritesApi } from '#adapters/drivers/providers/sprite/client';
import { runGuest, runGuestResult } from '#adapters/guest/platform/run';
import { OperationContext, withOperation } from '#kernel/operation';
import { rememberSecret } from '#kernel/redaction';

import { ESCAPE } from '../../../fixtures/control-characters';
import { guestOf, spriteNamed } from '../../../mocks/sprites';

import type { GuestChannel } from '#application/ports/guest-channel';

const channel = {
  exec: vi.fn<GuestChannel['exec']>(async () => ({
    exitCode: 1,
    stdout: '',
    stderr: '',
  })),
} satisfies Partial<GuestChannel>;

describe('fn:runGuest', () => {
  it('should report only the sanitized final stderr tail and semantic step on nonzero exit', async () => {
    const secret = 'saf06-test-secret-unique';
    rememberSecret(secret);
    const sprite = spriteNamed('diagnostics');
    const argvSecret = 'argv-private-unique';
    const envSecret = 'env-private-unique';
    const inputSecret = 'input-private-unique';
    const stderr = `old-diagnostic-${'x'.repeat(520)}${ESCAPE}[31m${secret}${ESCAPE}[0m\0final-marker`;
    const execute = vi.spyOn(sprite, 'exec').mockResolvedValue({
      stdout: 'stdout-private-unique',
      stderr,
      exitCode: 23,
    });

    const failure = await runGuest(
      guestOf(sprite),
      ['/opt/private-executable', argvSecret],
      {
        step: 'updater verification',
        env: { PRIVATE: envSecret },
        input: inputSecret,
      },
    ).catch((error: unknown) => error);

    expect(failure).toMatchObject({ code: 'PROVIDER' });
    const message = (failure as Error).message;
    expect(message).toContain(
      'Guest updater verification exited with status 23',
    );
    expect(message).toContain('[REDACTED]');
    expect(message).toContain('final-marker');
    expect(message).not.toContain('old-diagnostic');
    for (const privateValue of [
      secret,
      argvSecret,
      envSecret,
      inputSecret,
      'stdout-private-unique',
      '/opt/private-executable',
    ]) {
      expect(message).not.toContain(privateValue);
    }
    expect(message).not.toContain(ESCAPE);
    expect(message).not.toContain('\0');
    expect(execute).toHaveBeenCalledOnce();
  });
});

describe('fn:runGuestResult cancellation', () => {
  it('should reject an empty command before executing it', async () => {
    await expect(
      runGuestResult(channel as Partial<GuestChannel> as GuestChannel, []),
    ).rejects.toThrow(/executable/iu);
    expect(channel.exec.mock.calls).toEqual([]);
  });

  it('should forward the existing timeout and input to the exec boundary', async () => {
    const sprite = spriteNamed('disposable', async (_file, _args, options) => ({
      stdout:
        options?.input === undefined
          ? 'regular'
          : `http:${String(options.input)}`,
      stderr: '',
      exitCode: 0,
    }));
    const context = new OperationContext({
      signal: new AbortController().signal,
    });

    const result = await withOperation(context, async () => {
      const regular = await runGuestResult(guestOf(sprite), ['/bin/true'], {
        timeoutMs: 45_000,
      });
      const uploaded = await runGuestResult(guestOf(sprite), ['/bin/cat'], {
        input: 'sample',
      });

      return { regular, uploaded };
    });

    expect(result.regular.stdout).toBe('regular');
    expect(result.uploaded.stdout).toBe('http:sample');
    expect(vi.mocked(sprite.api.exec).mock.calls).toEqual([
      [
        'disposable',
        {
          argv: ['/usr/bin/sudo', '-n', '-E', '--', '/bin/true'],
          timeoutMs: 45_000,
        },
      ],
      [
        'disposable',
        {
          argv: ['/usr/bin/sudo', '-n', '-E', '--', '/bin/cat'],
          stdin: 'sample',
        },
      ],
    ]);
  });

  it('should send no Sprites request after the invocation is cancelled', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const connect = vi.fn();
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('WebSocket', connect);
    const guest = new SpriteGuestChannel({
      api: new SpritesApi('fm2_test'),
      sprite: 'disposable',
      restorableServices: [],
    });
    const controller = new AbortController();
    const context = new OperationContext({ signal: controller.signal });

    await expect(
      withOperation(context, async () => {
        controller.abort();

        return runGuestResult(guest, ['/bin/true']);
      }),
    ).rejects.toMatchObject({ action: 'cancel' });

    expect(fetch).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });
});
