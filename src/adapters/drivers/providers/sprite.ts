import { guestAsset } from '#adapters/guest/platform/assets';
import { SHARED_MODE } from '#domain/guest';
import { checkOperation, currentOperation } from '#kernel/operation';
import { ProviderFault } from '#kernel/provider-fault';

import { SPRITE_CAPABILITIES } from './sprite/capabilities';
import { SpriteGuestChannel } from './sprite/channel';
import { SpritesApi } from './sprite/client';
import { createManagedSprite } from './sprite/creation';
import { MANAGED_LABEL, mergeMetadataLabels } from './sprite/labels';
import { SPRITE_MACHINE } from './sprite/machines';
import { preflightSprite, SPRITE_PREREQUISITES } from './sprite/prerequisites';
import {
  assertManaged,
  assertVerifiedWorkstation,
  isManaged,
  toRecord,
} from './sprite/records';
import { growSpriteDisk, measureSpriteDisk } from './sprite/storage';
import { URL_PROXY_ASSET, URL_SERVICE, urlService } from './sprite/url';

import type {
  ProviderBinding,
  ProviderDriver,
  StorageExtension,
} from '#application/ports/drivers';
import type {
  GuestChannel,
  GuestProcess,
} from '#application/ports/guest-channel';
import type {
  ExposureVisibility,
  MachineOffer,
  ProfileIncompatibility,
} from '#domain/declarations';
import type { OsImage } from '#domain/guest';
import type {
  PrerequisiteProblem,
  ProviderPreflightParams,
  ProviderPrerequisites,
} from '#domain/prerequisites';
import type { WorkstationProfile } from '#domain/profile';
import type {
  WorkstationMetadata,
  WorkstationRecord,
} from '#domain/workstation';

import type { SpriteRecord } from './sprite/wire';

/** what an authenticated driver keeps between calls */
interface SpriteSession {
  /** authenticated Sprites client */
  api: SpritesApi;
  /** the Sprite each record this driver returned was read from */
  sprites: WeakMap<WorkstationRecord, SpriteRecord>;
  /** one guest channel per workstation id */
  channels: Map<string, SpriteGuestChannel>;
  /** managed services that may be stopped and restored around a replacement */
  restorableServices: readonly string[];
}

/** a Fly Sprite on Sprites 2 behind the provider contract, on the official Sprites SDK */
export class SpriteProvider implements ProviderDriver<'sprite'> {
  public readonly id = 'sprite';
  public readonly kind = 'providers';
  public readonly displayName = 'Fly Sprite';
  public readonly capabilities = SPRITE_CAPABILITIES;
  public readonly machines: readonly MachineOffer[] = [SPRITE_MACHINE];
  public readonly incompatibilities: readonly ProfileIncompatibility[] = [];
  public readonly prerequisites: ProviderPrerequisites = SPRITE_PREREQUISITES;
  // the Sprite login account receives the same GitHub CLI login as the agent
  public readonly shellAccounts: readonly string[] = ['sprite'];
  // a Sprite boots one image Fly picks and names neither its release nor its
  // architecture, so only the guest probe tells them; its tooling is Debian's
  public readonly images: readonly [OsImage, ...OsImage[]] = [
    { id: 'sprite', family: 'debian', arch: ['x86_64', 'aarch64'] },
  ];
  // a Sprite runs its services itself
  public readonly serviceBackend = 'provider';
  // the governor applies deadlines as the agent, so the agent runs the adapter
  public readonly awakeAsset = guestAsset(
    'drivers/providers/sprite/awake.sh',
    SHARED_MODE,
  );
  // the URL reaches the agent through a proxy that tells it the URL is HTTPS
  public readonly exposureAsset = URL_PROXY_ASSET;
  readonly #session?: SpriteSession;

  /**
   * creates an unbound declaration, or a driver bound to one client
   * @param session client and per-binding caches, absent for the declaration
   */
  constructor(session?: SpriteSession) {
    this.#session = session;
  }

  /**
   * checks the declared prerequisites without a provider call
   * @param params credential sources and host facts
   * @returns every unmet prerequisite
   */
  public async preflight(
    params: ProviderPreflightParams,
  ): Promise<PrerequisiteProblem[]> {
    return preflightSprite(params);
  }

  /**
   * binds a driver to one Sprites API key
   * @param binding credential and restorable services
   * @returns the bound driver
   */
  public authenticate(binding: ProviderBinding): SpriteProvider {
    return new SpriteProvider({
      api: new SpritesApi(binding.credential),
      sprites: new WeakMap(),
      channels: new Map(),
      restorableServices: [...binding.restorableServices],
    });
  }

  /**
   * lists the managed workstations
   * @returns one record per managed Sprite
   */
  public async list(): Promise<WorkstationRecord[]> {
    const { api } = this.#bound();
    const sprites = await api.listSprites({ labels: [MANAGED_LABEL] });

    return sprites.filter(isManaged).map((sprite) => this.#record(sprite));
  }

  /**
   * reads one managed workstation
   * @param name what the Sprite is called
   * @returns its record
   */
  public async get(name: string): Promise<WorkstationRecord> {
    return this.#record(await this.#fetchVerified(name));
  }

  /**
   * tells whether any Sprite, managed or not, already has a name
   * @param name requested name
   * @returns true when the name is taken
   */
  public async isNameTaken(name: string): Promise<boolean> {
    const { api } = this.#bound();
    const sprites = await api.listSprites({ prefix: name });

    return sprites.some((sprite) => sprite.name === name);
  }

  /**
   * creates a managed workstation
   * @param name requested name
   * @param profile validated profile
   * @returns its record
   */
  public async create(
    name: string,
    profile: WorkstationProfile,
  ): Promise<WorkstationRecord> {
    const { api } = this.#bound();

    return this.#record(await createManagedSprite({ api, name, profile }));
  }

  /**
   * deletes a workstation that kept its identity and organization
   * @param workstation record of the target Sprite
   */
  public async delete(workstation: WorkstationRecord): Promise<void> {
    const { api } = this.#bound();
    const { name } = workstation;
    const sprite = await this.#fetchVerified(name);
    if (
      sprite.id !== workstation.id ||
      sprite.organization !== workstation.organization
    ) {
      throw new ProviderFault({
        code: 'ownership-mismatch',
        message: `Sprite ${name} changed identity or organization before deletion`,
      });
    }
    await api.deleteSprite(name);
  }

  /**
   * records metadata in the Sprite's labels, keeping the others
   * @param workstation record of the target Sprite
   * @param metadata metadata to record
   * @returns the updated record
   */
  public async setMetadata(
    workstation: WorkstationRecord,
    metadata: WorkstationMetadata,
  ): Promise<WorkstationRecord> {
    const { api } = this.#bound();
    const sprite = await this.#sprite(workstation);
    assertManaged(sprite);

    return this.#record(
      await api.updateLabels(
        sprite.name,
        mergeMetadataLabels(sprite.labels, metadata),
      ),
    );
  }

  /**
   * routes the Sprite URL to a port, through the URL proxy, and sets who may
   * reach it
   * @param workstation record of the target Sprite
   * @param port guest port the URL serves
   * @param visibility public, or private to the Sprite's organization
   */
  public async expose(
    workstation: WorkstationRecord,
    port: number,
    visibility: ExposureVisibility,
  ): Promise<void> {
    const { api } = this.#bound();
    const sprite = await this.#sprite(workstation);
    assertManaged(sprite);
    await api.putService(sprite.name, URL_SERVICE, urlService(port));
    await api.updateUrlSettings(sprite.name, {
      auth: visibility === 'public' ? 'public' : 'sprite',
    });
  }

  /**
   * keeps the size: a Sprite has one fixed machine
   * @param workstation record of the target Sprite
   * @returns the same record
   */
  public async resize(
    workstation: WorkstationRecord,
  ): Promise<WorkstationRecord> {
    return workstation;
  }

  /**
   * measures the disk on the Sprite itself, as its record cannot tell the size
   * @param workstation record of the target Sprite
   * @returns the size in whole GB
   */
  public async measureStorage(workstation: WorkstationRecord): Promise<number> {
    const { api } = this.#bound();
    const sprite = await this.#sprite(workstation);

    return measureSpriteDisk(api, sprite.name);
  }

  /**
   * grows the Sprite's disk, restarting it when the disk must grow
   * @param workstation record of the target Sprite
   * @param sizeGb size, in whole GB, the disk must reach
   * @returns the size the Sprite runs with, usable at once
   */
  public async extendStorage(
    workstation: WorkstationRecord,
    sizeGb: number,
  ): Promise<StorageExtension> {
    const { api } = this.#bound();
    const sprite = await this.#sprite(workstation);
    assertManaged(sprite);

    return growSpriteDisk({ api, name: sprite.name, sizeGb });
  }

  /**
   * opens the guest channel of a workstation, once per workstation
   * @param workstation record of the target Sprite
   * @returns its guest channel
   */
  public async openGuest(
    workstation: WorkstationRecord,
  ): Promise<GuestChannel> {
    const { api, channels, restorableServices } = this.#bound();
    const existing = channels.get(workstation.id);
    if (existing) {
      return existing;
    }
    const sprite = await this.#sprite(workstation);
    const channel = new SpriteGuestChannel({
      api,
      sprite: sprite.name,
      restorableServices,
    });
    channels.set(workstation.id, channel);

    return channel;
  }

  /**
   * starts a root shell without a terminal
   * @param workstation record of the target Sprite
   * @param shell shell program
   * @returns the running shell
   */
  public async openRootShell(
    workstation: WorkstationRecord,
    shell: string,
  ): Promise<GuestProcess> {
    const guest = await this.openGuest(workstation);

    return guest.spawn({ program: shell, arguments: [] });
  }

  /**
   * returns at once: the exec API wakes a sleeping Sprite itself
   * @param _workstation the workstation
   */
  public async awaitGuestReady(_workstation: WorkstationRecord): Promise<void> {
    // the Sprite exec API waits for a sleeping Sprite to wake itself
  }

  /**
   * reads the bound session
   * @returns the session
   */
  #bound(): SpriteSession {
    if (!this.#session) {
      throw new ProviderFault({
        code: 'authentication',
        message: 'SPRITES_API_KEY is required.',
      });
    }

    return this.#session;
  }

  /**
   * projects a Sprite and remembers which Sprite the record came from
   * @param sprite Sprite as the API reported it
   * @returns its record
   */
  #record(sprite: SpriteRecord): WorkstationRecord {
    const record = toRecord(sprite);
    this.#bound().sprites.set(record, sprite);

    return record;
  }

  /**
   * finds the Sprite behind a record, reading it again when this driver did
   * not return the record, and refusing one that changed identity
   * @param workstation record of the target Sprite
   * @returns its Sprite
   */
  async #sprite(workstation: WorkstationRecord): Promise<SpriteRecord> {
    const known = this.#bound().sprites.get(workstation);
    if (known) {
      return known;
    }
    const sprite = await this.#fetchVerified(workstation.name);
    if (sprite.id !== workstation.id) {
      throw new ProviderFault({
        code: 'ownership-mismatch',
        message: `Sprite ${workstation.name} changed identity`,
      });
    }

    return sprite;
  }

  /**
   * reads a Sprite and verifies it is a managed workstation
   * @param name what the Sprite is called
   * @returns the Sprite, checked as managed
   */
  async #fetchVerified(name: string): Promise<SpriteRecord> {
    const { api } = this.#bound();
    const operation = currentOperation();
    const sprite = await api.getSprite(name);
    assertVerifiedWorkstation(sprite, name);
    operation?.identify({ name: sprite.name, id: sprite.id });
    checkOperation(operation);

    return sprite;
  }
}

/** the unbound Sprites provider declaration */
export const sprite = new SpriteProvider();
