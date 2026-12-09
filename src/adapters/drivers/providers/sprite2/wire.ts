import { isRecord, isStringArray } from '#kernel/guards';
import { ProviderFault } from '#kernel/provider-fault';

/** what an idle Sprite does: warm-stop (`true`/`warm`), suspend, or stay running (`false`) */
export type AutoIdle = boolean | 'warm' | 'suspend';

/** one network policy rule, kept as the API reports it */
export type NetworkRule = Readonly<Record<string, unknown>>;

/** the resources and idle policy of a Sprite; every field is optional on update */
export interface SpriteConfig {
  /** what the Sprite does when idle; applies at the next cold start */
  autoIdle?: AutoIdle;
  /** how long an idle Sprite stays running, 10000 to 86400000 ms */
  idleTimeoutMs?: number;
  /** root filesystem in GiB, up to 1024; grows at the next cold start and never shrinks */
  maxDiskGb?: number;
  /** vCPUs, 1 to 16 */
  maxCpus?: number;
  /** memory in GiB */
  maxRamGb?: number;
}

/** who may open a Sprite's URL */
export interface UrlSettings {
  /** `sprite` requires a token; `public` answers anyone */
  auth: 'sprite' | 'public';
}

/** a Sprite, validated from the Sprites API */
export interface SpriteRecord {
  /** immutable Sprite identity */
  id: string;
  /** name within the organization, which is also its hostname */
  name: string;
  /** slug of the organization owning it, when the API reports one */
  organization?: string;
  /** runtime status: running, warm, suspended, cold, deleting or error */
  status: string;
  /** labels the Sprite carries */
  labels: readonly string[];
  /** the HTTP endpoint, when the API reports one */
  url?: string;
  /** Sprites generation running it, such as `sprites_2` */
  backend?: string;
  /** creation time as an ISO 8601 timestamp */
  createdAt?: string;
  /** resources and idle policy */
  config: SpriteConfig;
  /**
   * root filesystem in GiB the machine runs with, from `vm_snapshot`; it lags
   * a larger `config.maxDiskGb` until the next cold start, and is absent when
   * the API reports no snapshot
   */
  appliedDiskGb?: number;
}

/** one page of the Sprite listing */
export interface SpritePage {
  /** Sprites on this page */
  sprites: SpriteRecord[];
  /** token for the next page, absent on the last */
  next?: string;
}

/** how a start ended */
export interface SpriteStarted {
  /** true when the Sprite booted from its files, so earlier processes ended */
  booted: boolean;
  /** the status it started from, such as `suspended` */
  from?: string;
  /** why a suspended Sprite booted instead of resuming, when it did */
  reason?: string;
}

/** how a stop ended */
export interface SpriteStopped {
  /** `warm_stopped`, `suspended` or `stopped` */
  status: string;
  /** the stop mode the API applied */
  mode?: string;
  /** why a suspend could not keep memory, when it could not */
  reason?: string;
}

/** a file the API wrote */
export interface FileWritten {
  /** absolute path written */
  path: string;
  /** octal mode, such as `0644` */
  mode: string;
  /** bytes written */
  size: number;
}

/** a Sprite's network policy */
export interface NetworkPolicy {
  /** rules; none means the Sprite reaches the whole internet */
  rules: readonly NetworkRule[];
}

/** a Sprite's keep-awake lease and idle policy */
export interface KeepAwakeLease {
  /** whether the Sprite idles at all; the API reports true even for suspend, so it does not name the mode */
  autoIdle: boolean;
  /** how long it stays running once idle */
  idleTimeoutMs: number;
  /** when the lease ends in Unix milliseconds, absent when none is held */
  keepAwakeUntilMs?: number;
  /** the longest lease one request can take */
  maxKeepAwakeMs: number;
}

const AUTO_IDLE_MODES: readonly AutoIdle[] = [true, false, 'warm', 'suspend'];

/**
 * renders a configuration in the API's field names; absent fields are left
 * out, so an update changes only what it names
 * @param config resources and idle policy
 * @returns the wire configuration
 */
export function wireConfig(config: SpriteConfig): Record<string, unknown> {
  return {
    auto_idle: config.autoIdle,
    idle_timeout_ms: config.idleTimeoutMs,
    max_disk_gb: config.maxDiskGb,
    max_cpus: config.maxCpus,
    max_ram_gb: config.maxRamGb,
  };
}

/**
 * normalizes a reply into the events of a stream
 * @param reply decoded reply
 * @returns its events, one for a single JSON document, none for an empty reply
 */
export function streamEvents(reply: unknown): readonly unknown[] {
  return reply === undefined ? [] : [reply].flat();
}

/**
 * validates one Sprite
 * @param data untrusted response body
 * @returns the Sprite as the API reports it
 */
export function parseSprite(data: unknown): SpriteRecord {
  if (
    !isRecord(data) ||
    typeof data.id !== 'string' ||
    typeof data.name !== 'string' ||
    typeof data.status !== 'string'
  ) {
    throw malformed('Sprite');
  }

  return {
    id: data.id,
    name: data.name,
    organization: optionalString(data.organization),
    status: data.status,
    labels: isStringArray(data.labels) ? data.labels : [],
    url: optionalString(data.url),
    backend: optionalString(data.backend),
    createdAt: optionalString(data.created_at),
    config: parseConfig(data.config),
    appliedDiskGb: parseAppliedDiskGb(data.vm_snapshot),
  };
}

/**
 * reads the disk size a Sprite's machine runs with from its snapshot
 * @param data untrusted `vm_snapshot`
 * @returns `resources.max_disk_gb`, or undefined when unreadable
 */
function parseAppliedDiskGb(data: unknown): number | undefined {
  const resources = isRecord(data) ? data.resources : undefined;

  return isRecord(resources)
    ? optionalNumber(resources.max_disk_gb)
    : undefined;
}

/**
 * validates one page of the Sprite listing
 * @param data untrusted response body
 * @returns the Sprites and the token for the next page
 */
export function parseSpritePage(data: unknown): SpritePage {
  if (!isRecord(data) || !Array.isArray(data.sprites)) {
    throw malformed('Sprite listing');
  }

  return {
    sprites: data.sprites.map(parseSprite),
    next:
      data.has_more === true
        ? optionalString(data.next_continuation_token)
        : undefined,
  };
}

/**
 * reads how a start ended from its stream
 * @param events stream events
 * @returns whether it resumed or booted, and from what
 */
export function parseStarted(events: readonly unknown[]): SpriteStarted {
  const last = events.findLast(
    (event) =>
      isRecord(event) &&
      (event.type === 'vm' || event.type === 'sprite_resumed'),
  );
  if (!isRecord(last)) {
    throw malformed('start result');
  }

  return {
    booted: last.type === 'vm',
    from: optionalString(last.from),
    reason: optionalString(last.reason),
  };
}

/**
 * reads how a stop ended from its stream
 * @param events stream events
 * @returns the stopped status and mode
 */
export function parseStopped(events: readonly unknown[]): SpriteStopped {
  const last = events.findLast(
    (event) => isRecord(event) && event.type === 'sprite_stopped',
  );
  if (!isRecord(last) || typeof last.status !== 'string') {
    throw malformed('stop result');
  }

  return {
    status: last.status,
    mode: optionalString(last.mode),
    reason: optionalString(last.reason),
  };
}

/**
 * validates a file write result
 * @param data untrusted response body
 * @returns the written path, mode and size
 */
export function parseFileWritten(data: unknown): FileWritten {
  if (
    !isRecord(data) ||
    typeof data.path !== 'string' ||
    typeof data.mode !== 'string' ||
    typeof data.size !== 'number'
  ) {
    throw malformed('file write result');
  }

  return { path: data.path, mode: data.mode, size: data.size };
}

/**
 * validates a network policy
 * @param data untrusted response body
 * @returns the policy's rules
 */
export function parseNetworkPolicy(data: unknown): NetworkPolicy {
  if (
    !isRecord(data) ||
    !Array.isArray(data.rules) ||
    !data.rules.every(isRecord)
  ) {
    throw malformed('network policy');
  }

  return { rules: data.rules };
}

/**
 * validates a keep-awake lease
 * @param data untrusted response body
 * @returns the lease and idle policy
 */
export function parseKeepAwake(data: unknown): KeepAwakeLease {
  if (
    !isRecord(data) ||
    typeof data.auto_idle !== 'boolean' ||
    typeof data.idle_timeout_ms !== 'number' ||
    typeof data.max_keep_awake_ms !== 'number'
  ) {
    throw malformed('keep-awake lease');
  }

  return {
    autoIdle: data.auto_idle,
    idleTimeoutMs: data.idle_timeout_ms,
    keepAwakeUntilMs: optionalNumber(data.keep_awake_until_ms),
    maxKeepAwakeMs: data.max_keep_awake_ms,
  };
}

/**
 * reads the configuration fields a driver acts on
 * @param data untrusted configuration
 * @returns the configuration, with unreadable fields left out
 */
function parseConfig(data: unknown): SpriteConfig {
  const config = isRecord(data) ? data : {};

  return {
    autoIdle: oneOf(config.auto_idle, AUTO_IDLE_MODES),
    idleTimeoutMs: optionalNumber(config.idle_timeout_ms),
    maxDiskGb: optionalNumber(config.max_disk_gb),
    maxCpus: optionalNumber(config.max_cpus),
    maxRamGb: optionalNumber(config.max_ram_gb),
  };
}

/**
 * keeps a value only when it is one of the allowed ones
 * @param value untrusted value
 * @param allowed allowed values
 * @returns the value, or undefined when it is not allowed
 */
export function oneOf<T extends string | boolean>(
  value: unknown,
  allowed: readonly T[],
): T | undefined {
  return allowed.find((candidate) => candidate === value);
}

/**
 * keeps a value only when it is a string
 * @param value untrusted value
 * @returns the string, or undefined
 */
export function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * keeps a value only when it is a number
 * @param value untrusted value
 * @returns the number, or undefined
 */
export function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

/**
 * checks whether a value maps names to strings
 * @param value untrusted value
 * @returns true for a string record
 */
export function isStringRecord(
  value: unknown,
): value is Record<string, string> {
  return (
    isRecord(value) &&
    Object.values(value).every((entry) => typeof entry === 'string')
  );
}

/**
 * describes a response the API should not have sent
 * @param subject what was being read
 * @returns a provider fault
 */
export function malformed(subject: string): ProviderFault {
  return new ProviderFault({
    code: 'failed',
    message: `The Sprites API returned a malformed ${subject}`,
  });
}
