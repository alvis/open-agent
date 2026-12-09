import { afterEach, describe, expect, it, vi } from 'vitest';

import { SpritesApi } from '#adapters/drivers/providers/sprite/client';
import { isSpriteAbsent } from '#adapters/drivers/providers/sprite/failures';

/** one request the client sent */
interface SeenRequest {
  method: string;
  path: string;
  body?: unknown;
}

/** a Sprite as the API reports it */
const BOX = {
  id: 'sprite-1',
  name: 'box',
  organization: 'acme',
  status: 'running',
  labels: ['open-agent'],
  url: 'https://box.sprites.app',
  url_settings: { auth: 'sprite' },
  created_at: '2026-12-09T00:00:00Z',
};

/** the client's reading of {@link BOX} */
const BOX_RECORD = {
  id: 'sprite-1',
  name: 'box',
  organization: 'acme',
  status: 'running',
  labels: ['open-agent'],
  url: 'https://box.sprites.app',
  createdAt: '2026-12-09T00:00:00.000Z',
};

const api = new SpritesApi(' token-1 \n');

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
 * @returns requests the client sent, and their headers
 */
function stubReplies(...responses: readonly Response[]): {
  seen: SeenRequest[];
  headers: Array<Record<string, string>>;
} {
  const remaining = [...responses];
  const seen: SeenRequest[] = [];
  const headers: Array<Record<string, string>> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn<(url: string | URL, init?: RequestInit) => Promise<Response>>(
      async (url, init) => {
        const { pathname, search } = new URL(url);
        headers.push(Object.fromEntries(new Headers(init?.headers)));
        seen.push({
          method: init?.method ?? 'GET',
          path: `${pathname}${search}`,
          ...(typeof init?.body === 'string' && {
            body: JSON.parse(init.body) as unknown,
          }),
        });

        return (
          remaining.shift() ??
          Response.json({ error: 'unexpected request' }, { status: 400 })
        );
      },
    ),
  );

  return { seen, headers };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('cl:SpritesApi', () => {
  describe('constructor', () => {
    it.each([
      ['an empty token', ' '],
      ['a token with a line break', 'secret\npart'],
      ['a token with a space', 'secret part'],
    ])(
      'should refuse %s as an authentication failure without quoting it',
      (_case, token) => {
        const construct = (): SpritesApi => new SpritesApi(token);

        expect(construct).toThrow(
          expect.objectContaining({ code: 'authentication' }),
        );
        expect(construct).not.toThrow(/secret/u);
      },
    );

    it('should send the trimmed token and nothing about the calling machine', async () => {
      const { headers } = stubReplies(Response.json(BOX));

      await api.getSprite('box');

      expect(headers).toEqual([
        {
          'authorization': 'Bearer token-1',
          'user-agent': expect.stringMatching(/^sprites-js\/[\d.]+$/u),
        },
      ]);
    });
  });

  describe('mt:createSprite', () => {
    it('should create a Sprite with its labels, URL settings, resources and idle policy', async () => {
      const { seen } = stubReplies(Response.json(BOX, { status: 201 }));

      const created = await api.createSprite('box', {
        labels: ['open-agent'],
        urlSettings: { auth: 'sprite' },
        config: {
          autoIdle: 'suspend',
          maxCpus: 8,
          maxRamGb: 16,
          maxDiskGb: 100,
        },
      });

      expect(created).toEqual(BOX_RECORD);
      expect(seen).toEqual([
        {
          method: 'POST',
          path: '/v1/sprites',
          body: {
            name: 'box',
            labels: ['open-agent'],
            url_settings: { auth: 'sprite' },
            config: {
              auto_idle: 'suspend',
              max_cpus: 8,
              max_ram_gb: 16,
              max_disk_gb: 100,
            },
          },
        },
      ]);
    });

    it('should report a name another Sprite holds as a conflict', async () => {
      stubReplies(Response.json({ error: 'name taken' }, { status: 409 }));

      await expect(
        api.createSprite('box', { config: {} }),
      ).rejects.toMatchObject({ code: 'conflict' });
    });
  });

  describe('mt:getSprite', () => {
    it('should read a Sprite, leaving out what the API did not report', async () => {
      const { seen } = stubReplies(
        Response.json({ id: 'sprite-2', name: 'a b', status: 'cold' }),
      );

      await expect(api.getSprite('a b')).resolves.toEqual({
        id: 'sprite-2',
        name: 'a b',
        status: 'cold',
        labels: [],
      });
      expect(seen).toEqual([{ method: 'GET', path: '/v1/sprites/a%20b' }]);
    });

    it('should report an absent Sprite so a caller can tell it apart', async () => {
      stubReplies(
        Response.json(
          { error: { code: 'not_found', message: 'gone' } },
          { status: 404 },
        ),
      );

      const failure: unknown = await api
        .getSprite('gone')
        .catch((error: unknown) => error);

      expect(isSpriteAbsent(failure)).toBe(true);
    });

    it('should reject a Sprite without its identity', async () => {
      stubReplies(Response.json({ name: 'box', status: 'running' }));

      await expect(api.getSprite('box')).rejects.toMatchObject({
        code: 'failed',
        message:
          'The Sprites API returned a Sprite without its id, name or status',
      });
    });
  });

  describe('mt:listSprites', () => {
    it('should page through every Sprite with a prefix, keeping those with every label', async () => {
      const { seen } = stubReplies(
        Response.json({
          sprites: [
            BOX,
            { ...BOX, id: 'sprite-3', name: 'oa-other', labels: [] },
          ],
          has_more: true,
          next_continuation_token: 'page-2',
        }),
        Response.json({
          sprites: [{ ...BOX, id: 'sprite-4', name: 'oa-last' }],
          has_more: false,
          next_continuation_token: null,
        }),
      );

      const sprites = await api.listSprites({
        prefix: 'oa-',
        labels: ['open-agent'],
      });

      expect(sprites.map(({ name }) => name)).toEqual(['box', 'oa-last']);
      expect(seen.map(({ path }) => path)).toEqual([
        '/v1/sprites?max_results=500&prefix=oa-',
        '/v1/sprites?max_results=500&continuation_token=page-2&prefix=oa-',
      ]);
    });

    it('should stop when the API repeats a page token instead of paging forever', async () => {
      const page = Response.json({
        sprites: [BOX],
        has_more: true,
        next_continuation_token: 'page-2',
      });
      const { seen } = stubReplies(page, page.clone(), page.clone());

      await expect(api.listSprites()).rejects.toMatchObject({
        code: 'failed',
        message: 'The Sprites API repeated a page token in a listing',
      });
      expect(seen).toHaveLength(2);
    });

    it('should list every Sprite when no filter is given', async () => {
      stubReplies(Response.json({ sprites: [BOX], has_more: false }));

      await expect(api.listSprites()).resolves.toEqual([BOX_RECORD]);
    });
  });

  it('should delete a Sprite', async () => {
    const { seen } = stubReplies(new Response(null, { status: 204 }));

    await api.deleteSprite('box');

    expect(seen).toEqual([{ method: 'DELETE', path: '/v1/sprites/box' }]);
  });

  it('should restart a Sprite', async () => {
    const { seen } = stubReplies(Response.json({ sprite_name: 'box' }));

    await api.restartSprite('box');

    expect(seen).toEqual([{ method: 'POST', path: '/v1/sprites/box/restart' }]);
  });

  it('should replace the labels in a request of their own and read the Sprite back', async () => {
    const { seen } = stubReplies(
      Response.json({ ...BOX, labels: ['open-agent', 'x'] }),
    );

    await expect(api.updateLabels('box', ['open-agent', 'x'])).resolves.toEqual(
      { ...BOX_RECORD, labels: ['open-agent', 'x'] },
    );
    expect(seen).toEqual([
      {
        method: 'PUT',
        path: '/v1/sprites/box',
        body: { labels: ['open-agent', 'x'] },
      },
    ]);
  });

  describe('mt:updateUrlSettings', () => {
    it('should send the URL settings in a request of their own', async () => {
      const { seen } = stubReplies(
        Response.json({ ...BOX, url_settings: { auth: 'public' } }),
      );

      await api.updateUrlSettings('box', { auth: 'public' });

      expect(seen).toEqual([
        {
          method: 'PUT',
          path: '/v1/sprites/box',
          body: { url_settings: { auth: 'public' } },
        },
      ]);
    });

    it.each([
      { label: 'the earlier setting', reply: BOX },
      { label: 'no setting', reply: { name: 'box' } },
    ])('should fail when the reply carries $label', async ({ reply }) => {
      stubReplies(Response.json(reply));

      await expect(
        api.updateUrlSettings('box', { auth: 'public' }),
      ).rejects.toMatchObject({
        code: 'failed',
        message:
          'The Sprites API did not set the URL access of Sprite box to public',
      });
    });
  });

  describe('mt:setDiskSize', () => {
    it('should send the size with the labels the Sprite carries', async () => {
      const { seen } = stubReplies(
        Response.json(BOX),
        Response.json({ ...BOX, id: null }),
      );

      await api.setDiskSize('box', 250);

      expect(seen.slice(1)).toEqual([
        {
          method: 'PUT',
          path: '/v1/sprites/box',
          body: { labels: ['open-agent'], config: { max_disk_gb: 250 } },
        },
      ]);
    });

    it('should fail a refusal the API answers as a success without the labels', async () => {
      stubReplies(
        Response.json(BOX),
        Response.json({ type: 'error', error: 'cannot shrink' }),
      );

      await expect(api.setDiskSize('box', 250)).rejects.toMatchObject({
        code: 'failed',
        message: expect.stringContaining(
          'refused to set the disk of Sprite box to 250 GB',
        ),
      });
    });
  });

  describe('services', () => {
    /** a service as the API reports it */
    const WEB = {
      name: 'web',
      cmd: '/bin/web',
      args: ['serve'],
      needs: ['db'],
      http_port: 8080,
      state: { name: 'web', status: 'running', restart_count: 0 },
    };

    it('should read every service with its state', async () => {
      stubReplies(Response.json([WEB, { name: 'db', cmd: '/bin/db' }]));

      await expect(api.listServices('box')).resolves.toEqual([
        {
          name: 'web',
          cmd: '/bin/web',
          args: ['serve'],
          needs: ['db'],
          httpPort: 8080,
          state: { name: 'web', status: 'running', restartCount: 0 },
        },
        { name: 'db', cmd: '/bin/db', args: [], needs: [] },
      ]);
    });

    it('should read one service with its state', async () => {
      const { seen } = stubReplies(Response.json(WEB));

      await expect(api.getService('box', 'web')).resolves.toMatchObject({
        cmd: '/bin/web',
        state: { status: 'running' },
      });
      expect(seen).toEqual([
        { method: 'GET', path: '/v1/sprites/box/services/web' },
      ]);
    });

    it('should define a service and follow its start to the end', async () => {
      const { seen } = stubReplies(
        stream({ type: 'started' }, { type: 'stdout', data: 'ready' }),
      );

      await api.putService('box', 'web', {
        cmd: '/bin/web',
        args: ['serve'],
        needs: ['db'],
        httpPort: 8080,
      });

      expect(seen).toEqual([
        {
          method: 'PUT',
          path: '/v1/sprites/box/services/web?duration=1s',
          body: {
            cmd: '/bin/web',
            args: ['serve'],
            needs: ['db'],
            http_port: 8080,
          },
        },
      ]);
    });

    it('should remove, stop and restart services', async () => {
      const { seen } = stubReplies(
        new Response(null, { status: 204 }),
        stream({ type: 'stopped' }),
        stream({ type: 'started' }),
      );

      await api.deleteService('box', 'web');
      await api.controlService('box', 'web', 'stop');
      await api.controlService('box', 'web', 'restart');

      expect(seen).toEqual([
        { method: 'DELETE', path: '/v1/sprites/box/services/web' },
        { method: 'POST', path: '/v1/sprites/box/services/web/stop' },
        {
          method: 'POST',
          path: '/v1/sprites/box/services/web/restart?duration=1s',
        },
      ]);
    });

    it.each([
      {
        label: 'with its reason',
        event: { type: 'error', data: 'not running' },
        reason: 'not running',
      },
      {
        label: 'without a reason',
        event: { type: 'error' },
        reason: 'it gave no reason',
      },
    ])(
      'should fail a change whose stream reports an error $label',
      async ({ event, reason }) => {
        stubReplies(stream({ type: 'stopping' }, event));

        await expect(
          api.controlService('box', 'web', 'stop'),
        ).rejects.toMatchObject({
          name: 'SpritesApiFault',
          code: 'failed',
          status: undefined,
          message: `The Sprites API could not stop service web of Sprite box: ${reason}`,
        });
      },
    );

    it('should fail a change the API refuses', async () => {
      stubReplies(new Response('missing', { status: 404 }));

      await expect(
        api.controlService('box', 'web', 'stop'),
      ).rejects.toMatchObject({ code: 'not-found', status: 404 });
    });

    it('should give up on a change whose stream never ends, closing the stream', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const cancel = vi.fn();
      stubReplies(new Response(new ReadableStream({ cancel })));

      const failure = expect(
        api.controlService('box', 'web', 'restart'),
      ).rejects.toMatchObject({
        code: 'failed',
        message:
          'The Sprites API did not restart service web of Sprite box within 60000 ms; the change may have taken effect',
      });
      await vi.advanceTimersByTimeAsync(60_000);

      await failure;
      expect(cancel).toHaveBeenCalledOnce();
    });
  });

  describe('mt:getNetworkPolicy', () => {
    it('should read the rules of the network policy', async () => {
      const { seen } = stubReplies(
        Response.json({ rules: [{ domain: '*', action: 'allow' }] }),
      );

      await expect(api.getNetworkPolicy('box')).resolves.toEqual({
        rules: [{ domain: '*', action: 'allow' }],
      });
      expect(seen).toEqual([
        { method: 'GET', path: '/v1/sprites/box/policy/network' },
      ]);
    });

    it('should not take a policy without rules for an open network', async () => {
      stubReplies(Response.json({}));

      await expect(api.getNetworkPolicy('box')).rejects.toMatchObject({
        code: 'failed',
        message:
          'The Sprites API returned a network policy of Sprite box without its rules',
      });
    });
  });
});
