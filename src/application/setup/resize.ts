import { isSameMachine, pickMachine } from '#domain/machine-sizes';
import { CommandFault } from '#kernel/faults';

import { consentToRestart } from './restart-consent';

import type { CommandOptions } from '#application/contracts';
import type { SuppliedSelection } from '#application/input/selection/supplied';
import type { ProviderDriver } from '#application/ports/drivers';
import type { Interaction } from '#application/ports/interaction';
import type { MachineOffer } from '#domain/declarations';
import type { WorkstationProfile } from '#domain/profile';
import type { WorkstationRecord } from '#domain/workstation';

/** what a resize needs to decide and apply */
interface ResizeParams {
  /** authenticated provider hosting the workstation */
  provider: ProviderDriver;
  /** managed workstation selected for this run */
  workstation: WorkstationRecord;
  /** validated selection this run applies */
  profile: WorkstationProfile;
  /** values the run's flags and environment supply */
  supplied: SuppliedSelection;
  /** parsed setup flags */
  options: CommandOptions;
  /** optional inline prompts */
  interaction?: Interaction;
}

/**
 * moves the workstation to the smallest machine that meets the validated
 * minimums, but only when this run supplied a minimum: a run that supplies none
 * never changes the size. A provider that restarts the machine to resize it
 * is warned about first, and is not resized until the caller consents
 * @param params provider, workstation, validated selection and consent inputs
 * @returns the workstation as recorded after the resize, or unchanged when none applies
 */
export async function resizeWhenRequested(
  params: ResizeParams,
): Promise<WorkstationRecord> {
  const { provider, workstation, profile, supplied } = params;
  if (
    supplied.options.minCpus === undefined &&
    supplied.options.minMemoryGb === undefined
  ) {
    return workstation;
  }
  const offer = pickMachine(provider.machines, {
    cpus: profile.options.minCpus,
    memoryGb: profile.options.minMemoryGb,
  });
  if (!offer) {
    throw new CommandFault({
      code: 'INPUT',
      message: `${provider.displayName} offers no machine for ${profile.options.minCpus} CPUs and ${profile.options.minMemoryGb} GB`,
    });
  }
  if (isSameMachine(workstation.machine, offer)) {
    return workstation;
  }
  if (provider.capabilities.resizeRestarts) {
    await consentToRestart({
      warning: `Resizing ${workstation.name} to ${describeMachine(offer)} restarts the machine to take effect; running sessions and processes stop`,
      action: 'resize',
      question: `Restart ${workstation.name} to resize it to ${describeMachine(offer)}?`,
      options: params.options,
      interaction: params.interaction,
    });
  }

  return provider.resize(workstation, offer);
}

/**
 * names a machine size for messages
 * @param offer machine size
 * @returns the preset name, CPUs and memory
 */
function describeMachine(offer: MachineOffer): string {
  return `${offer.label} (${offer.cpus} CPUs, ${offer.memoryGb} GB)`;
}
