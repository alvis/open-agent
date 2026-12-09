import { describe, expect, it } from 'vitest';

import {
  mergeMetadataLabels,
  readMetadataLabels,
} from '#adapters/drivers/providers/sprite/labels';

const profile = {
  provider: 'sprite',
  agent: 't3',
  harnesses: ['claude', 'codex'],
  network: 'none',
};
const profileLabels = [
  'open-agent-provider-sprite',
  'open-agent-agent-t3',
  'open-agent-harness-claude',
  'open-agent-harness-codex',
  'open-agent-network-none',
];

describe('fn:mergeMetadataLabels', () => {
  it('should record a ready setup, the profile and a prerelease version beside foreign labels', () => {
    const labels = mergeMetadataLabels(
      ['team-a', 'open-agent-setup-incomplete', 'open-agent-version-1-0-0'],
      { setup: 'ready', profile, version: '1.2.3-rc.1' },
    );

    expect(labels).toEqual([
      'team-a',
      'open-agent-setup-ready',
      ...profileLabels,
      'open-agent-version-1-2-3--rc-1',
    ]);
  });

  it('should drop the setup labels for an unrecorded state and keep the other families', () => {
    const labels = mergeMetadataLabels(
      ['open-agent-setup-ready', ...profileLabels, 'open-agent-version-1-0-0'],
      { setup: 'not recorded' },
    );

    expect(labels).toEqual([...profileLabels, 'open-agent-version-1-0-0']);
  });

  it('should clear the version family for a version no label can hold', () => {
    const labels = mergeMetadataLabels(['open-agent-version-1-0-0'], {
      setup: 'incomplete',
      version: '1.2.3+build.7',
    });

    expect(labels).toEqual(['open-agent-setup-incomplete']);
  });
});

describe('fn:readMetadataLabels', () => {
  it('should decode the setup state, profile and prerelease version', () => {
    const metadata = readMetadataLabels([
      'open-agent-setup-ready',
      ...profileLabels,
      'open-agent-version-1-2-3--rc-1',
    ]);

    expect(metadata).toEqual({
      setup: 'ready',
      profile,
      version: '1.2.3-rc.1',
    });
  });

  it('should decode an incomplete setup and a release version', () => {
    const metadata = readMetadataLabels([
      'open-agent-setup-incomplete',
      'open-agent-version-2-0-1',
    ]);

    expect(metadata).toEqual({
      setup: 'incomplete',
      profile: undefined,
      version: '2.0.1',
    });
  });

  it('should report nothing recorded for an ambiguous profile and version', () => {
    const metadata = readMetadataLabels([
      ...profileLabels,
      'open-agent-provider-fly-machine',
      'open-agent-version-1-0-0',
      'open-agent-version-2-0-0',
    ]);

    expect(metadata).toEqual({ setup: 'not recorded', profile: undefined });
  });

  it('should report no profile without a harness or a version label that is malformed', () => {
    const metadata = readMetadataLabels([
      'open-agent-provider-sprite',
      'open-agent-agent-t3',
      'open-agent-network-none',
      'open-agent-version-latest',
    ]);

    expect(metadata).toEqual({ setup: 'not recorded', profile: undefined });
  });
});
