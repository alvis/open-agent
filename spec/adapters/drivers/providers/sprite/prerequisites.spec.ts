import { describe, expect, it } from 'vitest';

import {
  preflightSprite,
  SPRITE_PREREQUISITES,
} from '#adapters/drivers/providers/sprite/prerequisites';

const HOST = {
  findTool: async () => undefined,
  readVersion: async () => undefined,
};

describe('fn:preflightSprite', () => {
  it('should report a missing Sprites API key and ask for a new fm2_ token', async () => {
    await expect(preflightSprite(HOST)).resolves.toEqual([
      {
        subject: 'SPRITES_API_KEY',
        problem: 'Sprites API key is not set',
        fix: expect.stringContaining('create a new token (fm2_…)'),
      },
    ]);
  });

  it('should save the Sprites API key under its own credential store entry', () => {
    expect(SPRITE_PREREQUISITES.credential.store).toBe('sprites');
  });

  it('should accept a Sprites API key, which shares the fm2_ prefix of a Fly token', async () => {
    await expect(
      preflightSprite({
        ...HOST,
        credential: 'fm2_abc123',
        credentialSource: 'test input',
      }),
    ).resolves.toEqual([]);
  });

  it.each([
    ['a Fly API token', 'FlyV1 fm2_abc'],
    ['a Fly API token', 'fo1_abc'],
    ['a Sprites token in the older format', 'acme/1234/0123abcd/4567cdef'],
  ])('should refuse %s shaped like %s offline', async (holds, credential) => {
    await expect(
      preflightSprite({ ...HOST, credential, credentialSource: 'test input' }),
    ).resolves.toEqual([
      expect.objectContaining({
        subject: 'SPRITES_API_KEY',
        problem: expect.stringContaining(holds),
      }),
    ]);
  });
});
