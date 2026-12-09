import {
  CommandFault,
  ensureError,
  retainRecoveryFailure,
} from '#kernel/faults';
import { recoverOperation } from '#kernel/operation';

import { SpritesApiFault } from './failures';
import { privilegedArguments, SUDO_PROGRAM } from './privilege';
import { isRunning, toServiceState, waitForService } from './service-state';
import { URL_SERVICE } from './url';

import type { ServiceRequest } from '@fly/sprites';

import type { GuestServiceControl } from '#application/ports/guest-channel';
import type { GuestServiceState, ServiceDefinition } from '#domain/services';

import type { SpritesApi } from './client';
import type { SpriteService } from './wire';

/** a command that does nothing, run to wake the Sprite */
const WAKE_ARGV = ['/bin/true'];

/** binds service control to one Sprite */
interface SpriteServiceControlParams {
  /** authenticated Sprites client */
  api: SpritesApi;
  /** the Sprite whose services are controlled */
  sprite: string;
  /** managed services that may be stopped and restored around a replacement */
  restorableServices: readonly string[];
}

/**
 * the Sprites service API behind the guest contract; only services that run
 * a process are managed, and never the `http` service, which serves the URL
 * as exposure defines it
 */
export class SpriteServiceControl implements GuestServiceControl {
  readonly #api: SpritesApi;
  readonly #sprite: string;
  readonly #restorable: readonly string[];

  /**
   * binds the control to one Sprite
   * @param params client, Sprite and the services it may restore
   */
  constructor(params: SpriteServiceControlParams) {
    this.#api = params.api;
    this.#sprite = params.sprite;
    this.#restorable = params.restorableServices;
  }

  /**
   * lists the process services with their current state
   * @returns each service's dependencies and state
   */
  public async list(): Promise<GuestServiceState[]> {
    return (await this.#processServices()).map(toServiceState);
  }

  /**
   * installs a service and waits for it to run, replacing a different
   * definition and restoring the managed services that depend on it
   * @param definition desired service
   */
  public async ensure(definition: ServiceDefinition): Promise<void> {
    await this.#wake();
    const { name } = definition;
    const desired = serviceDefinition(definition);
    const services = await this.#processServices();
    const existing = services.find((service) => service.name === name);
    const replacing =
      existing !== undefined && !isSameService(existing, desired);
    const dependents = replacing
      ? services.filter(({ needs }) => needs.includes(name))
      : [];
    // only a managed consumer core named may be detached and restored while
    // replacing a dependency
    if (dependents.some(({ name }) => !this.#restorable.includes(name))) {
      throw new CommandFault({
        code: 'CONFLICT',
        message: `Cannot replace ${name} while an unmanaged service depends on it`,
      });
    }
    let failure: Error | undefined;
    try {
      for (const dependent of dependents) {
        await this.#detach(dependent.name);
      }
      if (replacing) {
        await this.#detach(name);
      }
      await this.#start(name, desired);
    } catch (error) {
      failure = ensureError(error);
    }
    failure = await this.#restoreDependents(dependents, failure);
    if (failure) {
      throw failure;
    }
  }

  /**
   * stops a service
   * @param name which service to act on
   * @returns false when the API reported the stop failed
   */
  public async stop(name: string): Promise<boolean> {
    await this.#wake();
    try {
      await this.#api.controlService(this.#sprite, name, 'stop');
    } catch (error) {
      // a failure reported inside the stop's own stream, not a refused request
      if (error instanceof SpritesApiFault && error.status === undefined) {
        return false;
      }
      throw error;
    }

    return true;
  }

  /**
   * restarts a service that runs and waits for it to run again; a stopped
   * service is left stopped
   * @param name which service to act on
   * @returns true once the service is in its expected state
   */
  public async restart(name: string): Promise<boolean> {
    await this.#wake();
    const services = await this.#processServices();
    if (services.every((service) => service.name !== name)) {
      throw new Error(`There is no service ${name} to restart`);
    }
    if (!isRunning(await this.#api.getService(this.#sprite, name))) {
      return true;
    }
    await this.#api.controlService(this.#sprite, name, 'restart');
    await waitForService({ api: this.#api, sprite: this.#sprite, name });

    return true;
  }

  /**
   * removes a service definition
   * @param name which service to act on
   */
  public async remove(name: string): Promise<void> {
    await this.#api.deleteService(this.#sprite, name);
  }

  /**
   * wakes a sleeping Sprite, since service start, stop and restart need it
   * running; the exec API waits for the Sprite to wake before running anything
   */
  async #wake(): Promise<void> {
    await this.#api.exec(this.#sprite, { argv: WAKE_ARGV });
  }

  /**
   * lists the services that run a process, other than the URL's
   * @returns the services in listing order
   */
  async #processServices(): Promise<SpriteService[]> {
    const services = await this.#api.listServices(this.#sprite);

    return services.filter(({ name, cmd }) => name !== URL_SERVICE && cmd);
  }

  /**
   * defines a service, which starts it unless it already runs so, and waits
   * for it
   * @param name which service to act on
   * @param definition its definition
   */
  async #start(name: string, definition: ServiceRequest): Promise<void> {
    await this.#api.putService(this.#sprite, name, definition);
    await waitForService({ api: this.#api, sprite: this.#sprite, name });
  }

  /**
   * stops a running service and removes its definition
   * @param name which service to act on
   */
  async #detach(name: string): Promise<void> {
    if (isRunning(await this.#api.getService(this.#sprite, name))) {
      await this.#api.controlService(this.#sprite, name, 'stop');
    }
    await this.remove(name);
  }

  /**
   * restores each detached dependent outside a cancelled operation, keeping
   * the first failure primary
   * @param dependents detached services with their former definitions
   * @param primary failure of the replacement itself, if any
   * @returns the failure to report, if any
   */
  async #restoreDependents(
    dependents: readonly SpriteService[],
    primary?: Error,
  ): Promise<Error | undefined> {
    let failure = primary;
    for (const { name, state: _state, ...definition } of dependents) {
      try {
        await recoverOperation(async () => this.#start(name, definition));
      } catch (error) {
        failure = failure
          ? retainRecoveryFailure({
              primary: failure,
              step: `${name} service restoration`,
              failure: error,
            })
          : ensureError(error);
      }
    }

    return failure;
  }
}

/**
 * renders a neutral service as a privileged Sprites service; the Sprite URL
 * is routed by exposure, so no port is declared here
 * @param definition neutral service
 * @returns the Sprites definition
 */
function serviceDefinition(definition: ServiceDefinition): ServiceRequest {
  return {
    cmd: SUDO_PROGRAM,
    args: privilegedArguments(
      definition.account,
      definition.command,
      definition.arguments,
    ),
    needs: [...definition.needs],
  };
}

/**
 * tells whether an installed service runs the same command with the same dependencies
 * @param existing installed service
 * @param desired requested definition
 * @returns true when nothing would change
 */
function isSameService(
  existing: SpriteService,
  desired: ServiceRequest,
): boolean {
  return (
    JSON.stringify([existing.cmd, existing.args, existing.needs]) ===
    JSON.stringify([desired.cmd, desired.args, desired.needs])
  );
}
