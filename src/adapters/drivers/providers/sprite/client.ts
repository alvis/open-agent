import { SpritesClient } from '@fly/sprites';

import { ProviderFault } from '#kernel/provider-fault';

import { readSprites, withDeadline, writeSprites } from './calls';
import { oneLine, SpritesApiFault } from './failures';
import { openSession, runSession } from './session';
import { toSpriteRecord } from './wire';

import type {
  NetworkPolicy,
  ServiceLogStream,
  ServiceRequest,
} from '@fly/sprites';

import type { GuestExecResult } from '#application/ports/guest-channel';

import type { SpriteExecSession } from './exec';
import type { SessionRequest, SessionRun } from './session';
import type {
  SpriteCreation,
  SpriteRecord,
  SpriteService,
  SpriteUpdate,
  UrlSettings,
} from './wire';

/** which Sprites a listing returns */
export interface SpriteListFilter {
  /** names starting with this, filtered by the API */
  prefix?: string;
  /** labels every returned Sprite carries; the API offers no such filter, so it is applied here */
  labels?: readonly string[];
}

/** a control action on a service */
export type ServiceAction = 'stop' | 'restart';

/** the largest page the listing allows */
const PAGE_SIZE = 500;
/** how long the API streams the output of a service it starts before it answers */
const SERVICE_WATCH = '1s';
/** longest a service change may stream; the SDK sets no limit of its own */
const SERVICE_TIMEOUT_MS = 60_000;
/** a token a header can carry: visible ASCII only, no spaces or line breaks */
const TOKEN_FORMAT = /^[\u{21}-\u{7E}]+$/u;

/**
 * the official Sprites SDK behind one API token: every call runs within the
 * current operation, fails in provider-neutral terms, and is checked where
 * the SDK passes on a refusal the API answered as a success
 */
export class SpritesApi {
  readonly #client: SpritesClient;

  /**
   * binds the client to a Sprites API token, refusing one a request header
   * cannot carry without quoting it
   * @param token credential every request is authorized with
   */
  constructor(token: string) {
    // the SDK otherwise reports the calling agent and CI system on every request
    process.env.SPRITES_CLIENT_SIGNALS ??= 'off';
    this.#client = new SpritesClient(checkedToken(token.trim()));
  }

  /**
   * creates a Sprite and waits until it runs
   * @param name name within the organization, which becomes its hostname
   * @param creation labels, URL settings, resources and idle policy
   * @returns the created Sprite
   */
  public async createSprite(
    name: string,
    creation: SpriteCreation,
  ): Promise<SpriteRecord> {
    return writeSprites(`create Sprite ${name}`, async () =>
      toSpriteRecord(await this.#client.createSprite(name, creation)),
    );
  }

  /**
   * fetches one Sprite
   * @param name the Sprite to act on
   * @returns the Sprite as the API reports it
   */
  public async getSprite(name: string): Promise<SpriteRecord> {
    return readSprites(`read Sprite ${name}`, async () =>
      toSpriteRecord(await this.#client.getSprite(name)),
    );
  }

  /**
   * lists every Sprite matching a filter, page by page; fails when the API
   * repeats a page token rather than paging forever
   * @param filter name prefix and required labels
   * @returns matching Sprites
   */
  public async listSprites(
    filter: SpriteListFilter = {},
  ): Promise<SpriteRecord[]> {
    const { prefix, labels = [] } = filter;
    const pages: SpriteRecord[][] = [];
    const visited = new Set<string>();
    // the next page's token, replaced by each page until the last
    let token: string | undefined;
    do {
      const page = await readSprites('list the Sprites', async () =>
        this.#client.listSprites({
          maxResults: PAGE_SIZE,
          ...(prefix !== undefined && { prefix }),
          ...(token !== undefined && { continuationToken: token }),
        }),
      );
      pages.push(page.sprites.map(toSpriteRecord));
      token = page.hasMore ? page.nextContinuationToken : undefined;
      if (token !== undefined && visited.has(token)) {
        throw new ProviderFault({
          code: 'failed',
          message: 'The Sprites API repeated a page token in a listing',
        });
      }
      visited.add(token ?? '');
    } while (token !== undefined);

    return pages
      .flat()
      .filter((sprite) =>
        labels.every((label) => sprite.labels.includes(label)),
      );
  }

  /**
   * destroys a Sprite and its filesystem
   * @param name the Sprite to act on
   */
  public async deleteSprite(name: string): Promise<void> {
    await writeSprites(`delete Sprite ${name}`, async () =>
      this.#client.deleteSprite(name),
    );
  }

  /**
   * replaces a Sprite's labels, in a request of their own as the API asks
   * @param name the Sprite to act on
   * @param labels every label the Sprite should carry
   * @returns the Sprite as the API reports it after the change
   */
  public async updateLabels(
    name: string,
    labels: readonly string[],
  ): Promise<SpriteRecord> {
    return writeSprites(`label Sprite ${name}`, async () =>
      toSpriteRecord(
        await this.#client.updateSprite(name, { labels: [...labels] }),
      ),
    );
  }

  /**
   * changes who may reach a Sprite's URL, in a request of its own as the API
   * asks
   * @param name the Sprite to act on
   * @param settings URL authentication
   * @throws {ProviderFault} when the Sprite does not report the setting back
   */
  public async updateUrlSettings(
    name: string,
    settings: UrlSettings,
  ): Promise<void> {
    await writeSprites(`set the URL access of Sprite ${name}`, async () => {
      const { urlSettings } = await this.#client.updateSprite(name, {
        urlSettings: { ...settings },
      });
      if (urlSettings?.auth !== settings.auth) {
        throw new ProviderFault({
          code: 'failed',
          message: `The Sprites API did not set the URL access of Sprite ${name} to ${settings.auth}`,
        });
      }
    });
  }

  /**
   * sets a larger disk, which applies at the next restart. The SDK sends no
   * update without a label or URL setting, so the current labels go along;
   * the API answers a refusal as a success that carries none of them
   * @param name the Sprite to act on
   * @param sizeGb size in whole GB, never below the size set before
   * @throws {ProviderFault} when the API refused the size
   */
  public async setDiskSize(name: string, sizeGb: number): Promise<void> {
    const { labels } = await this.getSprite(name);
    const update: SpriteUpdate = {
      labels: [...labels],
      config: { maxDiskGb: sizeGb },
    };
    await writeSprites(`set the disk size of Sprite ${name}`, async () => {
      const updated = await this.#client.updateSprite(name, update);
      if (labels.some((label) => !updated.labels.includes(label))) {
        throw new ProviderFault({
          code: 'failed',
          message: `The Sprites API refused to set the disk of Sprite ${name} to ${sizeGb} GB; a disk never shrinks, so an earlier growth that was not applied may have set a larger size, which --storage must then name`,
        });
      }
    });
  }

  /**
   * restarts a Sprite from its files, ending its processes and applying a
   * larger disk
   * @param name the Sprite to act on
   */
  public async restartSprite(name: string): Promise<void> {
    await writeSprites(`restart Sprite ${name}`, async () =>
      this.#client.restartSprite(name),
    );
  }

  /**
   * runs one command to its end, waking a sleeping Sprite
   * @param name the Sprite to act on
   * @param request command, environment, input and timeout
   * @returns captured outcome, a non-zero exit included
   */
  public async exec(
    name: string,
    request: SessionRun,
  ): Promise<GuestExecResult> {
    return runSession(this.#client.sprite(name), request);
  }

  /**
   * starts a streaming command, waking a sleeping Sprite
   * @param name the Sprite to act on
   * @param request command and environment
   * @returns the running session
   */
  public spawn(name: string, request: SessionRequest): SpriteExecSession {
    return openSession(this.#client.sprite(name), request);
  }

  /**
   * reads every service with its current state
   * @param name the Sprite to act on
   * @returns the services in the API's order
   */
  public async listServices(name: string): Promise<SpriteService[]> {
    return readSprites(`list the services of Sprite ${name}`, async () =>
      this.#client.sprite(name).listServices(),
    );
  }

  /**
   * reads one service and its current state
   * @param name the Sprite to act on
   * @param service the service to act on
   * @returns the definition and state
   */
  public async getService(
    name: string,
    service: string,
  ): Promise<SpriteService> {
    return readSprites(`read service ${service} of Sprite ${name}`, async () =>
      this.#client.sprite(name).getService(service),
    );
  }

  /**
   * creates or replaces one service and starts it, waking a sleeping Sprite;
   * one that already runs the same definition keeps running
   * @param name the Sprite to act on
   * @param service the service to act on
   * @param definition desired definition
   */
  public async putService(
    name: string,
    service: string,
    definition: ServiceRequest,
  ): Promise<void> {
    await this.#changeService(
      `define service ${service} of Sprite ${name}`,
      async () =>
        this.#client
          .sprite(name)
          .createService(service, definition, SERVICE_WATCH),
    );
  }

  /**
   * removes one service, stopping it
   * @param name the Sprite to act on
   * @param service the service to act on
   */
  public async deleteService(name: string, service: string): Promise<void> {
    await writeSprites(
      `remove service ${service} of Sprite ${name}`,
      async () => this.#client.sprite(name).deleteService(service),
    );
  }

  /**
   * stops or restarts a service on a running Sprite
   * @param name the Sprite to act on
   * @param service the service to act on
   * @param action stop or restart
   */
  public async controlService(
    name: string,
    service: string,
    action: ServiceAction,
  ): Promise<void> {
    const sprite = this.#client.sprite(name);
    await this.#changeService(
      `${action} service ${service} of Sprite ${name}`,
      async () =>
        action === 'stop'
          ? sprite.stopService(service)
          : sprite.restartService(service, SERVICE_WATCH),
    );
  }

  /**
   * reads the network policy without waking the Sprite
   * @param name the Sprite to act on
   * @returns the policy's rules; none means the Sprite reaches the whole internet
   * @throws {ProviderFault} when the reply carries no rules, so an unreadable policy is never taken for none
   */
  public async getNetworkPolicy(name: string): Promise<NetworkPolicy> {
    return readSprites(
      `read the network policy of Sprite ${name}`,
      async () => {
        const policy = await this.#client.sprite(name).getNetworkPolicy();
        if (!Array.isArray(policy.rules)) {
          throw new ProviderFault({
            code: 'failed',
            message: `The Sprites API returned a network policy of Sprite ${name} without its rules`,
          });
        }

        return policy;
      },
    );
  }

  /**
   * makes a service change and follows its events to their end, failing on
   * the first that reports an error, which the API sends in a reply it
   * already answered as a success
   * @param action what the change does, for the diagnostic
   * @param change the SDK call that starts it
   */
  async #changeService(
    action: string,
    change: () => Promise<ServiceLogStream>,
  ): Promise<void> {
    await writeSprites(action, async () => {
      let events: ServiceLogStream | undefined;
      const followed = async (): Promise<void> => {
        events = await change();
        await events.processAll(({ type, data }) => {
          if (type === 'error') {
            throw new SpritesApiFault({
              code: 'failed',
              message: `The Sprites API could not ${action}: ${oneLine(data ?? 'it gave no reason')}`,
            });
          }
        });
      };
      try {
        await withDeadline(
          followed(),
          SERVICE_TIMEOUT_MS,
          `The Sprites API did not ${action} within ${SERVICE_TIMEOUT_MS} ms; the change may have taken effect`,
        );
      } finally {
        events?.close();
      }
    });
  }
}

/**
 * accepts a token only when a request header can carry it, so a malformed
 * token never reaches an error message that would quote it
 * @param token Sprites API token
 * @returns the same token
 */
function checkedToken(token: string): string {
  if (!TOKEN_FORMAT.test(token)) {
    throw new ProviderFault({
      code: 'authentication',
      message:
        'The Sprites API token is empty or holds characters a request header cannot carry, such as spaces or line breaks',
    });
  }

  return token;
}
