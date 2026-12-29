import { SpritesApi } from '#adapters/drivers/providers/sprite/client';
import { isSpriteAbsent } from '#adapters/drivers/providers/sprite/failures';
import {
  MANAGED_LABEL,
  SCHEMA_LABEL,
} from '#adapters/drivers/providers/sprite/labels';
import { registry } from '#composition/registry';

import { assertOwnedWorkstation } from '../ownership';

import { guestOutput } from './output';

import type { MachineProvider, MachineProviderOptions } from '../providers';

/**
 * maximum time allowed for one guest check: a Sprite reads its root disk
 * slowly until its cache is warm, and a check walking a whole tree, such as a
 * `find` over `/usr`, can then take over a minute
 */
const GUEST_CHECK_TIMEOUT_MS = 180_000;

type SpriteDriver = ReturnType<
  (typeof registry.providers)['sprite']['authenticate']
>;

/**
 * adapts the Sprites API through the product's own SDK client, whose guest
 * channel reaches the Sprite as root, to the provider contract
 * @param options Sprites API key and redaction
 * @returns Sprites provider adapter
 */
export function createSpriteProvider(
  options: MachineProviderOptions,
): MachineProvider {
  const { token, redact } = options;
  const api = new SpritesApi(token);
  const driver = registry.providers.sprite.authenticate({
    credential: token,
    restorableServices: [],
  });
  const execute = async (name: string, script: string): Promise<string> => {
    const channel = await driver.openGuest(await driver.get(name));
    const result = await channel.exec({
      program: '/bin/sh',
      arguments: ['-c', script],
      timeoutMs: GUEST_CHECK_TIMEOUT_MS,
    });

    return guestOutput(result, redact);
  };

  return {
    ...spriteInventory(api),
    ...spriteState(api),
    execute,
    /**
     * reads the Sprite's labels and guest state paths
     * @param name exact workstation name
     * @returns provider identity and guest state paths
     */
    async inspectIdentity(name) {
      const { labels } = await api.getSprite(name);
      const listing = await execute(
        name,
        'find /opt /etc/cron.d /home/agent/.config /var/lock -mindepth 1 -maxdepth 1',
      );

      return {
        labels,
        requiredLabels: [MANAGED_LABEL, SCHEMA_LABEL],
        guestPaths: listing.split('\n').filter(Boolean),
        schedule: await execute(name, 'cat /etc/cron.d/open-agent'),
      };
    },
    snapshotServices: createServiceReader(api, driver, execute),
  };
}

/**
 * supplies Sprite listing, presence, and owned deletion
 * @param api Sprites client
 * @returns inventory operations
 */
function spriteInventory(
  api: SpritesApi,
): Pick<
  MachineProvider,
  'name' | 'listWorkstations' | 'hasWorkstation' | 'deleteWorkstation'
> {
  return {
    name: 'sprite',
    /**
     * lists Sprites whose names match the run's prefix
     * @param prefix run-scoped workstation name prefix
     * @returns matching workstation names
     */
    async listWorkstations(prefix) {
      const sprites = await api.listSprites({ prefix });

      return sprites
        .map((sprite) => sprite.name)
        .filter((name) => name.startsWith(prefix));
    },
    /**
     * checks whether the named Sprite still exists
     * @param name exact workstation name
     * @returns true when the provider finds the Sprite
     */
    async hasWorkstation(name) {
      return api.getSprite(name).then(
        (sprite) => sprite.name === name,
        (error: unknown) => {
          if (isSpriteAbsent(error)) {
            return false;
          }
          throw error;
        },
      );
    },
    /**
     * deletes an owned Sprite after validating its provider labels
     * @param name exact workstation name
     * @param scope run-scoped workstation name prefix
     * @returns when deletion completes
     */
    async deleteWorkstation(name, scope) {
      const sprite = await api.getSprite(name);
      assertOwnedWorkstation(
        { name: sprite.name, labels: sprite.labels },
        { name, scope, label: MANAGED_LABEL },
      );
      await api.deleteSprite(name);
    },
  };
}

/**
 * observes run state and public URL through the management API, which neither
 * wakes the Sprite nor keeps it awake, and the keep-awake lease on the Sprite
 * itself, which wakes it
 * @param api Sprites client
 * @returns state inspection operations
 */
function spriteState(
  api: SpritesApi,
): Pick<MachineProvider, 'readRunState' | 'readUrl' | 'readAwakeTask'> {
  return {
    /**
     * reads the Sprite's current status; the API reports no transition times
     * @param name exact workstation name
     * @returns provider status with no transition timestamps
     */
    async readRunState(name) {
      const { status } = await api.getSprite(name);

      return { status, lastRunningAt: undefined, lastWarmingAt: undefined };
    },
    /**
     * reads the Sprite's public URL
     * @param name exact workstation name
     * @returns public URL
     */
    async readUrl(name) {
      const { url } = await api.getSprite(name);
      if (!url) {
        throw new Error(`${name} has no public URL`);
      }

      return url;
    },
    /**
     * reads on the Sprite when its keep-awake lease ends, as the SDK does not
     * report it
     * @param name exact workstation name
     * @returns expiry timestamp while a lease is held
     */
    async readAwakeTask(name) {
      const { exitCode, stdout, stderr } = await api.exec(name, {
        argv: ['/.sprite/bin/sprite-env', 'keep-awake', 'status'],
        timeoutMs: GUEST_CHECK_TIMEOUT_MS,
      });
      if (exitCode !== 0) {
        throw new Error(`the lease of ${name} could not be read: ${stderr}`);
      }
      const { keep_awake_until_ms: until } = JSON.parse(stdout) as {
        keep_awake_until_ms: number | null;
      };

      return until !== null && until > Date.now()
        ? new Date(until).toISOString()
        : undefined;
    },
  };
}

/**
 * lists the processes the Sprite's init started directly, which is where it
 * starts every service, as `pid<TAB>start time<TAB>command line`; the start
 * time is UTC ISO 8601 to the second; a service is matched by its argv
 * joined with spaces, which holds while no service argument contains a space
 * and no two services share an argv
 */
const SERVICE_PROCESS_SCRIPT = String.raw`ps -eo pid=,ppid=,args= | while read -r pid ppid args; do
  test "$ppid" = 0 || continue
  started=$(date -u -d "$(ps -o lstart= -p "$pid")" +%Y-%m-%dT%H:%M:%SZ) || continue
  printf '%s\t%s\t%s\n' "$pid" "$started" "$args"
done`;

/** a process the Sprite's init started */
interface InitChild {
  /** its process id */
  pid: number;
  /** when it started, in UTC ISO 8601 */
  startedAt: string;
}

/**
 * reads supervised services with their process ids and start times; the
 * Sprites runtime reports neither, so each is the process the Sprite's init
 * runs with the service's exact command line
 * @param api Sprites client
 * @param driver authenticated Sprites driver
 * @param execute runs a script on the Sprite as root
 * @returns the service snapshot operation
 */
function createServiceReader(
  api: SpritesApi,
  driver: SpriteDriver,
  execute: MachineProvider['execute'],
): MachineProvider['snapshotServices'] {
  return async (name) => {
    const channel = await driver.openGuest(await driver.get(name));
    const services = await channel.services.list();
    const processes = parseInitChildren(
      await execute(name, SERVICE_PROCESS_SCRIPT),
    );

    return (
      await Promise.all(
        services.map(async (service) => {
          const { cmd, args } = await api.getService(name, service.name);
          const found = processes.get([cmd, ...args].join(' '));

          return {
            name: service.name,
            status: service.status ?? 'unknown',
            needs: [...service.needs],
            pid: found?.pid,
            startedAt: found?.startedAt,
          };
        }),
      )
    ).sort((a, b) => a.name.localeCompare(b.name));
  };
}

/**
 * indexes the init's children by command line
 * @param output lines the process script printed
 * @returns each process by its command line
 */
function parseInitChildren(output: string): Map<string, InitChild> {
  return new Map(
    output.split('\n').flatMap((line) => {
      const [pid, startedAt, ...args] = line.split('\t');

      return pid && startedAt && args.length > 0
        ? [[args.join('\t'), { pid: Number(pid), startedAt }] as const]
        : [];
    }),
  );
}
