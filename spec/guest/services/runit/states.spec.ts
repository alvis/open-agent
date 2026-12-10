import { execFile } from 'node:child_process';
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);

/** the runit library under test */
const LIBRARY = resolve(
  import.meta.dirname,
  '../../../../guest/services/runit/lib.sh',
);

/** the offset a TAI64 label adds to the Unix time: 2^62 + 10 */
const TAI64_OFFSET = 4_611_686_018_427_387_914n;

/** the moment runsv started the service, in seconds since the epoch */
const STARTED = 1_767_225_600;

/** one service as `sv status` reports it and as runsv records it */
interface Service {
  /** what `sv status` prints for the service */
  status: string;
  /** when runsv last started it, or no supervise/status to read */
  startedAt?: number;
}

/**
 * encodes runsv's 20-byte supervise/status: a TAI64N label of the start,
 * the pid little-endian and the paused, want, term and state flags
 * @param startedAt when the service started, in seconds since the epoch
 * @returns the file's bytes
 */
function encodeStatus(startedAt: number): Buffer {
  const status = Buffer.alloc(20);
  status.writeBigUInt64BE(TAI64_OFFSET + BigInt(startedAt), 0);
  status.writeUInt32LE(7, 12);
  status.write('u', 17);
  status[19] = 1;

  return status;
}

/**
 * lists the states of open-agent's services with `sv` standing in for runit's
 * @param services each service by name
 * @returns each state line the library printed, parsed
 */
async function listStates(
  services: Readonly<Record<string, Service>>,
): Promise<unknown[]> {
  await using directory = await mkdtempDisposable(
    join(tmpdir(), 'open-agent-runit-'),
  );
  for (const [name, { status, startedAt }] of Object.entries(services)) {
    const definition = join(directory.path, name);
    await mkdir(join(definition, 'supervise'), { recursive: true });
    await writeFile(
      join(definition, 'open-agent.json'),
      JSON.stringify({ name, needs: [] }),
    );
    await writeFile(join(definition, 'sv-status'), status);
    if (startedAt !== undefined) {
      await writeFile(
        join(definition, 'supervise/status'),
        encodeStatus(startedAt),
      );
    }
  }
  const program = `set -u
. '${LIBRARY}'
OA_SV_DEFINITIONS='${directory.path}'
sv() { cat "$2/sv-status"; }
oa_sv_states`;
  const { stdout } = await execFileAsync('sh', ['-c', program], {
    env: {
      PATH: process.env.PATH,
      OA_SESSION_PATH: '',
      OA_ACCOUNT_PATH: '',
      OA_SERVICE_STATE_DIRECTORY: '',
    },
  });

  return stdout
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as unknown);
}

describe('fn:oa_sv_states', () => {
  it('should report the same start for a running service however long sv says it has run', async () => {
    const first = await listStates({
      agent: {
        status: 'run: /etc/sv/agent: (pid 7) 45s; run: log: (pid 8) 45s',
        startedAt: STARTED,
      },
    });

    const second = await listStates({
      agent: {
        status: 'run: /etc/sv/agent: (pid 7) 46s; run: log: (pid 8) 46s',
        startedAt: STARTED,
      },
    });

    expect(first).toEqual([
      {
        name: 'agent',
        status: 'running',
        needs: [],
        startedAt: '2026-01-01T00:00:00Z',
      },
    ]);
    expect(second).toEqual(first);
  });

  it('should leave out the start of a running service whose supervise/status cannot be read', async () => {
    const states = await listStates({
      agent: { status: 'run: /etc/sv/agent: (pid 7) 45s' },
    });

    expect(states).toEqual([{ name: 'agent', status: 'running', needs: [] }]);
  });

  it('should report a service that is not running without a start', async () => {
    const states = await listStates({
      gateway: {
        status: 'down: /etc/sv/gateway: 1s, normally up, want up',
        startedAt: STARTED,
      },
      proxy: {
        status: 'finish: /etc/sv/proxy: (pid 9) 2s',
        startedAt: STARTED,
      },
      tunnel: { status: 'down: /etc/sv/tunnel: 5s', startedAt: STARTED },
    });

    expect(states).toEqual([
      { name: 'gateway', status: 'starting', needs: [] },
      { name: 'proxy', status: 'stopping', needs: [] },
      { name: 'tunnel', status: 'stopped', needs: [] },
    ]);
  });
});
