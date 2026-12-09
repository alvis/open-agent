import { ProviderFault } from '#kernel/provider-fault';

import type {
  CreateSpriteOptions,
  ServiceWithState,
  Sprite,
  SpriteInfo,
  UpdateSpriteOptions,
} from '@fly/sprites';

/**
 * the machine a Sprite runs on and what it does when idle. The SDK types name
 * none of these, but it passes every key on in the API's own spelling
 */
export interface SpriteConfig {
  /** what an idle Sprite does: `suspend` keeps its processes */
  autoIdle?: 'suspend';
  /** vCPUs, 1 to 16 */
  maxCpus?: number;
  /** memory in GiB */
  maxRamGb?: number;
  /** root filesystem in GiB, up to 1024; a larger one applies at the next restart and it never shrinks */
  maxDiskGb?: number;
}

/** what a new Sprite is, with the settings Sprites 2 takes */
export type SpriteCreation = CreateSpriteOptions & {
  /** resources and idle policy */
  config: SpriteConfig;
};

/** what to change on a Sprite, with the settings Sprites 2 takes */
export type SpriteUpdate = UpdateSpriteOptions & {
  /** resources to change */
  config?: SpriteConfig;
};

/** who may open a Sprite's URL */
export interface UrlSettings {
  /** `sprite` requires a token; `public` answers anyone */
  auth: 'sprite' | 'public';
}

/** a service as the SDK reads it */
export type SpriteService = ServiceWithState;

/** a Sprite, validated from what the SDK returned */
export interface SpriteRecord {
  /** immutable Sprite identity */
  id: string;
  /** name within the organization, which is also its hostname */
  name: string;
  /** slug of the organization owning it, when the API reports one */
  organization?: string;
  /** runtime status, such as running, warm, suspended or cold */
  status: string;
  /** labels the Sprite carries */
  labels: readonly string[];
  /** the HTTP endpoint, when the API reports one */
  url?: string;
  /** creation time as an ISO 8601 timestamp */
  createdAt?: string;
}

/**
 * validates one Sprite, whose fields the SDK passes on unchecked
 * @param sprite Sprite as the SDK returned it
 * @returns the Sprite this provider acts on
 * @throws {ProviderFault} when it lacks its identity, name or status
 */
export function toSpriteRecord(sprite: Sprite | SpriteInfo): SpriteRecord {
  const { id, name, status, labels = [], url, createdAt } = sprite;
  const organization =
    'organizationName' in sprite
      ? sprite.organizationName
      : (sprite as SpriteInfo).organization;
  if (!id || !name || !status) {
    throw new ProviderFault({
      code: 'failed',
      message:
        'The Sprites API returned a Sprite without its id, name or status',
    });
  }

  return {
    id,
    name,
    status,
    labels,
    ...(organization && { organization }),
    ...(url && { url }),
    ...(createdAt && { createdAt: createdAt.toISOString() }),
  };
}
