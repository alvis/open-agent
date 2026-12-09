import { isRecord, isStringArray } from '#kernel/guards';

import {
  isStringRecord,
  malformed,
  oneOf,
  optionalNumber,
  optionalString,
} from './wire';

/** how a service restarts after its process ends */
export type ServiceRestart = 'always' | 'on-failure' | 'never';

/** whether a service should be running */
export type ServiceDesiredState = 'running' | 'stopped';

/** what a service runs: an argument vector or a shell line */
export interface ServiceProcess {
  /** program and arguments */
  argv?: readonly string[];
  /** a line run as `/bin/sh -lc` */
  shell?: string;
  /** working directory */
  cwd?: string;
  /** environment variables */
  env?: Readonly<Record<string, string>>;
}

/** where a service listens */
export interface ServiceEndpoint {
  /** TCP port */
  port: number;
  /** protocol spoken on the port */
  protocol?: 'http' | 'tcp';
}

/** a service definition as the Sprites 2 API stores it */
export interface SpriteServiceDefinition {
  /** what to run */
  process?: ServiceProcess;
  /** services to start first */
  needs?: readonly string[];
  /** restart policy; the API defaults to `always` */
  restart?: ServiceRestart;
  /** desired state; the API defaults to `running` */
  desiredState?: ServiceDesiredState;
  /** where it listens */
  endpoint?: ServiceEndpoint;
  /** what other agents read about it in discovery */
  description?: string;
  /** signal sent first on stop, such as `SIGTERM` */
  stopSignal?: string;
  /** time between the stop signal and SIGKILL */
  stopGraceMs?: number;
}

/** a service definition with its current runtime state */
export interface SpriteServiceStatus extends SpriteServiceDefinition {
  /**
   * the runtime state as the API reports it: whether it runs, its process and
   * its last error; the OpenAPI leaves its fields undeclared
   */
  runtime: Readonly<Record<string, unknown>>;
}

/** one line of service output */
export interface ServiceLogLine {
  /** the output text */
  data: string;
  /** the stream it came from, such as `stdout` */
  stream?: string;
  /** when it was written, in Unix milliseconds */
  atMs?: number;
}

const RESTART_POLICIES: readonly ServiceRestart[] = [
  'always',
  'on-failure',
  'never',
];
const DESIRED_STATES: readonly ServiceDesiredState[] = ['running', 'stopped'];
const PROTOCOLS: ReadonlyArray<NonNullable<ServiceEndpoint['protocol']>> = [
  'http',
  'tcp',
];

/**
 * renders a service definition in the API's field names
 * @param definition what the service runs and how
 * @returns the wire definition
 */
export function wireService(
  definition: SpriteServiceDefinition,
): Record<string, unknown> {
  const { process, endpoint } = definition;

  return {
    description: definition.description,
    desired_state: definition.desiredState,
    endpoint: endpoint && { port: endpoint.port, protocol: endpoint.protocol },
    needs: definition.needs,
    process: process && {
      argv: process.argv,
      shell: process.shell,
      cwd: process.cwd,
      env: process.env,
    },
    restart: definition.restart,
    stop_grace_ms: definition.stopGraceMs,
    stop_signal: definition.stopSignal,
  };
}

/**
 * validates the service map
 * @param data untrusted response body
 * @returns definitions keyed by service name
 */
export function parseServices(
  data: unknown,
): Record<string, SpriteServiceDefinition> {
  if (!isRecord(data) || !isRecord(data.data)) {
    throw malformed('service listing');
  }

  return Object.fromEntries(
    Object.entries(data.data).map(([name, entry]) => [
      name,
      parseService(entry),
    ]),
  );
}

/**
 * validates one service with its runtime state
 * @param data untrusted response body
 * @returns the definition and runtime state
 */
export function parseServiceStatus(data: unknown): SpriteServiceStatus {
  if (!isRecord(data) || !isRecord(data.data)) {
    throw malformed('service');
  }
  const { runtime } = data.data;

  return {
    ...parseService(data.data),
    runtime: isRecord(runtime) ? runtime : {},
  };
}

/**
 * keeps the output lines of a service log stream
 * @param events stream events
 * @returns the lines in order
 */
export function parseLogs(events: readonly unknown[]): ServiceLogLine[] {
  return events
    .map((event) => logLine(event))
    .filter((line) => line !== undefined);
}

/**
 * reads one service definition, treating null fields as absent
 * @param data untrusted service entry
 * @returns the definition
 */
function parseService(data: unknown): SpriteServiceDefinition {
  const entry = isRecord(data) ? data : {};
  const { process, endpoint } = entry;

  return {
    process: isRecord(process)
      ? {
          argv: isStringArray(process.argv) ? process.argv : undefined,
          shell: optionalString(process.shell),
          cwd: optionalString(process.cwd),
          env: isStringRecord(process.env) ? process.env : undefined,
        }
      : undefined,
    needs: isStringArray(entry.needs) ? entry.needs : undefined,
    restart: oneOf(entry.restart, RESTART_POLICIES),
    desiredState: oneOf(entry.desired_state, DESIRED_STATES),
    endpoint:
      isRecord(endpoint) && typeof endpoint.port === 'number'
        ? { port: endpoint.port, protocol: oneOf(endpoint.protocol, PROTOCOLS) }
        : undefined,
    description: optionalString(entry.description),
    stopSignal: optionalString(entry.stop_signal),
    stopGraceMs: optionalNumber(entry.stop_grace_ms),
  };
}

/**
 * reads one output line of a service log stream
 * @param event stream event
 * @returns the line, or undefined for any other event
 */
function logLine(event: unknown): ServiceLogLine | undefined {
  return isRecord(event) &&
    event.type === 'log' &&
    typeof event.data === 'string'
    ? {
        data: event.data,
        stream: optionalString(event.stream),
        atMs: optionalNumber(event.at_ms),
      }
    : undefined;
}
