import { describe, expect, it, vi } from 'vitest';

import { SpritesApi } from '#adapters/drivers/providers/sprite2/client';
import { createManagedSprite } from '#adapters/drivers/providers/sprite2/creation';
import { SpritesApiFault } from '#adapters/drivers/providers/sprite2/failures';
import { InteractionExit } from '#kernel/navigation';
import { OperationContext, withOperation } from '#kernel/operation';

import { DISABLED_NETWORK_PROFILE } from '../../../../fixtures/profile';

import type { SpriteRecord } from '#adapters/drivers/providers/sprite2/wire';
import type { WorkstationProfile } from '#domain/profile';

const PROFILE: WorkstationProfile = {
  ...DISABLED_NETWORK_PROFILE,
  provider: 'sprite2',
};

const CREATED: SpriteRecord = {
  id: 'sprite-1',
  name: 'box',
  organization: 'acme',
  status: 'running',
  labels: ['open-agent', 'open-agent-schema-v1'],
  config: {},
};

const REFUSED = new SpritesApiFault({
  code: 'failed',
  message: 'refused',
  status: 400,
});
const ABSENT = new SpritesApiFault({
  code: 'not-found',
  message: 'missing',
  status: 404,
});

/**
 * creates the Sprite named box through a client whose calls are stubbed
 * @param api the stubbed client
 * @param profile the profile to record
 * @returns the created Sprite
 */
async function create(
  api: SpritesApi,
  profile: WorkstationProfile = PROFILE,
): Promise<SpriteRecord> {
  return createManagedSprite({ api, name: 'box', profile });
}

describe('fn:createManagedSprite', () => {
  it('should create a private, suspending Sprite labelled with ownership and the profile summary', async () => {
    const api = new SpritesApi('token');
    const createSprite = vi
      .spyOn(api, 'createSprite')
      .mockResolvedValue(CREATED);

    const result = await create(api);

    expect(result).toBe(CREATED);
    expect(createSprite).toHaveBeenCalledWith({
      name: 'box',
      labels: expect.arrayContaining([
        'open-agent',
        'open-agent-schema-v1',
        'open-agent-provider-sprite2',
      ]) as unknown,
      urlSettings: { auth: 'sprite' },
      config: {
        autoIdle: 'suspend',
        maxCpus: 8,
        maxRamGb: 16,
        maxDiskGb: 100,
      },
    });
  });

  it('should size the disk to a requested minimum above the default', async () => {
    const api = new SpritesApi('token');
    const createSprite = vi
      .spyOn(api, 'createSprite')
      .mockResolvedValue(CREATED);

    await create(api, {
      ...PROFILE,
      options: { ...PROFILE.options, minStorageGb: 250 },
    });

    expect(createSprite).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({ maxDiskGb: 250 }) as unknown,
      }),
    );
  });

  it('should record the requested name and then the created identity on the operation', async () => {
    const api = new SpritesApi('token');
    vi.spyOn(api, 'createSprite').mockResolvedValue(CREATED);
    const operation = new OperationContext({
      signal: new AbortController().signal,
    });
    const identify = vi.spyOn(operation, 'identify');

    await withOperation(operation, async () => create(api));

    expect(identify.mock.calls).toEqual([
      [{ name: 'box' }],
      [{ name: 'box', id: 'sprite-1' }],
    ]);
  });

  it('should report a confirmed absence when the lookup after a failed create finds nothing', async () => {
    const api = new SpritesApi('token');
    vi.spyOn(api, 'createSprite').mockRejectedValue(REFUSED);
    vi.spyOn(api, 'getSprite').mockRejectedValue(ABSENT);

    await expect(create(api)).rejects.toMatchObject({
      name: 'WorkstationCreationFault',
      machine: 'box',
      outcome: 'absent',
      message:
        'Sprite creation for box failed; provider lookup confirmed no Sprite with this name',
      cause: REFUSED,
    });
  });

  it('should report an unknown outcome when the lookup itself fails', async () => {
    const api = new SpritesApi('token');
    vi.spyOn(api, 'createSprite').mockRejectedValue(REFUSED);
    vi.spyOn(api, 'getSprite').mockRejectedValue(
      new SpritesApiFault({ code: 'transient', message: 'down', status: 503 }),
    );

    await expect(create(api)).rejects.toMatchObject({
      machine: 'box',
      outcome: 'unknown',
      message:
        'Sprite creation for box failed with an unknown outcome; inspect provider state before retrying',
    });
  });

  it('should report a retained Sprite when the failed create left a managed one behind', async () => {
    const api = new SpritesApi('token');
    vi.spyOn(api, 'createSprite').mockRejectedValue(REFUSED);
    vi.spyOn(api, 'getSprite').mockResolvedValue(CREATED);

    await expect(create(api)).rejects.toMatchObject({
      machine: 'box',
      machineId: 'sprite-1',
      outcome: 'retained',
      setupIncomplete: true,
    });
  });

  it('should report an unknown outcome when the Sprite under that name is not managed', async () => {
    const api = new SpritesApi('token');
    vi.spyOn(api, 'createSprite').mockRejectedValue(REFUSED);
    vi.spyOn(api, 'getSprite').mockResolvedValue({
      ...CREATED,
      labels: ['open-agent'],
    });

    await expect(create(api)).rejects.toMatchObject({
      machineId: 'sprite-1',
      outcome: 'unknown',
    });
  });

  it('should reconcile a cancelled create outside the cancelled operation', async () => {
    const api = new SpritesApi('token');
    const controller = new AbortController();
    vi.spyOn(api, 'createSprite').mockImplementation(async () => {
      controller.abort(new InteractionExit('cancel'));

      throw REFUSED;
    });
    const getSprite = vi.spyOn(api, 'getSprite').mockRejectedValue(ABSENT);
    const operation = new OperationContext({ signal: controller.signal });

    await expect(
      withOperation(operation, async () => create(api)),
    ).rejects.toMatchObject({
      outcome: 'absent',
      cause: new InteractionExit('cancel'),
    });
    expect(getSprite).toHaveBeenCalledWith('box');
  });

  it('should report the created Sprite as retained when the operation closed while it was created', async () => {
    const api = new SpritesApi('token');
    const operation = new OperationContext({
      signal: new AbortController().signal,
    });
    vi.spyOn(api, 'createSprite').mockImplementation(async () => {
      operation.close();

      return CREATED;
    });

    await expect(
      withOperation(operation, async () => create(api)),
    ).rejects.toMatchObject({
      machine: 'box',
      machineId: 'sprite-1',
      outcome: 'retained',
      message:
        'Sprite creation failed after box became visible; a managed resource was retained and setup is incomplete',
    });
  });
});
