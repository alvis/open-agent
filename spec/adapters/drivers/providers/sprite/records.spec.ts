import { describe, expect, it } from 'vitest';

import {
  assertManaged,
  assertVerifiedWorkstation,
  isManaged,
  toRecord,
} from '#adapters/drivers/providers/sprite/records';

import type { SpriteRecord } from '#adapters/drivers/providers/sprite/wire';

const MANAGED: SpriteRecord = {
  id: 'sprite-1',
  name: 'box',
  organization: 'acme',
  status: 'suspended',
  labels: [
    'open-agent',
    'open-agent-schema-v1',
    'open-agent-setup-ready',
    'open-agent-provider-sprite',
    'open-agent-agent-t3',
    'open-agent-harness-claude',
    'open-agent-network-none',
  ],
  url: 'https://box.sprites.app',
  createdAt: '2026-12-09T00:00:00Z',
};

const UNOWNED: SpriteRecord = { ...MANAGED, labels: ['team-x'] };

describe('fn:toRecord', () => {
  it('should project a Sprite with its metadata, machine and URL', () => {
    expect(toRecord(MANAGED)).toEqual({
      id: 'sprite-1',
      name: 'box',
      organization: 'acme',
      createdAt: '2026-12-09T00:00:00Z',
      state: 'suspended',
      machine: { label: 'sprite', cpus: 8, memoryGb: 16 },
      url: 'https://box.sprites.app',
      metadata: {
        setup: 'ready',
        profile: {
          provider: 'sprite',
          agent: 't3',
          harnesses: ['claude'],
          network: 'none',
        },
      },
    });
  });

  it('should leave a missing organization empty and omit what the API did not report', () => {
    expect(
      toRecord({
        id: 'sprite-2',
        name: 'bare',
        status: 'cold',
        labels: [],
      }),
    ).toEqual({
      id: 'sprite-2',
      name: 'bare',
      organization: '',
      state: 'cold',
      machine: { label: 'sprite', cpus: 8, memoryGb: 16 },
      metadata: { setup: 'not recorded' },
    });
  });
});

describe('fn:isManaged', () => {
  it('should tell an open-agent Sprite by its ownership label', () => {
    expect([isManaged(MANAGED), isManaged(UNOWNED)]).toEqual([true, false]);
  });
});

describe('fn:assertManaged', () => {
  it('should refuse mutation of a Sprite open-agent does not own', () => {
    expect(() => assertManaged(UNOWNED)).toThrow(
      expect.objectContaining({ code: 'ownership-mismatch' }),
    );
    expect(() => assertManaged(MANAGED)).not.toThrow();
  });
});

describe('fn:assertVerifiedWorkstation', () => {
  it.each([
    ['an unowned Sprite', UNOWNED],
    [
      'a Sprite without an organization',
      { ...MANAGED, organization: undefined },
    ],
    ['a Sprite without an identity', { ...MANAGED, id: '' }],
  ])('should refuse %s', (_case, sprite) => {
    expect(() => assertVerifiedWorkstation(sprite, 'box')).toThrow(
      expect.objectContaining({
        code: 'ownership-mismatch',
        message: 'Sprite box is not a verified open-agent workstation',
      }),
    );
  });

  it('should accept a managed Sprite with its identity and organization', () => {
    expect(() => assertVerifiedWorkstation(MANAGED, 'box')).not.toThrow();
  });
});
