import { describe, expect, it } from 'vitest';

import { preflightSprite2 } from '#adapters/drivers/providers/sprite2/prerequisites';

const HOST = {
  findTool: async () => undefined,
  readVersion: async () => undefined,
};

describe('fn:preflightSprite2', () => {
  it('should report a missing Sprites 2 key under its own variable', async () => {
    await expect(preflightSprite2(HOST)).resolves.toEqual([
      expect.objectContaining({ subject: 'SPRITES2_API_KEY' }),
    ]);
  });

  it('should accept a Sprites 2 key, which shares the fm2_ prefix of a Fly token', async () => {
    await expect(
      preflightSprite2({
        ...HOST,
        credential: 'fm2_abc123',
        credentialSource: 'test input',
      }),
    ).resolves.toEqual([]);
  });

  it.each([
    ['a Fly API token', 'FlyV1 fm2_abc'],
    ['a Fly API token', 'fo1_abc'],
    ['a Sprites 1 API token', 'acme/1234/0123abcd/4567cdef'],
  ])('should refuse %s shaped like %s offline', async (holds, credential) => {
    await expect(
      preflightSprite2({ ...HOST, credential, credentialSource: 'test input' }),
    ).resolves.toEqual([
      expect.objectContaining({
        subject: 'SPRITES2_API_KEY',
        problem: expect.stringContaining(holds),
      }),
    ]);
  });
});
