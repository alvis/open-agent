import { WorkstationCreationFault } from '#domain/creation';
import { summarizeProfile } from '#domain/recorded';
import { initialStorageGb } from '#domain/storage';
import {
  cancellationReason,
  checkOperation,
  currentOperation,
  recoverOperation,
  runOperation,
} from '#kernel/operation';

import {
  MANAGED_LABEL,
  profileSummaryLabels,
  SCHEMA_LABEL,
} from '../sprite/labels';
import { SPRITE_MACHINE } from '../sprite/machines';

import { SPRITE2_CAPABILITIES } from './capabilities';
import { isSpriteAbsent } from './failures';

import type { CreationOutcome } from '#domain/creation';
import type { WorkstationProfile } from '#domain/profile';

import type { SpritesApi } from './client';
import type { SpriteRecord } from './wire';

/** one create request and the client issuing it */
interface CreateSpriteParams {
  /** authenticated Sprites 2 client */
  api: SpritesApi;
  /** requested Sprite name */
  name: string;
  /** validated profile whose summary is recorded and whose storage sizes the disk */
  profile: WorkstationProfile;
}

/**
 * creates one privately routed Sprite that suspends when idle, labelled with
 * ownership and profile summary and sized to the machine and requested disk
 * @param params client, requested name and profile
 * @returns created Sprite
 */
export async function createManagedSprite(
  params: CreateSpriteParams,
): Promise<SpriteRecord> {
  const { api, name, profile } = params;
  const operation = currentOperation();
  checkOperation(operation);
  operation?.identify({ name });
  let created: SpriteRecord | undefined;
  try {
    created = await api.createSprite({
      name,
      labels: [
        MANAGED_LABEL,
        SCHEMA_LABEL,
        ...profileSummaryLabels(summarizeProfile(profile)),
      ],
      urlSettings: { auth: 'sprite' },
      config: {
        autoIdle: 'suspend',
        maxCpus: SPRITE_MACHINE.cpus,
        maxRamGb: SPRITE_MACHINE.memoryGb,
        maxDiskGb: initialStorageGb(
          SPRITE2_CAPABILITIES.storage,
          profile.options,
        ),
      },
    });
    operation?.identify({ name: created.name, id: created.id });

    return created;
  } catch (error) {
    const cause = operation?.signal.aborted ? cancellationReason() : error;
    if (created) {
      throw creationFault({
        machine: created.name,
        machineId: created.id,
        outcome: 'retained',
        cause,
      });
    }
    throw await reconcileCreation(api, name, cause);
  }
}

/**
 * looks the requested name up again to report what a failed create left behind
 * @param api authenticated Sprites 2 client
 * @param name requested Sprite name
 * @param cause original create failure
 * @returns the reconciled creation failure
 */
async function reconcileCreation(
  api: SpritesApi,
  name: string,
  cause: unknown,
): Promise<WorkstationCreationFault> {
  let observed: SpriteRecord;
  try {
    observed = await recoverOperation(async () =>
      runOperation(async () => api.getSprite(name)),
    );
  } catch (lookupError) {
    return creationFault({
      machine: name,
      outcome: isSpriteAbsent(lookupError) ? 'absent' : 'unknown',
      cause,
    });
  }

  return creationFault({
    machine: name,
    machineId: observed.id,
    outcome:
      observed.labels.includes(MANAGED_LABEL) &&
      observed.labels.includes(SCHEMA_LABEL)
        ? 'retained'
        : 'unknown',
    cause,
  });
}

/**
 * describes one reconciled outcome with the Sprite diagnostics users see
 * @param params observed outcome, identity and original failure
 * @param params.machine requested or observed Sprite name
 * @param params.machineId immutable identity, when observed
 * @param params.outcome reconciled provider state
 * @param params.cause original create failure
 * @returns the creation failure
 */
function creationFault(params: {
  machine: string;
  machineId?: string;
  outcome: CreationOutcome;
  cause: unknown;
}): WorkstationCreationFault {
  const { machine, outcome } = params;
  const message =
    outcome === 'retained'
      ? `Sprite creation failed after ${machine} became visible; ` +
        'a managed resource was retained and setup is incomplete'
      : outcome === 'absent'
        ? `Sprite creation for ${machine} failed; provider lookup confirmed no Sprite with this name`
        : `Sprite creation for ${machine} failed with an unknown outcome; ` +
          'inspect provider state before retrying';

  return new WorkstationCreationFault({ ...params, message });
}
