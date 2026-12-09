import { EventEmitter } from 'node:events';
import { constants } from 'node:os';
import { PassThrough, Writable } from 'node:stream';

import { isRecord } from '#kernel/guards';
import { ProviderFault } from '#kernel/provider-fault';

import type { GuestProcess } from '#application/ports/guest-channel';

/** a signal an exec session can be sent */
export type ExecSignal = 'HUP' | 'INT' | 'QUIT' | 'KILL' | 'TERM';

/** one command started as a streaming WebSocket session without a terminal */
export interface SessionRequest {
  /** program and arguments */
  argv: readonly string[];
  /** environment variables; they travel in the upgrade URL's query, so never pass a secret here and send it on stdin instead */
  env?: Readonly<Record<string, string>>;
  /** working directory */
  dir?: string;
  /** account to run as */
  user?: string;
}

/** one session command run to completion with optional input */
export interface SessionRun extends SessionRequest {
  /** bytes written to standard input before it closes */
  stdin?: string | Uint8Array;
  /** how long the command may run before it is killed */
  timeoutMs?: number;
}

/** which session to signal */
export interface SessionKill {
  /** Sprite running the session */
  sprite: string;
  /** session identity from its `session_info` message */
  sessionId: string;
  /** signal to send; the API defaults to TERM */
  signal?: ExecSignal;
}

/** events an exec session reports */
interface SessionEvents {
  /** command exit with its status */
  exit: [code: number];
  /** transport failure, already provider-neutral */
  error: [error: unknown];
}

/** what a session is built from */
interface ExecSessionParams {
  /** the upgraded WebSocket */
  socket: WebSocket;
  /** Sprite running the session, for diagnostics */
  sprite: string;
  /** signals the session through the REST API */
  terminate: (sessionId: string, signal: ExecSignal) => Promise<void>;
  /**
   * reads the Sprite through the REST API, whose status explains a refused
   * upgrade the WebSocket itself reports only as a closed connection
   */
  probe: () => Promise<void>;
}

/** how one session ended */
type Settlement = { exit: number } | { error: unknown };

/** first byte of a frame the client sends: standard input */
const STDIN_STREAM = 0;
/** first byte of a frame the API sends: standard output */
const STDOUT_STREAM = 1;
/** first byte of a frame the API sends: standard error */
const STDERR_STREAM = 2;
/** first byte of the frame carrying the exit status in its second byte */
const EXIT_STREAM = 3;
/** the frame the client sends to close standard input */
const STDIN_END = 4;
/** how long a session may take to report its identity once requested */
const HANDSHAKE_TIMEOUT_MS = 30_000;
/** a shell reports a command a signal ended as this plus the signal number */
const SIGNAL_EXIT_BASE = 128;

/**
 * a Sprites 2 exec session over a WebSocket, presented as a provider-neutral
 * process. It settles exactly once. The API keeps a session running after its
 * socket closes, so kill signals it through the REST API, and still does after
 * a dropped connection failed the session
 */
export class SpriteExecSession
  extends EventEmitter<SessionEvents>
  implements GuestProcess
{
  public readonly stdin: Writable;
  public readonly stdout = new PassThrough();
  public readonly stderr = new PassThrough();
  readonly #socket: WebSocket;
  readonly #sprite: string;
  readonly #terminate: (sessionId: string, signal: ExecSignal) => Promise<void>;
  readonly #probe: () => Promise<void>;
  readonly #ready = Promise.withResolvers<string>();
  readonly #handshake: NodeJS.Timeout;
  #sessionId: string | undefined;
  #killSignal: ExecSignal | undefined;
  #settled = false;
  #exited = false;

  /**
   * relays the session's frames and buffers input until it reports its identity
   * @param params upgraded socket, Sprite name, the kill request and the probe
   */
  constructor(params: ExecSessionParams) {
    super();
    const { socket, sprite, terminate, probe } = params;
    this.#socket = socket;
    this.#sprite = sprite;
    this.#terminate = terminate;
    this.#probe = probe;
    // a session that never opens reports why through its error event instead
    this.#ready.promise.catch(() => undefined);
    socket.binaryType = 'arraybuffer';
    this.stdin = new Writable({
      write: (chunk: Buffer, _encoding, callback) => {
        this.#send(Buffer.concat([Buffer.of(STDIN_STREAM), chunk]), callback);
      },
      final: (callback) => {
        this.#send(Buffer.of(STDIN_END), callback);
      },
    });
    socket.addEventListener('message', (event) => this.#receive(event.data));
    socket.addEventListener('close', (event) => this.#closed(event.code));
    this.#handshake = setTimeout(() => {
      this.#settle({
        error: this.#fault('did not start in time', 'transient'),
      });
    }, HANDSHAKE_TIMEOUT_MS).unref();
  }

  /**
   * names the session once the API has reported it
   * @returns session identity, or undefined before it started
   */
  public get sessionId(): string | undefined {
    return this.#sessionId;
  }

  /**
   * signals the command once its session is known, then exits as a process
   * that signal ended only once the kill request succeeded; a failed kill
   * request is reported as an error. After a dropped connection failed the
   * session, it still signals the command that may be running
   * @param signal signal to send, TERM by default
   */
  public kill(signal: ExecSignal = 'TERM'): void {
    if (this.#killSignal || this.#exited) {
      return;
    }
    this.#killSignal = signal;
    this.stdin.destroy();
    if (this.#settled) {
      const sessionId = this.#sessionId;
      if (sessionId !== undefined) {
        // the session already reported its failure; this only ends the command
        this.#terminate(sessionId, signal).catch(() => undefined);
      }

      return;
    }
    this.#ready.promise
      .then(async (sessionId) => this.#terminate(sessionId, signal))
      .then(
        () => this.#settle({ exit: killedStatus(signal) }),
        (error: unknown) => this.#settle({ error }),
      );
  }

  /**
   * sends one frame once the session has started; input after the session
   * ended is discarded, as the session reports its own outcome
   * @param frame stream byte and content
   * @param callback completes the stream write
   */
  #send(frame: Buffer, callback: () => void): void {
    this.#ready.promise.then(
      () => {
        this.#socket.send(frame);
        callback();
      },
      () => callback(),
    );
  }

  /**
   * relays one message: text carries control messages, binary carries frames
   * @param data message content
   */
  #receive(data: unknown): void {
    if (typeof data === 'string') {
      this.#control(data);

      return;
    }
    const frame =
      data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array();
    const [stream, status] = frame;
    switch (stream) {
      case STDOUT_STREAM:
        writeOpen(this.stdout, frame.slice(1));
        break;
      case STDERR_STREAM:
        writeOpen(this.stderr, frame.slice(1));
        break;
      case EXIT_STREAM:
        this.#settle(
          status === undefined
            ? { error: this.#fault('reported an exit without a status') }
            : { exit: status },
        );
        break;
      default:
      // a stream this client does not read
    }
  }

  /**
   * acts on a control message: the session identity, or a terminal's exit
   * @param message text message
   */
  #control(message: string): void {
    const event = parseMessage(message);
    if (
      event?.type === 'session_info' &&
      typeof event.session_id === 'string'
    ) {
      clearTimeout(this.#handshake);
      this.#sessionId = event.session_id;
      this.#ready.resolve(event.session_id);
    } else if (event?.type === 'exit' && typeof event.exit_code === 'number') {
      this.#settle({ exit: event.exit_code });
    }
  }

  /**
   * acts on a closed socket: before the session started, the upgrade was
   * refused; with a kill in flight, the kill request reports the outcome;
   * otherwise the command may still be running remotely
   * @param code WebSocket close code
   */
  #closed(code: number): void {
    const sessionId = this.#sessionId;
    if (this.#settled || (sessionId !== undefined && this.#killSignal)) {
      return;
    }
    if (sessionId === undefined) {
      this.#refused(code);

      return;
    }
    this.#settle({
      error: this.#fault(
        `lost its connection (close code ${code}) before the command exited; the command may still be running as session ${sessionId}, and kill still signals it`,
      ),
    });
  }

  /**
   * explains a refused upgrade by reading the Sprite over REST, so a rejected
   * token or a missing Sprite fails as such rather than as a dropped connection
   * @param code WebSocket close code
   */
  #refused(code: number): void {
    clearTimeout(this.#handshake);
    this.#probe().then(
      () =>
        this.#settle({
          error: this.#fault(
            `refused the exec connection (close code ${code}) although the Sprite is reachable`,
          ),
        }),
      (error: unknown) => this.#settle({ error }),
    );
  }

  /**
   * reports the outcome once and releases the transport
   * @param settlement exit status or failure
   */
  #settle(settlement: Settlement): void {
    if (this.#settled) {
      return;
    }
    this.#settled = true;
    this.#exited = 'exit' in settlement;
    clearTimeout(this.#handshake);
    this.#ready.reject(this.#fault('ended'));
    this.stdout.end();
    this.stderr.end();
    this.stdin.destroy();
    this.#socket.close();
    if ('exit' in settlement) {
      this.emit('exit', settlement.exit);
    } else {
      this.emit('error', settlement.error);
    }
  }

  /**
   * describes a session failure in provider-neutral terms
   * @param reason what went wrong
   * @param code neutral failure class
   * @returns a provider fault
   */
  #fault(
    reason: string,
    code: 'failed' | 'transient' = 'failed',
  ): ProviderFault {
    return new ProviderFault({
      code,
      message: `The exec session on Sprite ${this.#sprite} ${reason}`,
    });
  }
}

/**
 * decodes a text message
 * @param message text message
 * @returns the decoded object, or undefined when it is not one
 */
function parseMessage(message: string): Record<string, unknown> | undefined {
  try {
    const event: unknown = JSON.parse(message);

    return isRecord(event) ? event : undefined;
  } catch {
    return undefined;
  }
}

/**
 * names the status a shell reports for a command a signal ended
 * @param signal the signal sent
 * @returns 128 plus the signal number
 */
function killedStatus(signal: ExecSignal): number {
  return SIGNAL_EXIT_BASE + constants.signals[`SIG${signal}`];
}

/**
 * writes to a stream only while it still accepts writes
 * @param stream output stream
 * @param chunk bytes to write
 */
function writeOpen(stream: PassThrough, chunk: Uint8Array): void {
  if (!stream.writableEnded) {
    stream.write(chunk);
  }
}
