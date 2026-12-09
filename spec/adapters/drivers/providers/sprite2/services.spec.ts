import { afterEach, describe, expect, it, vi } from 'vitest';

import { SpritesApi } from '#adapters/drivers/providers/sprite2/client';
import { SpritesApiFault } from '#adapters/drivers/providers/sprite2/failures';
import { Sprite2ServiceControl } from '#adapters/drivers/providers/sprite2/services';

import type {
  SpriteServiceDefinition,
  SpriteServiceStatus,
} from '#adapters/drivers/providers/sprite2/service-wire';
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

const T3_WIRE: SpriteServiceDefinition = {
  process: { argv: [...SUDO, ...AGENT, '/opt/t3/bin/t3', 'serve'] },
  needs: ['open-agent-cron'],
};
const CRON_WIRE: SpriteServiceDefinition = {
  process: { argv: [...SUDO, '/usr/sbin/cron', '-f'] },
  needs: [],
};
const HTTP_WIRE: SpriteServiceDefinition = {
  endpoint: { port: 8080, protocol: 'http' },
};
const URL_PROXY_WIRE: SpriteServiceDefinition = {
  process: {
    argv: ['/bin/sh', '/opt/open-agent/url-proxy.sh', '37730', '3773'],
  },
  endpoint: { port: 37_730, protocol: 'http' },
};

const RUNNING = { running: true };
const STOPPED = { running: false };

const FAULT = new SpritesApiFault({ code: 'failed', message: 'refused' });

/** a stubbed client and the control bound to Sprite box */
interface Harness {
  api: SpritesApi;
  control: Sprite2ServiceControl;
}

/**
 * builds a control over a client whose service calls are stubbed
 * @param services definitions the listing returns
 * @param runtimes runtime per service the lookups return
 * @param restorableServices services the control may restore
 * @returns the client and the control
 */
function harness(
  services: Record<string, SpriteServiceDefinition>,
  runtimes: Record<string, Record<string, unknown>> = {},
  restorableServices: readonly string[] = ['t3-code'],
): Harness {
  const api = new SpritesApi('token');
  vi.spyOn(api, 'listServices').mockResolvedValue(services);
  vi.spyOn(api, 'getService').mockImplementation(
    async (_sprite, name): Promise<SpriteServiceStatus> => ({
      ...services[name],
      runtime: runtimes[name] ?? RUNNING,
    }),
  );
  vi.spyOn(api, 'putService').mockResolvedValue();
  vi.spyOn(api, 'controlService').mockResolvedValue();
  vi.spyOn(api, 'deleteService').mockResolvedValue();
  vi.spyOn(api, 'exec').mockResolvedValue({
    exitCode: 0,
    stdout: '',
    stderr: '',
    truncated: false,
  });

  return {
    api,
    control: new Sprite2ServiceControl({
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

describe('cl:Sprite2ServiceControl', () => {
  describe('mt:list', () => {
    it('should read a start time given in Unix milliseconds', async () => {
      const { control } = harness(
        { 'open-agent-cron': CRON_WIRE },
        { 'open-agent-cron': { running: true, started_at: 1_796_844_731_871 } },
      );

      expect(await control.list()).toEqual([
        {
          name: 'open-agent-cron',
          needs: [],
          status: 'running',
          startedAt: new Date(1_796_844_731_871).toISOString(),
        },
      ]);
    });

    it('should leave out a start time that is no valid time', async () => {
      const { control } = harness(
        { 'open-agent-cron': CRON_WIRE, 'idle': CRON_WIRE },
        {
          'open-agent-cron': { running: true, started_at: 1e300 },
          'idle': { running: true, started_at: true },
        },
      );

      expect(await control.list()).toEqual([
        { name: 'open-agent-cron', needs: [], status: 'running' },
        { name: 'idle', needs: [], status: 'running' },
      ]);
    });

    it('should leave the state of a service on a sleeping Sprite unknown', async () => {
      const { control } = harness(
        { 'open-agent-cron': CRON_WIRE },
        { 'open-agent-cron': { running: false, error: 'vm_not_running' } },
      );

      expect(await control.list()).toEqual([
        { name: 'open-agent-cron', needs: [] },
      ]);
    });

    it('should list process services with their runtime state and leave out endpoint-only services', async () => {
      const { control } = harness(
        { 'http': HTTP_WIRE, 't3-code': T3_WIRE, 'open-agent-cron': CRON_WIRE },
        {
          't3-code': { running: true, started_at: '2026-12-09T00:00:00Z' },
          'open-agent-cron': { running: false, error: 'exit status 1' },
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

    it('should report a service without a runtime error or dependencies as stopped', async () => {
      const { control } = harness(
        { idle: { process: { argv: ['/bin/true'] } } },
        { idle: { running: false, error: '' } },
      );

      expect(await control.list()).toEqual([
        { name: 'idle', needs: [], status: 'stopped' },
      ]);
    });
  });

  describe('mt:ensure', () => {
    it('should wake the Sprite before defining the service', async () => {
      const { api, control } = harness({});

      await control.ensure(CRON);

      expect(wokeBefore(api, api.listServices)).toBe(true);
    });

    it('should define a new service as a privileged process, start it and wait for it', async () => {
      const { api, control } = harness({ http: HTTP_WIRE });

      await control.ensure(T3);

      expect(calls(api)).toEqual([
        ['put', 't3-code', T3_WIRE],
        ['control', 't3-code', 'start'],
      ]);
      expect(api.getService).toHaveBeenCalledWith('box', 't3-code');
    });

    it('should start an unchanged service in place without detaching anything', async () => {
      const { api, control } = harness({
        'open-agent-cron': CRON_WIRE,
        't3-code': T3_WIRE,
      });

      await control.ensure(CRON);

      expect(calls(api)).toEqual([
        ['put', 'open-agent-cron', CRON_WIRE],
        ['control', 'open-agent-cron', 'start'],
      ]);
    });

    it('should accept a start the API refuses because the service already runs', async () => {
      const { api, control } = harness({});
      vi.mocked(api.controlService).mockRejectedValueOnce(
        new SpritesApiFault({
          code: 'conflict',
          message: 'running',
          status: 409,
          apiCode: 'already_running',
        }),
      );

      await expect(control.ensure(CRON)).resolves.toBeUndefined();
    });

    it('should fail when the start is refused for another reason', async () => {
      const { api, control } = harness({});
      vi.mocked(api.controlService).mockRejectedValueOnce(FAULT);

      await expect(control.ensure(CRON)).rejects.toBe(FAULT);
    });

    it('should fail when the start fails outside the API', async () => {
      const { api, control } = harness({});
      const broken = new Error('socket closed');
      vi.mocked(api.controlService).mockRejectedValueOnce(broken);

      await expect(control.ensure(CRON)).rejects.toBe(broken);
    });

    it('should detach a restorable dependent around a replaced dependency and restore it', async () => {
      const { api, control } = harness({
        'open-agent-cron': { ...CRON_WIRE, process: { argv: ['/old'] } },
        't3-code': T3_WIRE,
      });

      await control.ensure(CRON);

      expect(calls(api)).toEqual([
        ['control', 't3-code', 'stop'],
        ['delete', 't3-code'],
        ['control', 'open-agent-cron', 'stop'],
        ['delete', 'open-agent-cron'],
        ['put', 'open-agent-cron', CRON_WIRE],
        ['control', 'open-agent-cron', 'start'],
        ['put', 't3-code', T3_WIRE],
        ['control', 't3-code', 'start'],
      ]);
    });

    it('should replace a service whose dependencies changed', async () => {
      const { api, control } = harness({
        'open-agent-cron': { process: CRON_WIRE.process },
      });

      await control.ensure({ ...CRON, needs: ['t3-code'] });

      expect(calls(api)).toEqual([
        ['control', 'open-agent-cron', 'stop'],
        ['delete', 'open-agent-cron'],
        ['put', 'open-agent-cron', { ...CRON_WIRE, needs: ['t3-code'] }],
        ['control', 'open-agent-cron', 'start'],
      ]);
    });

    it('should remove a stopped service it replaces without stopping it', async () => {
      const { api, control } = harness({
        'open-agent-cron': { ...CRON_WIRE, process: { argv: ['/old'] } },
      });
      vi.mocked(api.getService).mockResolvedValueOnce({
        ...CRON_WIRE,
        runtime: STOPPED,
      });

      await control.ensure(CRON);

      expect(calls(api)).toEqual([
        ['delete', 'open-agent-cron'],
        ['put', 'open-agent-cron', CRON_WIRE],
        ['control', 'open-agent-cron', 'start'],
      ]);
    });

    it('should refuse to replace a dependency of an unmanaged service', async () => {
      const { api, control } = harness(
        {
          'open-agent-cron': { ...CRON_WIRE, process: { argv: ['/old'] } },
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
        'open-agent-cron': { ...CRON_WIRE, process: { argv: ['/old'] } },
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
        'open-agent-cron': { ...CRON_WIRE, process: { argv: ['/old'] } },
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
