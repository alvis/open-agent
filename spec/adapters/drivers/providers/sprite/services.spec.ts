import { afterEach, describe, expect, it, vi } from 'vitest';

import { SpritesApi } from '#adapters/drivers/providers/sprite/client';
import { SpritesApiFault } from '#adapters/drivers/providers/sprite/failures';
import { SpriteServiceControl } from '#adapters/drivers/providers/sprite/services';

import type { SpriteService } from '#adapters/drivers/providers/sprite/wire';
import type { ServiceDefinition } from '#domain/services';

const SUDO = ['/usr/bin/sudo', '-n', '-E', '--'];
const AGENT = ['/usr/sbin/runuser', '-u', 'agent', '--'];

const T3: ServiceDefinition = {
  name: 't3-code',
  command: '/opt/t3/bin/t3',
  arguments: ['serve'],
  account: 'agent',
  needs: ['open-agent-cron'],
  httpPort: 3773,
};
const CRON: ServiceDefinition = {
  name: 'open-agent-cron',
  command: '/usr/sbin/cron',
  arguments: ['-f'],
  account: 'root',
  needs: [],
};

/** a service definition as the SDK reads it, without its name and state */
type Definition = Omit<SpriteService, 'name' | 'state'>;

const [SUDO_CMD = '', ...SUDO_ARGS] = SUDO;
const T3_WIRE: Definition = {
  cmd: SUDO_CMD,
  args: [...SUDO_ARGS, ...AGENT, '/opt/t3/bin/t3', 'serve'],
  needs: ['open-agent-cron'],
};
const CRON_WIRE: Definition = {
  cmd: SUDO_CMD,
  args: [...SUDO_ARGS, '/usr/sbin/cron', '-f'],
  needs: [],
};
const OLD_WIRE: Definition = { cmd: '/old', args: [], needs: [] };
const HTTP_WIRE: Definition = { cmd: '', args: [], needs: [], httpPort: 8080 };
const URL_PROXY_WIRE: Definition = {
  cmd: '/bin/sh',
  args: ['/opt/open-agent/url-proxy.sh', '37730', '3773'],
  needs: [],
  httpPort: 37_730,
};

const RUNNING = { status: 'running' } as const;
const STOPPED = { status: 'stopped' } as const;

const FAULT = new SpritesApiFault({ code: 'failed', message: 'refused' });

/** a stubbed client and the control bound to Sprite box */
interface Harness {
  api: SpritesApi;
  control: SpriteServiceControl;
}

/**
 * builds a control over a client whose service calls are stubbed
 * @param services definitions the listing returns, by name
 * @param states state per service, running by default
 * @param restorableServices services the control may restore
 * @returns the client and the control
 */
function harness(
  services: Record<string, Definition>,
  states: Record<string, Partial<NonNullable<SpriteService['state']>>> = {},
  restorableServices: readonly string[] = ['t3-code'],
): Harness {
  const api = new SpritesApi('token');
  const held = (name: string): SpriteService => ({
    ...(services[name] ?? CRON_WIRE),
    name,
    state: { name, ...RUNNING, ...states[name] },
  });
  vi.spyOn(api, 'listServices').mockResolvedValue(
    Object.keys(services).map(held),
  );
  vi.spyOn(api, 'getService').mockImplementation(async (_sprite, name) =>
    held(name),
  );
  vi.spyOn(api, 'putService').mockResolvedValue();
  vi.spyOn(api, 'controlService').mockResolvedValue();
  vi.spyOn(api, 'deleteService').mockResolvedValue();
  vi.spyOn(api, 'exec').mockResolvedValue({
    exitCode: 0,
    stdout: '',
    stderr: '',
  });

  return {
    api,
    control: new SpriteServiceControl({
      api,
      sprite: 'box',
      restorableServices,
    }),
  };
}

/**
 * lists the service calls the control made, in order
 * @param api stubbed client
 * @returns each call as method and arguments after the Sprite
 */
function calls(api: SpritesApi): unknown[][] {
  const named = [
    ['put', api.putService],
    ['control', api.controlService],
    ['delete', api.deleteService],
  ] as const;

  return named
    .flatMap(([label, method]) =>
      vi.mocked(method).mock.calls.map((args, index) => ({
        order: vi.mocked(method).mock.invocationCallOrder[index] ?? 0,
        call: [label, ...(args as unknown[]).slice(1)],
      })),
    )
    .sort((left, right) => left.order - right.order)
    .map(({ call }) => call);
}

/**
 * tells whether the control woke the Sprite before a given call
 * @param api stubbed client
 * @param method the first call that needs the Sprite running
 * @returns true when a no-op exec ran before that call
 */
function wokeBefore(
  api: SpritesApi,
  method: (...args: never[]) => unknown,
): boolean {
  const [wake] = vi.mocked(api.exec).mock.invocationCallOrder;
  const [first] = vi.mocked(method).mock.invocationCallOrder;

  return (
    vi.mocked(api.exec).mock.calls[0]?.[1].argv.join(' ') === '/bin/true' &&
    wake !== undefined &&
    first !== undefined &&
    wake < first
  );
}

afterEach(() => {
  vi.useRealTimers();
});

describe('cl:SpriteServiceControl', () => {
  describe('mt:list', () => {
    it('should leave the state of a service on a sleeping Sprite unknown', async () => {
      const { control } = harness(
        { 'open-agent-cron': CRON_WIRE },
        { 'open-agent-cron': { ...STOPPED, error: 'vm_not_running' } },
      );

      expect(await control.list()).toEqual([
        { name: 'open-agent-cron', needs: [] },
      ]);
    });

    it('should list process services with their state and leave out endpoint-only services', async () => {
      const { control } = harness(
        { 'http': HTTP_WIRE, 't3-code': T3_WIRE, 'open-agent-cron': CRON_WIRE },
        {
          't3-code': { startedAt: '2026-12-09T00:00:00Z' },
          'open-agent-cron': { ...STOPPED, error: 'exit status 1' },
        },
      );

      expect(await control.list()).toEqual([
        {
          name: 't3-code',
          needs: ['open-agent-cron'],
          status: 'running',
          startedAt: '2026-12-09T00:00:00Z',
        },
        { name: 'open-agent-cron', needs: [], status: 'failed' },
      ]);
    });

    it('should leave out the URL service although it runs the URL proxy', async () => {
      const { control } = harness(
        { 'http': URL_PROXY_WIRE, 'open-agent-cron': CRON_WIRE },
        { 'http': RUNNING, 'open-agent-cron': RUNNING },
      );

      expect(await control.list()).toEqual([
        { name: 'open-agent-cron', needs: [], status: 'running' },
      ]);
    });

    it('should report a service without an error as stopped', async () => {
      const { control } = harness(
        { idle: { cmd: '/bin/true', args: [], needs: [] } },
        { idle: { ...STOPPED, error: '' } },
      );

      expect(await control.list()).toEqual([
        { name: 'idle', needs: [], status: 'stopped' },
      ]);
    });

    it('should leave the status of a service without a state unknown', async () => {
      const { api, control } = harness({});
      vi.mocked(api.listServices).mockResolvedValue([
        { ...CRON_WIRE, name: 'open-agent-cron' },
      ]);

      expect(await control.list()).toEqual([
        { name: 'open-agent-cron', needs: [] },
      ]);
    });
  });

  describe('mt:ensure', () => {
    it('should wake the Sprite before defining the service', async () => {
      const { api, control } = harness({});

      await control.ensure(CRON);

      expect(wokeBefore(api, api.listServices)).toBe(true);
    });

    it('should define a new service as a privileged process, which starts it, and wait for it', async () => {
      const { api, control } = harness({ http: HTTP_WIRE });

      await control.ensure(T3);

      expect(calls(api)).toEqual([['put', 't3-code', T3_WIRE]]);
      expect(api.getService).toHaveBeenCalledWith('box', 't3-code');
    });

    it('should put an unchanged service in place without detaching anything', async () => {
      const { api, control } = harness({
        'open-agent-cron': CRON_WIRE,
        't3-code': T3_WIRE,
      });

      await control.ensure(CRON);

      expect(calls(api)).toEqual([['put', 'open-agent-cron', CRON_WIRE]]);
    });

    it('should fail when the definition is refused', async () => {
      const { api, control } = harness({});
      vi.mocked(api.putService).mockRejectedValueOnce(FAULT);

      await expect(control.ensure(CRON)).rejects.toBe(FAULT);
    });

    it('should detach a restorable dependent around a replaced dependency and restore it', async () => {
      const { api, control } = harness({
        'open-agent-cron': OLD_WIRE,
        't3-code': T3_WIRE,
      });

      await control.ensure(CRON);

      expect(calls(api)).toEqual([
        ['control', 't3-code', 'stop'],
        ['delete', 't3-code'],
        ['control', 'open-agent-cron', 'stop'],
        ['delete', 'open-agent-cron'],
        ['put', 'open-agent-cron', CRON_WIRE],
        ['put', 't3-code', T3_WIRE],
      ]);
    });

    it('should replace a service whose dependencies changed', async () => {
      const { api, control } = harness({
        'open-agent-cron': CRON_WIRE,
      });

      await control.ensure({ ...CRON, needs: ['t3-code'] });

      expect(calls(api)).toEqual([
        ['control', 'open-agent-cron', 'stop'],
        ['delete', 'open-agent-cron'],
        ['put', 'open-agent-cron', { ...CRON_WIRE, needs: ['t3-code'] }],
      ]);
    });

    it('should remove a stopped service it replaces without stopping it', async () => {
      const { api, control } = harness({ 'open-agent-cron': OLD_WIRE });
      vi.mocked(api.getService).mockResolvedValueOnce({
        ...OLD_WIRE,
        name: 'open-agent-cron',
        state: { name: 'open-agent-cron', ...STOPPED },
      });

      await control.ensure(CRON);

      expect(calls(api)).toEqual([
        ['delete', 'open-agent-cron'],
        ['put', 'open-agent-cron', CRON_WIRE],
      ]);
    });

    it('should refuse to replace a dependency of an unmanaged service', async () => {
      const { api, control } = harness(
        {
          'open-agent-cron': OLD_WIRE,
          't3-code': T3_WIRE,
        },
        {},
        [],
      );

      await expect(control.ensure(CRON)).rejects.toMatchObject({
        code: 'CONFLICT',
        message:
          'Cannot replace open-agent-cron while an unmanaged service depends on it',
      });
      expect(calls(api)).toEqual([]);
    });

    it('should keep the replacement failure primary when restoring a dependent also fails', async () => {
      const { api, control } = harness({
        'open-agent-cron': OLD_WIRE,
        't3-code': T3_WIRE,
      });
      vi.mocked(api.putService).mockRejectedValue(FAULT);

      const failure = await control
        .ensure(CRON)
        .catch((error: unknown) => error);

      expect(failure).toBe(FAULT);
    });

    it('should report a dependent restoration failure when the replacement itself succeeded', async () => {
      const { api, control } = harness({
        'open-agent-cron': OLD_WIRE,
        't3-code': T3_WIRE,
      });
      vi.mocked(api.putService).mockImplementation(async (_sprite, name) => {
        if (name === 't3-code') {
          throw FAULT;
        }
      });

      await expect(control.ensure(CRON)).rejects.toBe(FAULT);
    });

    it('should fail when a started service never reports running', async () => {
      vi.useFakeTimers();
      const { control } = harness({}, { 'open-agent-cron': STOPPED });

      const ensured = control.ensure(CRON);
      const failure = expect(ensured).rejects.toMatchObject({
        code: 'PROVIDER',
        message: 'Sprite service open-agent-cron did not reach running state',
      });
      await vi.advanceTimersByTimeAsync(31_000);

      await failure;
    });
  });

  describe('mt:stop', () => {
    it('should wake the Sprite before stopping the service', async () => {
      const { api, control } = harness({});

      await control.stop('t3-code');

      expect(wokeBefore(api, api.controlService)).toBe(true);
    });

    it('should stop a service', async () => {
      const { api, control } = harness({});

      expect(await control.stop('t3-code')).toBe(true);
      expect(calls(api)).toEqual([['control', 't3-code', 'stop']]);
    });

    it('should report a stop the API reported failing in its stream', async () => {
      const { api, control } = harness({});
      vi.mocked(api.controlService).mockRejectedValue(FAULT);

      expect(await control.stop('t3-code')).toBe(false);
    });

    it('should fail when the stop request itself is refused', async () => {
      const { api, control } = harness({});
      const refused = new SpritesApiFault({
        code: 'not-found',
        message: 'missing',
        status: 404,
      });
      vi.mocked(api.controlService).mockRejectedValue(refused);

      await expect(control.stop('t3-code')).rejects.toBe(refused);
    });
  });

  describe('mt:restart', () => {
    it('should wake the Sprite before reading whether the service runs', async () => {
      const { api, control } = harness({ 't3-code': T3_WIRE });

      await control.restart('t3-code');

      expect(wokeBefore(api, api.listServices)).toBe(true);
    });

    it('should restart a running service and wait for it', async () => {
      const { api, control } = harness({ 't3-code': T3_WIRE });

      expect(await control.restart('t3-code')).toBe(true);
      expect(calls(api)).toEqual([['control', 't3-code', 'restart']]);
    });

    it('should leave a stopped service stopped', async () => {
      const { api, control } = harness(
        { 't3-code': T3_WIRE },
        { 't3-code': STOPPED },
      );

      expect(await control.restart('t3-code')).toBe(true);
      expect(calls(api)).toEqual([]);
    });

    it('should refuse to restart a service that does not exist', async () => {
      const { control } = harness({ http: HTTP_WIRE });

      await expect(control.restart('http')).rejects.toThrow(
        'There is no service http to restart',
      );
    });
  });

  describe('mt:remove', () => {
    it('should delete the service definition', async () => {
      const { api, control } = harness({});

      await control.remove('t3-code');

      expect(calls(api)).toEqual([['delete', 't3-code']]);
    });
  });
});
