import { ProviderFault } from '#kernel/provider-fault';

import { MANAGED_LABEL, readMetadataLabels } from '../sprite/labels';
import { SPRITE_MACHINE } from '../sprite/machines';

import type { WorkstationRecord } from '#domain/workstation';

import type { SpriteRecord } from './wire';

/**
 * projects a live Sprite onto the provider-neutral record; a missing
 * organization stays empty so core reports it rather than this projection
 * inventing one
 * @param sprite freshly fetched Sprite
 * @returns the workstation record
 */
export function toRecord(sprite: SpriteRecord): WorkstationRecord {
  // only the size the machine runs with; a configured size may not be applied
  const storageGb = sprite.appliedDiskGb;

  return {
    id: sprite.id,
    name: sprite.name,
    organization: sprite.organization ?? '',
    ...(sprite.createdAt && { createdAt: sprite.createdAt }),
    state: sprite.status,
    machine: SPRITE_MACHINE,
    ...(storageGb !== undefined && { storageGb }),
    ...(sprite.url && { url: sprite.url }),
    metadata: readMetadataLabels(sprite.labels),
  };
}

/**
 * tells whether a Sprite carries the ownership label
 * @param sprite observed Sprite
 * @returns true for an open-agent Sprite
 */
export function isManaged(sprite: SpriteRecord): boolean {
  return sprite.labels.includes(MANAGED_LABEL);
}

/**
 * rejects mutation of a Sprite open-agent does not own
 * @param sprite Sprite about to be changed
 */
export function assertManaged(sprite: SpriteRecord): void {
  if (!isManaged(sprite)) {
    throw new ProviderFault({
      code: 'ownership-mismatch',
      message: `Sprite ${sprite.name} is not managed by open-agent`,
    });
  }
}

/**
 * requires immutable identity, organization and ownership before inspection
 * or mutation
 * @param sprite freshly fetched Sprite
 * @param name requested name
 */
export function assertVerifiedWorkstation(
  sprite: SpriteRecord,
  name: string,
): void {
  if (!sprite.id || !sprite.organization || !isManaged(sprite)) {
    throw new ProviderFault({
      code: 'ownership-mismatch',
      message: `Sprite ${name} is not a verified open-agent workstation`,
    });
  }
}
