import { CommandValidationError } from '#application/validation';
import { InteractionExit } from '#kernel/navigation';
import { publishStatus } from '#kernel/operation';

import type { CommandOptions } from '#application/contracts';
import type { Interaction } from '#application/ports/interaction';

/** what a change that restarts the machine needs to ask for consent */
export interface RestartConsentParams {
  /** what the change does and that it restarts the machine */
  warning: string;
  /** what --yes lets the run do without asking, such as `resize` */
  action: string;
  /** the yes-or-no question asked before the restart */
  question: string;
  /** parsed setup flags */
  options: Pick<CommandOptions, 'yes' | 'nonInteractive'>;
  /** optional inline prompts */
  interaction?: Interaction;
}

/**
 * warns that a change restarts the machine and requires consent to go on:
 * --yes gives it, a run without prompts is refused, and otherwise the user is
 * asked, declining by default
 * @param params warning, question, flags and prompts
 * @throws {CommandValidationError} when the run cannot ask and did not pass --yes
 * @throws {InteractionExit} when the user declines the restart
 */
export async function consentToRestart(
  params: RestartConsentParams,
): Promise<void> {
  const { warning, action, question, options, interaction } = params;
  publishStatus({ kind: 'warning', message: warning }, interaction);
  if (options.yes) {
    return;
  }
  if (!interaction || options.nonInteractive) {
    throw new CommandValidationError({
      message: `${warning}; pass --yes to ${action} without asking`,
    });
  }
  const accepted = await interaction.confirm({
    message: question,
    defaultAnswer: false,
  });
  if (!accepted) {
    throw new InteractionExit('cancel');
  }
}
