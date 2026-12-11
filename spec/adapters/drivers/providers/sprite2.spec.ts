import { afterEach, describe, expect, it, vi } from 'vitest';

import { sprite2 } from '#adapters/drivers/providers/sprite2';
import { Sprite2GuestChannel } from '#adapters/drivers/providers/sprite2/channel';
import { SpritesApi } from '#adapters/drivers/providers/sprite2/client';
import { OperationContext, withOperation } from '#kernel/operation';

import { DISABLED_NETWORK_PROFILE } from '../../../fixtures/profile';

import type { SpriteExecSession } from '#adapters/drivers/providers/sprite2/exec';
import type { SpriteRecord } from '#adapters/drivers/providers/sprite2/wire';
import type { WorkstationProfile } from '#domain/profile';
import type { WorkstationRecord } from '#domain/workstation';

const LABELS = [
  'open-agent',
  'open-agent-schema-v1',
  'open-agent-setup-ready',
] as const;

const BOX: SpriteRecord = {
  id: 'sprite-1',
  name: 'box',
  organization: 'acme',
  status: 'running',
  labels: LABELS,
  url: 'https://box.sprites.app',
  config: {},
};

const PROFILE: WorkstationProfile = {
  ...DISABLED_NETWORK_PROFILE,
  provider: 'sprite2',
};

const bound = sprite2.authenticate({
  credential: 'fm2_token',
  restorableServices: ['t3-code'],
});

/**
 * a record of box that this driver did not return
 * @param overrides fields that differ from box
 * @returns a workstation record for box
 */
function foreignRecord(
  overrides: Partial<WorkstationRecord> = {},
): WorkstationRecord {
  return {
    id: 'sprite-1',
    name: 'box',
    organization: 'acme',
    state: 'running',
    metadata: { setup: 'ready' },
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('cl:Sprite2Provider', () => {
  describe('declaration', () => {
    it('should declare the Sprites 2 provider and its guest programs', () => {
      expect(sprite2).toMatchObject({
        id: 'sprite2',
        kind: 'providers',
        displayName: 'Fly Sprite 2',
        machines: [{ label: 'sprite', cpus: 8, memoryGb: 16 }],
        shellAccounts: ['sprite'],
        serviceBackend: 'provider',
        awakeAsset: expect.objectContaining({
          path: 'drivers/providers/sprite2/awake.sh',
        }) as unknown,
        exposureAsset: expect.objectContaining({
          path: 'drivers/providers/sprite2/url-proxy.sh',
        }) as unknown,
      });
    });

    it('should check its prerequisites without a provider call', async () => {
      await expect(
        sprite2.preflight({
          findTool: async () => undefined,
          readVersion: async () => undefined,
        }),
      ).resolves.toEqual([
        expect.objectContaining({ subject: 'SPRITES2_API_KEY' }),
      ]);
    });

    it('should refuse a provider call before it is authenticated', async () => {
      await expect(sprite2.list()).rejects.toMatchObject({
        code: 'authentication',
        message: 'SPRITES2_API_KEY is required.',
      });
    });
  });

  describe('mt:list', () => {
    it('should list only the managed Sprites', async () => {
      const listSprites = vi
        .spyOn(SpritesApi.prototype, 'listSprites')
        .mockResolvedValue([BOX, { ...BOX, id: 'x', labels: [] }]);

      const records = await bound.list();

      expect(records).toEqual([
        expect.objectContaining({ id: 'sprite-1', name: 'box' }),
      ]);
      expect(listSprites).toHaveBeenCalledWith({ labels: ['open-agent'] });
    });
  });

  describe('mt:get', () => {
    it('should read a verified workstation and record its identity', async () => {
      vi.spyOn(SpritesApi.prototype, 'getSprite').mockResolvedValue(BOX);
      const operation = new OperationContext({
        signal: new AbortController().signal,
      });
      const identify = vi.spyOn(operation, 'identify');

      const record = await withOperation(operation, async () =>
        bound.get('box'),
      );

      expect(record).toMatchObject({ id: 'sprite-1', organization: 'acme' });
      expect(identify).toHaveBeenCalledWith({ name: 'box', id: 'sprite-1' });
    });

    it('should refuse a Sprite this tool does not manage', async () => {
      vi.spyOn(SpritesApi.prototype, 'getSprite').mockResolvedValue({
        ...BOX,
        labels: [],
      });

      await expect(bound.get('box')).rejects.toMatchObject({
        code: 'ownership-mismatch',
      });
    });
  });

  describe('mt:isNameTaken', () => {
    it('should report a name any Sprite has, managed or not', async () => {
      const listSprites = vi
        .spyOn(SpritesApi.prototype, 'listSprites')
        .mockResolvedValue([{ ...BOX, name: 'box-2', labels: [] }]);

      expect(await bound.isNameTaken('box-2')).toBe(true);
      expect(await bound.isNameTaken('box')).toBe(false);
      expect(listSprites).toHaveBeenCalledWith({ prefix: 'box' });
    });
  });

  describe('mt:create', () => {
    it('should create a managed Sprite and return its record', async () => {
      const createSprite = vi
        .spyOn(SpritesApi.prototype, 'createSprite')
        .mockResolvedValue(BOX);

      const record = await bound.create('box', PROFILE);

      expect(record).toMatchObject({ id: 'sprite-1', name: 'box' });
      expect(createSprite).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'box',
          urlSettings: { auth: 'sprite' },
        }),
      );
    });
  });

  describe('mt:delete', () => {
    it('should delete a Sprite that kept its identity and organization', async () => {
      vi.spyOn(SpritesApi.prototype, 'getSprite').mockResolvedValue(BOX);
      const deleteSprite = vi
        .spyOn(SpritesApi.prototype, 'deleteSprite')
        .mockResolvedValue();

      await bound.delete(foreignRecord());

      expect(deleteSprite).toHaveBeenCalledWith('box');
    });

    it.each([
      { field: 'identity', record: foreignRecord({ id: 'sprite-0' }) },
      {
        field: 'organization',
        record: foreignRecord({ organization: 'other' }),
      },
    ])(
      'should refuse to delete a Sprite whose $field changed',
      async ({ record }) => {
        vi.spyOn(SpritesApi.prototype, 'getSprite').mockResolvedValue(BOX);
        const deleteSprite = vi.spyOn(SpritesApi.prototype, 'deleteSprite');

        await expect(bound.delete(record)).rejects.toMatchObject({
          code: 'ownership-mismatch',
          message:
            'Sprite box changed identity or organization before deletion',
        });
        expect(deleteSprite).not.toHaveBeenCalled();
      },
    );
  });

  describe('mt:setMetadata', () => {
    it('should merge metadata into the labels of the Sprite the record came from', async () => {
      vi.spyOn(SpritesApi.prototype, 'getSprite').mockResolvedValue(BOX);
      const updateLabels = vi
        .spyOn(SpritesApi.prototype, 'updateLabels')
        .mockImplementation(async (_name, labels) => ({ ...BOX, labels }));
      const record = await bound.get('box');

      const updated = await bound.setMetadata(record, {
        setup: 'incomplete',
        version: '1.2.3',
      });

      expect(updateLabels).toHaveBeenCalledWith(
        'box',
        expect.arrayContaining([
          'open-agent',
          'open-agent-setup-incomplete',
        ]) as unknown,
      );
      expect(updated.metadata).toMatchObject({
        setup: 'incomplete',
        version: '1.2.3',
      });
      expect(SpritesApi.prototype.getSprite).toHaveBeenCalledOnce();
    });
  });

  describe('mt:expose', () => {
    it.each([
      { visibility: 'public', auth: 'public' },
      { visibility: 'private', auth: 'sprite' },
    ] as const)(
      'should route the Sprite URL through the URL proxy to the port with $auth auth for $visibility visibility',
      async ({ visibility, auth }) => {
        vi.spyOn(SpritesApi.prototype, 'getSprite').mockResolvedValue(BOX);
        const putService = vi
          .spyOn(SpritesApi.prototype, 'putService')
          .mockResolvedValue();
        const updateUrlSettings = vi
          .spyOn(SpritesApi.prototype, 'updateUrlSettings')
          .mockResolvedValue();

        await bound.expose(foreignRecord(), 3773, visibility);

        expect(putService).toHaveBeenCalledWith('box', 'http', {
          process: {
            argv: [
              '/bin/sh',
              '/opt/open-agent/drivers/providers/sprite2/url-proxy.sh',
              '37730',
              '3773',
            ],
          },
          endpoint: { port: 37_730, protocol: 'http' },
        });
        expect(updateUrlSettings).toHaveBeenCalledWith('box', { auth });
      },
    );

    it('should refuse an agent port the URL proxy listens on', async () => {
      vi.spyOn(SpritesApi.prototype, 'getSprite').mockResolvedValue(BOX);
      const putService = vi
        .spyOn(SpritesApi.prototype, 'putService')
        .mockResolvedValue();

      await expect(
        bound.expose(foreignRecord(), 37_730, 'public'),
      ).rejects.toThrow(
        expect.objectContaining({
          code: 'conflict',
          message:
            'The agent port 37730 is the port the Sprite URL proxy listens on',
        }),
      );
      expect(putService).not.toHaveBeenCalled();
    });
  });

  describe('mt:resize', () => {
    it('should keep the one fixed machine', async () => {
      const record = foreignRecord();

      expect(await bound.resize(record)).toBe(record);
    });
  });

  describe('mt:extendStorage', () => {
    it('should grow the disk of the verified Sprite with a cold restart', async () => {
      vi.spyOn(SpritesApi.prototype, 'getSprite')
        .mockResolvedValueOnce(BOX)
        .mockResolvedValueOnce({
          ...BOX,
          config: { maxDiskGb: 100 },
          appliedDiskGb: 100,
        })
        .mockResolvedValueOnce({
          ...BOX,
          config: { maxDiskGb: 250 },
          appliedDiskGb: 250,
        });
      const updateConfig = vi
        .spyOn(SpritesApi.prototype, 'updateConfig')
        .mockResolvedValue();
      const stopSprite = vi
        .spyOn(SpritesApi.prototype, 'stopSprite')
        .mockResolvedValue({ status: 'stopped' });
      const startSprite = vi
        .spyOn(SpritesApi.prototype, 'startSprite')
        .mockResolvedValue({ booted: true });

      const grown = await bound.extendStorage(foreignRecord(), 250);

      expect(grown).toEqual({
        sizeGb: 250,
        needsRestart: false,
        restarted: true,
      });
      expect(updateConfig).toHaveBeenCalledWith('box', { maxDiskGb: 250 });
      expect(stopSprite).toHaveBeenCalledWith('box', { cold: true });
      expect(startSprite).toHaveBeenCalledWith('box');
    });

    it('should refuse a Sprite that changed identity without changing it', async () => {
      vi.spyOn(SpritesApi.prototype, 'getSprite').mockResolvedValue({
        ...BOX,
        id: 'sprite-9',
      });
      const updateConfig = vi.spyOn(SpritesApi.prototype, 'updateConfig');

      await expect(
        bound.extendStorage(foreignRecord(), 250),
      ).rejects.toMatchObject({ code: 'ownership-mismatch' });
      expect(updateConfig).not.toHaveBeenCalled();
    });
  });

  describe('mt:openGuest', () => {
    it('should open one channel per workstation', async () => {
      vi.spyOn(SpritesApi.prototype, 'getSprite').mockResolvedValue(BOX);
      const record = foreignRecord({ id: 'sprite-1' });
      const driver = sprite2.authenticate({
        credential: 'fm2_token',
        restorableServices: [],
      });

      const first = await driver.openGuest(record);
      const second = await driver.openGuest(record);

      expect(first).toBeInstanceOf(Sprite2GuestChannel);
      expect(second).toBe(first);
      expect(SpritesApi.prototype.getSprite).toHaveBeenCalledOnce();
    });

    it('should refuse a Sprite that changed identity since the record was read', async () => {
      vi.spyOn(SpritesApi.prototype, 'getSprite').mockResolvedValue(BOX);

      await expect(
        bound.openGuest(foreignRecord({ id: 'sprite-0' })),
      ).rejects.toMatchObject({
        code: 'ownership-mismatch',
        message: 'Sprite box changed identity',
      });
    });
  });

  describe('mt:openRootShell', () => {
    it('should start the shell through the guest channel', async () => {
      vi.spyOn(SpritesApi.prototype, 'getSprite').mockResolvedValue(BOX);
      const session = {} as SpriteExecSession;
      const spawn = vi
        .spyOn(SpritesApi.prototype, 'spawn')
        .mockReturnValue(session);

      const shell = await bound.openRootShell(
        foreignRecord({ id: 'sprite-1' }),
        '/bin/bash',
      );

      expect(shell).toBe(session);
      expect(spawn).toHaveBeenCalledWith('box', {
        argv: ['/usr/bin/sudo', '-n', '-E', '--', '/bin/bash'],
        env: undefined,
      });
    });
  });

  describe('mt:awaitGuestReady', () => {
    it('should return at once, as exec wakes the Sprite', async () => {
      await expect(
        bound.awaitGuestReady(foreignRecord()),
      ).resolves.toBeUndefined();
    });
  });
});
