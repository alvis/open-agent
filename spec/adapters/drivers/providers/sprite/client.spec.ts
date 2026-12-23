import { describe, expect, it, vi } from 'vitest';

import { SpritesApi } from '#adapters/drivers/providers/sprite/client';
import { isSpriteAbsent } from '#adapters/drivers/providers/sprite/failures';

/** one request the client sent */
interface SeenRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

const api = new SpritesApi(' token-1 \n');

/** a Sprite as the API reports it */
const BOX = {
  id: 'sprite-1',
  name: 'box',
  organization: 'acme',
  status: 'running',
  labels: ['open-agent'],
  url: 'https://box.sprites.app',
  backend: 'sprites_2',
  created_at: '2026-12-09T00:00:00Z',
  config: {
    auto_idle: 'suspend',
    idle_timeout_ms: 30_000,
    max_disk_gb: 100,
    max_cpus: 8,
    max_ram_gb: 4,
  },
};

/** the client's reading of {@link BOX} */
const BOX_RECORD = {
  id: 'sprite-1',
  name: 'box',
  organization: 'acme',
  status: 'running',
  labels: ['open-agent'],
  url: 'https://box.sprites.app',
  backend: 'sprites_2',
  createdAt: '2026-12-09T00:00:00Z',
  config: {
    autoIdle: 'suspend',
    idleTimeoutMs: 30_000,
    maxDiskGb: 100,
    maxCpus: 8,
    maxRamGb: 4,
  },
};

/**
 * answers with one JSON document
 * @param body response body
 * @param status HTTP status
 * @returns the response
 */
function reply(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

/**
 * answers with newline-delimited JSON events
 * @param events events in stream order
 * @returns a 200 NDJSON response
 */
function stream(...events: readonly unknown[]): Response {
  return new Response(
    events.map((event) => `${JSON.stringify(event)}\n`).join(''),
    { headers: { 'content-type': 'application/x-ndjson' } },
  );
}

/**
 * serves queued responses at the fetch boundary and records sent requests
 * @param responses responses in request order
 * @returns requests the client sent
 */
function stubReplies(responses: readonly Response[]): SeenRequest[] {
  const remaining = [...responses];
  const seen: SeenRequest[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn<(url: URL, init?: RequestInit) => Promise<Response>>(
      async (url, init) => {
        seen.push({
          method: init?.method ?? 'GET',
          path: `${url.pathname}${url.search}`,
          headers: Object.fromEntries(new Headers(init?.headers)),
          body:
            typeof init?.body === 'string'
              ? (JSON.parse(init.body) as unknown)
              : init?.body instanceof Uint8Array
                ? new TextDecoder().decode(init.body)
                : undefined,
        });

        return remaining.shift() ?? reply({ error: 'unexpected request' }, 400);
      },
    ),
  );

  return seen;
}

describe('cl:SpritesApi', () => {
  describe('constructor', () => {
    it('should refuse a token a request header cannot carry without quoting it', () => {
      const construct = (): SpritesApi => new SpritesApi('secret\npart');

      expect(construct).toThrow(
        expect.objectContaining({ code: 'authentication' }),
      );
      expect(construct).not.toThrow(/secret/u);
    });
  });

  describe('mt:createSprite', () => {
    it('should create a Sprite with its labels, URL settings and configuration', async () => {
      const seen = stubReplies([reply({ ...BOX, data: BOX }, 201)]);

      const created = await api.createSprite({
        name: 'box',
        labels: ['open-agent'],
        urlSettings: { auth: 'sprite' },
        config: { autoIdle: 'suspend', maxDiskGb: 100, maxCpus: 8 },
      });

      expect(created).toEqual(BOX_RECORD);
      expect(seen).toEqual([
        {
          method: 'POST',
          path: '/v1/sprites',
          headers: {
            'authorization': 'Bearer token-1',
            'content-type': 'application/json',
            'sprites-api-version': '2026-12-01',
          },
          body: {
            name: 'box',
            labels: ['open-agent'],
            url_settings: { auth: 'sprite' },
            config: { auto_idle: 'suspend', max_disk_gb: 100, max_cpus: 8 },
          },
        },
      ]);
    });

    it('should report a name another Sprite holds as a conflict', async () => {
      stubReplies([reply({ error: 'name taken' }, 409)]);

      await expect(api.createSprite({ name: 'box' })).rejects.toMatchObject({
        code: 'conflict',
      });
    });
  });

  describe('mt:getSprite', () => {
    it('should read a Sprite, leaving out what the API did not report', async () => {
      const seen = stubReplies([
        reply({ id: 'sprite-2', name: 'a b', status: 'cold', config: null }),
      ]);

      await expect(api.getSprite('a b')).resolves.toEqual({
        id: 'sprite-2',
        name: 'a b',
        status: 'cold',
        labels: [],
        config: {},
      });
      expect(seen.map(({ method, path }) => `${method} ${path}`)).toEqual([
        'GET /v1/sprites/a%20b',
      ]);
    });

    it.each([
      {
        label: 'the disk size the running machine has',
        snapshot: { resources: { max_disk_gb: 20 } },
        expected: 20,
      },
      {
        label: 'no disk size from an empty snapshot',
        snapshot: {},
        expected: undefined,
      },
      {
        label: 'no disk size from an unreadable snapshot',
        snapshot: 'x',
        expected: undefined,
      },
    ])('should read $label', async ({ snapshot, expected }) => {
      stubReplies([
        reply({
          ...BOX,
          config: { ...BOX.config, max_disk_gb: 30 },
          vm_snapshot: snapshot,
        }),
      ]);

      const sprite = await api.getSprite('box');

      expect({
        configured: sprite.config.maxDiskGb,
        applied: sprite.appliedDiskGb,
      }).toEqual({ configured: 30, applied: expected });
    });

    it('should report an absent Sprite so a caller can tell it apart', async () => {
      stubReplies([
        reply({ error: { code: 'not_found', message: 'gone' } }, 404),
      ]);

      const failure: unknown = await api
        .getSprite('gone')
        .catch((error) => error);

      expect(isSpriteAbsent(failure)).toBe(true);
    });
  });

  describe('mt:listSprites', () => {
    it('should page through every Sprite with a prefix, keeping those with every label', async () => {
      const seen = stubReplies([
        reply({
          sprites: [
            BOX,
            { ...BOX, id: 'sprite-3', name: 'oa-other', labels: [] },
          ],
          has_more: true,
          next_continuation_token: 'page-2',
        }),
        reply({
          sprites: [{ ...BOX, id: 'sprite-4', name: 'oa-last' }],
          has_more: false,
          next_continuation_token: null,
        }),
      ]);

      const sprites = await api.listSprites({
        prefix: 'oa-',
        labels: ['open-agent'],
      });

      expect(sprites.map(({ name }) => name)).toEqual(['box', 'oa-last']);
      expect(seen.map(({ path }) => path)).toEqual([
        '/v1/sprites?prefix=oa-&max_results=500',
        '/v1/sprites?prefix=oa-&max_results=500&continuation_token=page-2',
      ]);
    });

    it('should stop when the API repeats a page token instead of paging forever', async () => {
      const page = reply({
        sprites: [BOX],
        has_more: true,
        next_continuation_token: 'page-2',
      });
      const seen = stubReplies([page, page.clone(), page.clone()]);

      await expect(api.listSprites()).rejects.toMatchObject({
        code: 'failed',
        message: expect.stringContaining('repeated'),
      });
      expect(seen).toHaveLength(2);
    });

    it('should list every Sprite when no filter is given', async () => {
      stubReplies([reply({ sprites: [BOX], has_more: false })]);

      await expect(api.listSprites()).resolves.toEqual([BOX_RECORD]);
    });
  });

  describe('mt:deleteSprite', () => {
    it('should delete a Sprite', async () => {
      const seen = stubReplies([new Response(null, { status: 204 })]);

      await api.deleteSprite('box');

      expect(seen.map(({ method, path }) => `${method} ${path}`)).toEqual([
        'DELETE /v1/sprites/box',
      ]);
    });
  });

  describe('mt:updateLabels', () => {
    it('should replace the labels in a request of their own and read the Sprite back', async () => {
      const seen = stubReplies([
        reply({ ...BOX, labels: ['open-agent', 'x'] }),
      ]);

      await expect(
        api.updateLabels('box', ['open-agent', 'x']),
      ).resolves.toEqual({ ...BOX_RECORD, labels: ['open-agent', 'x'] });
      expect(
        seen.map(({ method, path, body }) => ({ method, path, body })),
      ).toEqual([
        {
          method: 'PUT',
          path: '/v1/sprites/box',
          body: { labels: ['open-agent', 'x'] },
        },
      ]);
    });
  });

  describe('mt:updateUrlSettings', () => {
    it('should send the URL settings in a request of their own', async () => {
      const seen = stubReplies([reply(BOX)]);

      await api.updateUrlSettings('box', { auth: 'public' });

      expect(
        seen.map(({ method, path, body }) => ({ method, path, body })),
      ).toEqual([
        {
          method: 'PUT',
          path: '/v1/sprites/box',
          body: { url_settings: { auth: 'public' } },
        },
      ]);
    });
  });

  describe('mt:updateConfig', () => {
    it('should change only the settings it names', async () => {
      const seen = stubReplies([
        stream({ type: 'sprite', name: 'box', status: 'running' }),
      ]);

      await api.updateConfig('box', { maxDiskGb: 30 });

      expect(seen.map(({ method, body }) => ({ method, body }))).toEqual([
        { method: 'PUT', body: { config: { max_disk_gb: 30 } } },
      ]);
    });

    it('should fail when the stream reports an error despite answering 200', async () => {
      stubReplies([
        stream({
          type: 'error',
          error: { code: 'disk_size_cannot_shrink', message: 'no shrink' },
        }),
      ]);

      await expect(
        api.updateConfig('box', { maxDiskGb: 10 }),
      ).rejects.toMatchObject({
        code: 'failed',
        apiCode: 'disk_size_cannot_shrink',
      });
    });
  });

  describe('mt:startSprite', () => {
    it('should report a cold boot from the files', async () => {
      const seen = stubReplies([
        stream(
          { type: 'sprite_status', accepted: 'start' },
          { type: 'vm', from: 'suspended', reason: 'disk_changed' },
        ),
      ]);

      await expect(api.startSprite('box', { cold: true })).resolves.toEqual({
        booted: true,
        from: 'suspended',
        reason: 'disk_changed',
      });
      expect(seen.map(({ path, body }) => ({ path, body }))).toEqual([
        { path: '/v1/sprites/box/start', body: { cold: true } },
      ]);
    });

    it('should report a Sprite that carried on where it was', async () => {
      stubReplies([stream({ type: 'sprite_resumed', from: 'warm_stopped' })]);

      await expect(api.startSprite('box')).resolves.toEqual({
        booted: false,
        from: 'warm_stopped',
      });
    });

    it('should fail when the stream ends without saying how it started', async () => {
      stubReplies([stream({ type: 'sprite_status', status: 'booting' })]);

      await expect(api.startSprite('box')).rejects.toMatchObject({
        code: 'failed',
      });
    });
  });

  describe('mt:stopSprite', () => {
    it('should suspend a Sprite and report the outcome', async () => {
      const seen = stubReplies([
        stream({
          type: 'sprite_stopped',
          status: 'stopped',
          mode: 'warm',
          reason: 'network_policy',
        }),
      ]);

      await expect(api.stopSprite('box', { mode: 'suspend' })).resolves.toEqual(
        {
          status: 'stopped',
          mode: 'warm',
          reason: 'network_policy',
        },
      );
      expect(seen.map(({ body }) => body)).toEqual([{ mode: 'suspend' }]);
    });

    it('should fail when the stream ends without a stopped status', async () => {
      stubReplies([stream({ type: 'sprite_stopped' })]);

      await expect(api.stopSprite('box')).rejects.toMatchObject({
        code: 'failed',
      });
    });
  });

  describe('mt:writeFile', () => {
    it('should send text as the file bytes', async () => {
      const seen = stubReplies([
        reply({ path: '/etc/a b', mode: '0600', size: 5 }),
      ]);

      await expect(
        api.writeFile('box', {
          path: '/etc/a b',
          content: 'hello',
          mode: '0600',
          mkdirParents: false,
        }),
      ).resolves.toEqual({ path: '/etc/a b', mode: '0600', size: 5 });
      expect(seen).toEqual([
        expect.objectContaining({
          method: 'PUT',
          path: '/v1/sprites/box/fs/write?path=%2Fetc%2Fa+b&mode=0600&mkdirParents=false',
          body: 'hello',
        }),
      ]);
    });

    it('should send bytes unchanged', async () => {
      const seen = stubReplies([reply({ path: '/a', mode: '0644', size: 2 })]);

      await api.writeFile('box', {
        path: '/a',
        content: new TextEncoder().encode('hi'),
      });

      expect(seen.map(({ path, body }) => ({ path, body }))).toEqual([
        { path: '/v1/sprites/box/fs/write?path=%2Fa', body: 'hi' },
      ]);
    });
  });

  describe('mt:killExec', () => {
    it('should signal an exec session by its identity', async () => {
      const seen = stubReplies([reply({ type: 'complete', signal: 'KILL' })]);

      await api.killExec('box', 'session/1', 'KILL');

      expect(
        seen.map(({ method, path, body }) => ({ method, path, body })),
      ).toEqual([
        {
          method: 'POST',
          path: '/v1/sprites/box/exec/session%2F1/kill',
          body: { signal: 'KILL' },
        },
      ]);
    });
  });

  describe('services', () => {
    it('should read every service definition, treating null fields as absent', async () => {
      stubReplies([
        reply({
          data: {
            web: {
              process: {
                argv: ['/bin/web'],
                cwd: '/srv',
                env: { PORT: '8080' },
                shell: null,
              },
              needs: ['db'],
              restart: 'on-failure',
              desired_state: 'stopped',
              endpoint: { port: 8080, protocol: 'http' },
              description: 'web server',
              stop_signal: 'SIGINT',
              stop_grace_ms: 5000,
            },
            db: {
              process: { shell: 'db --serve', env: { BAD: 1 } },
              restart: 'sometimes',
              endpoint: { protocol: 'tcp' },
            },
            odd: null,
          },
        }),
      ]);

      await expect(api.listServices('box')).resolves.toEqual({
        web: {
          process: { argv: ['/bin/web'], cwd: '/srv', env: { PORT: '8080' } },
          needs: ['db'],
          restart: 'on-failure',
          desiredState: 'stopped',
          endpoint: { port: 8080, protocol: 'http' },
          description: 'web server',
          stopSignal: 'SIGINT',
          stopGraceMs: 5000,
        },
        db: { process: { shell: 'db --serve' } },
        odd: {},
      });
    });

    it('should read one service with its runtime state', async () => {
      const seen = stubReplies([
        reply({
          data: {
            process: { argv: ['/bin/web'] },
            runtime: { running: true, pid: 42 },
          },
        }),
        reply({ data: { process: null } }),
      ]);

      await expect(api.getService('box', 'web')).resolves.toEqual({
        process: { argv: ['/bin/web'] },
        runtime: { running: true, pid: 42 },
      });
      await expect(api.getService('box', 'web')).resolves.toEqual({
        runtime: {},
      });
      expect(seen[0]?.path).toBe('/v1/sprites/box/services/web');
    });

    it('should register a definition in the API field names', async () => {
      const seen = stubReplies([stream({ type: 'sprite', name: 'box' })]);

      await api.putService('box', 'web', {
        process: { argv: ['/bin/web'], env: { PORT: '8080' } },
        needs: ['db'],
        restart: 'always',
        desiredState: 'running',
        endpoint: { port: 8080, protocol: 'http' },
        stopSignal: 'SIGTERM',
        stopGraceMs: 10_000,
      });

      expect(
        seen.map(({ method, path, body }) => ({ method, path, body })),
      ).toEqual([
        {
          method: 'PUT',
          path: '/v1/sprites/box/services/web',
          body: {
            process: { argv: ['/bin/web'], env: { PORT: '8080' } },
            needs: ['db'],
            restart: 'always',
            desired_state: 'running',
            endpoint: { port: 8080, protocol: 'http' },
            stop_signal: 'SIGTERM',
            stop_grace_ms: 10_000,
          },
        },
      ]);
    });

    it('should remove and control services', async () => {
      const seen = stubReplies([
        new Response(null, { status: 204 }),
        stream({ type: 'service', action: 'start', name: 'web' }),
        stream({ type: 'service', action: 'stop', name: 'web' }),
        stream({ type: 'service', action: 'restart', name: 'web' }),
      ]);

      await api.deleteService('box', 'web');
      await api.controlService('box', 'web', 'start');
      await api.controlService('box', 'web', 'stop');
      await api.controlService('box', 'web', 'restart');

      expect(seen.map(({ method, path }) => `${method} ${path}`)).toEqual([
        'DELETE /v1/sprites/box/services/web',
        'POST /v1/sprites/box/services/web/start',
        'POST /v1/sprites/box/services/web/stop',
        'POST /v1/sprites/box/services/web/restart',
      ]);
    });

    it('should fail a control action the service reports as failed', async () => {
      stubReplies([
        stream({
          type: 'error',
          error: { code: 'vm_not_running', message: 'not running' },
        }),
      ]);

      await expect(
        api.controlService('box', 'web', 'restart'),
      ).rejects.toMatchObject({ code: 'failed', apiCode: 'vm_not_running' });
    });

    it('should read the logged output lines of a service', async () => {
      stubReplies([
        stream(
          { type: 'logs_status', status: 'following' },
          { type: 'log', data: 'ready\n', stream: 'stdout', at_ms: 1 },
          { type: 'log', data: 'odd' },
          { type: 'log', data: 2 },
          { type: 'logs_status', status: 'complete' },
        ),
      ]);

      await expect(api.serviceLogs('box', 'web')).resolves.toEqual([
        { data: 'ready\n', stream: 'stdout', atMs: 1 },
        { data: 'odd' },
      ]);
    });

    it('should read no lines from an empty log', async () => {
      stubReplies([new Response('')]);

      await expect(api.serviceLogs('box', 'web')).resolves.toEqual([]);
    });
  });

  describe('mt:getNetworkPolicy', () => {
    it('should read the rules of the network policy', async () => {
      const seen = stubReplies([
        reply({ rules: [{ domain: '*', action: 'allow' }] }),
      ]);

      await expect(api.getNetworkPolicy('box')).resolves.toEqual({
        rules: [{ domain: '*', action: 'allow' }],
      });
      expect(seen[0]?.path).toBe('/v1/sprites/box/policy/network');
    });
  });

  describe('mt:getKeepAwake', () => {
    it.each([
      [1_700_000_000_000, 1_700_000_000_000],
      [null, undefined],
    ])('should read the lease ending at %s', async (until, expected) => {
      stubReplies([
        reply({
          auto_idle: true,
          idle_timeout_ms: 30_000,
          keep_awake_until_ms: until,
          max_keep_awake_ms: 3_600_000,
        }),
      ]);

      await expect(api.getKeepAwake('box')).resolves.toEqual({
        autoIdle: true,
        idleTimeoutMs: 30_000,
        keepAwakeUntilMs: expected,
        maxKeepAwakeMs: 3_600_000,
      });
    });
  });

  describe('malformed replies', () => {
    it.each([
      ['a Sprite', async () => api.getSprite('box'), { id: 1 }],
      ['a listing', async () => api.listSprites(), { sprites: null }],
      [
        'a file write',
        async () => api.writeFile('box', { path: '/a', content: '' }),
        { path: '/a' },
      ],
      ['a service map', async () => api.listServices('box'), { data: [] }],
      ['a service', async () => api.getService('box', 'web'), {}],
      [
        'a network policy',
        async () => api.getNetworkPolicy('box'),
        { rules: [1] },
      ],
      [
        'a keep-awake lease',
        async () => api.getKeepAwake('box'),
        { auto_idle: 'yes' },
      ],
    ])(
      'should reject %s the API should not have sent',
      async (_subject, call, body) => {
        stubReplies([reply(body)]);

        await expect(call()).rejects.toMatchObject({ code: 'failed' });
      },
    );
  });
});
