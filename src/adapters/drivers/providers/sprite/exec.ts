import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';

import { ProviderFault } from '#kernel/provider-fault';

import type { Readable } from 'node:stream';

import type { SpriteCommand } from '@fly/sprites';

import type { GuestProcess } from '#application/ports/guest-channel';

/** a signal an exec session can be sent */
export type ExecSignal = 'KILL' | 'TERM';

/** events an exec session reports */
interface SessionEvents {
  /** command exit with its status */
  exit: [code: number];
  /** transport failure, already provider-neutral */
  error: [error: unknown];
}

/** what a session is built from */
interface ExecSessionParams {
  /** the command, already connecting */
  command: SpriteCommand;
  /** Sprite running the command, for diagnostics */
  sprite: string;
  /** ends the command without its connection, once that is lost */
  terminate: () => Promise<void>;
  /**
   * reads the Sprite, whose refusal explains a connection the SDK reports
   * only as closed
   */
  probe: () => Promise<unknown>;
}

/** how one session ended */
type Settlement = { exit: number } | { error: unknown };

/** how long a session may take to connect, waking the Sprite included */
const HANDSHAKE_TIMEOUT_MS = 30_000;
/** how long a signalled command may take to report its exit */
const KILL_GRACE_MS = 10_000;
/** the exit status the SDK reports when the connection closed without one */
const LOST_STATUS = -1;

/**
 * a Sprites SDK command, presented as a provider-neutral process. It settles
 * exactly once, holds input and signals back until the command is connected,
 * and never repeats an SDK connection error, which quotes the command line
 * and environment. The Sprite keeps a command running after its connection is
 * lost, so kill still ends it then
 */
export class SpriteExecSession
  extends EventEmitter<SessionEvents>
  implements GuestProcess
{
  public readonly stdin: Writable;
  public readonly stdout = new PassThrough();
  public readonly stderr = new PassThrough();
  readonly #command: SpriteCommand;
  readonly #sprite: string;
  readonly #terminate: () => Promise<void>;
  readonly #probe: () => Promise<unknown>;
  readonly #connected = Promise.withResolvers<void>();
  readonly #handshake: NodeJS.Timeout;
  #grace: NodeJS.Timeout | undefined;
  #isConnected = false;
  #isRefused = false;
  #killed = false;
  #settled: Settlement | undefined;

  /**
   * relays the command's streams and buffers input until it is connected
   * @param params the command, its Sprite, and how to end and explain it once its connection fails
   */
  constructor(params: ExecSessionParams) {
    super();
    const { command, sprite, terminate, probe } = params;
    this.#command = command;
    this.#sprite = sprite;
    this.#terminate = terminate;
    this.#probe = probe;
    // a session that never connects reports why through its error event instead
    this.#connected.promise.catch(() => undefined);
    this.stdin = new Writable({
      write: (chunk: Buffer, _encoding, callback) => {
        this.#relay(
          () => command.stdin.write(chunk, () => callback()),
          callback,
        );
      },
      final: (callback) => {
        this.#relay(() => command.stdin.end(() => callback()), callback);
      },
    });
    relayOutput(command.stdout, this.stdout);
    relayOutput(command.stderr, this.stderr);
    command.on('spawn', () => {
      clearTimeout(this.#handshake);
      this.#isConnected = true;
      this.#connected.resolve();
    });
    command.on('exit', (code: number) => {
      if (code === LOST_STATUS) {
        this.#disconnected();
      } else {
        this.#settle({ exit: code });
      }
    });
    // stays attached for good, as the SDK reports one failure more than once
    command.on('error', () => this.#disconnected());
    this.#handshake = setTimeout(() => {
      this.#settle({
        error: this.#fault('did not connect in time', 'transient'),
      });
    }, HANDSHAKE_TIMEOUT_MS).unref();
  }

  /**
   * signals the command once it is connected. KILL is also sent without the
   * connection, which may already be dead, and so is the end of any killed
   * command whose session fails: refused, lost, or silent past the grace
   * period. After a failure was reported, it still ends the command. Once the
   * operation closes, nothing further is sent, so ending a command whose
   * connection is dead or still opening at a cancellation is best effort
   * @param signal signal to send, TERM by default
   */
  public kill(signal: ExecSignal = 'TERM'): void {
    if (this.#killed || (this.#settled && 'exit' in this.#settled)) {
      return;
    }
    this.#killed = true;
    this.stdin.destroy();
    if (this.#settled) {
      this.#abandon();

      return;
    }
    this.#connected.promise.then(
      () => {
        // the exit may arrive between the kill and this callback
        if (this.#settled) {
          return;
        }
        this.#command.kill(signal);
        if (signal === 'KILL') {
          this.#abandon();
        }
        this.#grace = setTimeout(() => {
          this.#settle({ error: this.#fault(`did not end on ${signal}`) });
        }, KILL_GRACE_MS).unref();
      },
      () => undefined,
    );
  }

  /**
   * passes input on once the command is connected; input after the session
   * ended is discarded, as the session reports its own outcome
   * @param send writes to the command
   * @param discard completes the stream write without sending
   */
  #relay(send: () => void, discard: () => void): void {
    this.#connected.promise.then(
      () => (this.#settled ? discard() : send()),
      discard,
    );
  }

  /**
   * acts on a failed connection: one that never opened was refused, and the
   * loss of an open one leaves a command that may still be running
   */
  #disconnected(): void {
    if (this.#settled || this.#isRefused) {
      return;
    }
    if (this.#isConnected) {
      this.#settle({
        error: this.#fault(
          'lost its connection before the command exited; the command may still be running',
        ),
      });
    } else {
      this.#refused();
    }
  }

  /**
   * explains a refused connection by reading the Sprite, so a rejected token
   * or a missing Sprite fails as such rather than as a dropped connection
   */
  #refused(): void {
    this.#isRefused = true;
    clearTimeout(this.#handshake);
    this.#probe().then(
      () =>
        this.#settle({
          error: this.#fault(
            'was refused its connection although the Sprite is reachable',
          ),
        }),
      (error: unknown) => this.#settle({ error }),
    );
  }

  /** ends the command without its connection; the session reports its own outcome */
  #abandon(): void {
    this.#terminate().catch(() => undefined);
  }

  /**
   * reports the outcome and releases the connection; it runs once, as the SDK
   * reports one exit and every later failure is dropped before it
   * @param settlement exit status or failure
   */
  #settle(settlement: Settlement): void {
    this.#settled = settlement;
    clearTimeout(this.#handshake);
    clearTimeout(this.#grace);
    this.#connected.reject(this.#fault('ended'));
    this.stdin.destroy();
    // either way the SDK ends both outputs, which drain into this session's
    if ('exit' in settlement) {
      this.emit('exit', settlement.exit);

      return;
    }
    this.#command.close();
    if (this.#killed) {
      this.#abandon();
    }
    this.emit('error', settlement.error);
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
 * passes a command's output on as it arrives and ends with it. A pipe would
 * lose output still waiting in it: the SDK pushes frames that follow the exit
 * to a stream it already ended, which fails and discards that stream
 * @param source output of the SDK command
 * @param target output of the session
 */
function relayOutput(source: Readable, target: PassThrough): void {
  source.on('data', (chunk: Buffer) => target.write(chunk));
  for (const event of ['end', 'error']) {
    source.on(event, () => target.end());
  }
}
