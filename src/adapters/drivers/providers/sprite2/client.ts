import { ProviderFault } from '#kernel/provider-fault';

import { runCommand } from './command';
import { query, servicePath } from './requests';
import {
  parseLogs,
  parseServices,
  parseServiceStatus,
  wireService,
} from './service-wire';
import { killSession, openSession, runSession } from './session';
import { checkedToken, spritePath, spritesRequest } from './transport';

import {
  parseFileWritten,
  parseKeepAwake,
  parseNetworkPolicy,
  parseSprite,
  parseSpritePage,
  parseStarted,
  parseStopped,
  streamEvents,
  wireConfig,
} from './wire';

import type { ExecOutcome, ExecRequest } from './command';
import type {
  ExecSignal,
  SessionRequest,
  SessionRun,
  SpriteExecSession,
} from './exec';
import type {
  FileWrite,
  ServiceAction,
  SpriteCreateRequest,
  SpriteListFilter,
  SpriteStartOptions,
  SpriteStopOptions,
} from './requests';
import type {
  ServiceLogLine,
  SpriteServiceDefinition,
  SpriteServiceStatus,
} from './service-wire';
import type { SpritesRequest } from './transport';
import type {
  FileWritten,
  KeepAwakeLease,
  NetworkPolicy,
  SpriteConfig,
  SpriteRecord,
  SpriteStarted,
  SpriteStopped,
  UrlSettings,
} from './wire';

/** longest a lifecycle request may hold open: an image pull or disk repair takes minutes */
const LIFECYCLE_TIMEOUT_MS = 600_000;
/** the largest page the listing allows */
const PAGE_SIZE = 500;

/** the Sprites 2 REST and exec APIs, authenticated by one API token */
export class SpritesApi {
  readonly #token: string;

  /**
   * binds the client to a Sprites API token, refusing one a request header
   * cannot carry without quoting it
   * @param token credential every request is authorized with
   */
  constructor(token: string) {
    this.#token = checkedToken(token.trim());
  }

  /**
   * creates a Sprite and waits until it runs, or until it exists when
   * created without starting
   * @param request name, labels, URL settings, configuration and start choice
   * @returns the created Sprite
   */
  public async createSprite(
    request: SpriteCreateRequest,
  ): Promise<SpriteRecord> {
    return parseSprite(
      await this.#request({
        method: 'POST',
        path: '/sprites',
        body: {
          name: request.name,
          labels: request.labels,
          url_settings: request.urlSettings,
          config: request.config && wireConfig(request.config),
          start: request.start,
        },
        timeoutMs: LIFECYCLE_TIMEOUT_MS,
      }),
    );
  }

  /**
   * fetches one Sprite
   * @param name the Sprite to act on
   * @returns the Sprite as the API reports it
   */
  public async getSprite(name: string): Promise<SpriteRecord> {
    return parseSprite(
      await this.#request({ method: 'GET', path: spritePath(name) }),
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
    const required = filter.labels ?? [];
    const pages: SpriteRecord[][] = [];
    const visited = new Set<string | undefined>();
    // the next page's token, replaced by each page until the last
    let token: string | undefined;
    do {
      const page = parseSpritePage(
        await this.#request({
          method: 'GET',
          path: `/sprites${query({
            prefix: filter.prefix,
            max_results: PAGE_SIZE,
            continuation_token: token,
          })}`,
        }),
      );
      pages.push(page.sprites);
      token = page.next;
      if (visited.has(token)) {
        throw new ProviderFault({
          code: 'failed',
          message: 'The Sprites API repeated a page token in a listing',
        });
      }
      visited.add(token);
    } while (token !== undefined);

    return pages
      .flat()
      .filter((sprite) =>
        required.every((label) => sprite.labels.includes(label)),
      );
  }

  /**
   * destroys a Sprite and its filesystem
   * @param name the Sprite to act on
   */
  public async deleteSprite(name: string): Promise<void> {
    await this.#request({
      method: 'DELETE',
      path: spritePath(name),
      timeoutMs: LIFECYCLE_TIMEOUT_MS,
    });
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
    return parseSprite(
      await this.#request({
        method: 'PUT',
        path: spritePath(name),
        body: { labels },
      }),
    );
  }

  /**
   * changes who may reach a Sprite's URL, in a request of its own as the API
   * asks
   * @param name the Sprite to act on
   * @param settings URL authentication
   */
  public async updateUrlSettings(
    name: string,
    settings: UrlSettings,
  ): Promise<void> {
    await this.#request({
      method: 'PUT',
      path: spritePath(name),
      body: { url_settings: settings },
    });
  }

  /**
   * changes the settings a configuration names; resources and a larger disk
   * apply at the next cold start, and a disk never shrinks
   * @param name the Sprite to act on
   * @param config settings to change
   */
  public async updateConfig(name: string, config: SpriteConfig): Promise<void> {
    await this.#request({
      method: 'PUT',
      path: spritePath(name),
      body: { config: wireConfig(config) },
      timeoutMs: LIFECYCLE_TIMEOUT_MS,
    });
  }

  /**
   * starts a Sprite the fastest way it can, or from its files when cold
   * @param name the Sprite to act on
   * @param options whether to boot cold
   * @returns whether it resumed or booted
   */
  public async startSprite(
    name: string,
    options: SpriteStartOptions = {},
  ): Promise<SpriteStarted> {
    return parseStarted(
      streamEvents(
        await this.#request({
          method: 'POST',
          path: `${spritePath(name)}/start`,
          body: { cold: options.cold },
          timeoutMs: LIFECYCLE_TIMEOUT_MS,
        }),
      ),
    );
  }

  /**
   * stops a Sprite: warm by default, cold, or suspended
   * @param name the Sprite to act on
   * @param options cold flag or stop mode
   * @returns the stopped status
   */
  public async stopSprite(
    name: string,
    options: SpriteStopOptions = {},
  ): Promise<SpriteStopped> {
    return parseStopped(
      streamEvents(
        await this.#request({
          method: 'POST',
          path: `${spritePath(name)}/stop`,
          body: { cold: options.cold, mode: options.mode },
          timeoutMs: LIFECYCLE_TIMEOUT_MS,
        }),
      ),
    );
  }

  /**
   * writes one file, starting a stopped Sprite
   * @param name the Sprite to act on
   * @param file path, contents, mode and directory creation
   * @returns the written path, mode and size
   */
  public async writeFile(name: string, file: FileWrite): Promise<FileWritten> {
    return parseFileWritten(
      await this.#request({
        method: 'PUT',
        path: `${spritePath(name)}/fs/write${query({
          path: file.path,
          mode: file.mode,
          mkdirParents: file.mkdirParents,
        })}`,
        body:
          typeof file.content === 'string'
            ? new TextEncoder().encode(file.content)
            : file.content,
      }),
    );
  }

  /**
   * runs one command to completion through `POST /exec`
   * @param name the Sprite to act on
   * @param request program, arguments and timeout
   * @returns captured outcome
   */
  public async exec(name: string, request: ExecRequest): Promise<ExecOutcome> {
    return runCommand(this.#token, name, request);
  }

  /**
   * runs one command to completion through a WebSocket session, for a
   * command that needs input, environment, a directory or another account
   * @param name the Sprite to act on
   * @param request command, input and timeout
   * @returns captured outcome
   */
  public async execSession(
    name: string,
    request: SessionRun,
  ): Promise<ExecOutcome> {
    return runSession(this.#token, name, request);
  }

  /**
   * starts a streaming command through a WebSocket session
   * @param name the Sprite to act on
   * @param request command, environment, directory and account
   * @returns the running session
   */
  public spawn(name: string, request: SessionRequest): SpriteExecSession {
    return openSession(this.#token, name, request);
  }

  /**
   * signals an exec session, including one running from `POST /exec`
   * @param name the Sprite to act on
   * @param sessionId session identity
   * @param signal signal to send; the API defaults to TERM
   */
  public async killExec(
    name: string,
    sessionId: string,
    signal?: ExecSignal,
  ): Promise<void> {
    await killSession(this.#token, { sprite: name, sessionId, signal });
  }

  /**
   * reads every service definition
   * @param name the Sprite to act on
   * @returns definitions keyed by service name
   */
  public async listServices(
    name: string,
  ): Promise<Record<string, SpriteServiceDefinition>> {
    return parseServices(
      await this.#request({
        method: 'GET',
        path: `${spritePath(name)}/services`,
      }),
    );
  }

  /**
   * reads one service and its runtime state
   * @param name the Sprite to act on
   * @param service the service to act on
   * @returns the definition and runtime state
   */
  public async getService(
    name: string,
    service: string,
  ): Promise<SpriteServiceStatus> {
    return parseServiceStatus(
      await this.#request({ method: 'GET', path: servicePath(name, service) }),
    );
  }

  /**
   * creates or replaces one service definition, keeping the others
   * @param name the Sprite to act on
   * @param service the service to act on
   * @param definition desired definition
   */
  public async putService(
    name: string,
    service: string,
    definition: SpriteServiceDefinition,
  ): Promise<void> {
    await this.#request({
      method: 'PUT',
      path: servicePath(name, service),
      body: wireService(definition),
    });
  }

  /**
   * removes one service definition
   * @param name the Sprite to act on
   * @param service the service to act on
   */
  public async deleteService(name: string, service: string): Promise<void> {
    await this.#request({ method: 'DELETE', path: servicePath(name, service) });
  }

  /**
   * starts, stops or restarts a service on a running Sprite
   * @param name the Sprite to act on
   * @param service the service to act on
   * @param action start, stop or restart
   */
  public async controlService(
    name: string,
    service: string,
    action: ServiceAction,
  ): Promise<void> {
    await this.#request({
      method: 'POST',
      path: `${servicePath(name, service)}/${action}`,
    });
  }

  /**
   * reads the logged output of a service without following it
   * @param name the Sprite to act on
   * @param service the service to act on
   * @returns output lines in order
   */
  public async serviceLogs(
    name: string,
    service: string,
  ): Promise<ServiceLogLine[]> {
    return parseLogs(
      streamEvents(
        await this.#request({
          method: 'GET',
          path: `${servicePath(name, service)}/logs`,
        }),
      ),
    );
  }

  /**
   * reads the network policy without waking the Sprite
   * @param name the Sprite to act on
   * @returns the policy's rules
   */
  public async getNetworkPolicy(name: string): Promise<NetworkPolicy> {
    return parseNetworkPolicy(
      await this.#request({
        method: 'GET',
        path: `${spritePath(name)}/policy/network`,
      }),
    );
  }

  /**
   * reads the keep-awake lease
   * @param name the Sprite to act on
   * @returns the lease and idle policy
   */
  public async getKeepAwake(name: string): Promise<KeepAwakeLease> {
    return parseKeepAwake(
      await this.#request({
        method: 'GET',
        path: `${spritePath(name)}/keep-awake`,
      }),
    );
  }

  /**
   * sends one request with this client's token
   * @param request method, path, body and timeout
   * @returns the decoded reply
   */
  async #request(request: SpritesRequest): Promise<unknown> {
    return spritesRequest(this.#token, request);
  }
}
