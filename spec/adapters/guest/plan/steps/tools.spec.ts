import { describe, expect, it } from 'vitest';

import { familyOf } from '#adapters/guest/os/families';
import { toolSteps } from '#adapters/guest/plan/steps/tools';

import type { SystemToolSource, ToolSpec } from '#domain/tools';

const family = familyOf({
  family: 'debian',
});
const source = {
  kind: 'system',
  family: 'debian',
  packages: ['custom'],
  repository: {
    id: 'custom',
    key: { url: 'https://packages.example.test/key', fingerprints: ['ABC'] },
  },
} satisfies SystemToolSource;
const tool = {
  name: 'custom',
  required: true,
  executables: ['custom'],
  version: { executable: 'custom', args: ['--version'], account: 'root' },
  sources: [source],
} satisfies ToolSpec;
const context = { family, homebrewStep: 'homebrew' };

describe('fn:toolSteps', () => {
  it('should reject a resolution that names an undeclared tool', () => {
    expect(() => toolSteps([{ tool: tool.name, source }], [], context)).toThrow(
      expect.objectContaining({
        message: expect.stringMatching(/No tool custom/u),
      }),
    );
  });

  it('should keep an installed package with an unmasked vendor service out of place', () => {
    const vendor = {
      kind: 'system',
      family: 'debian',
      packages: ['cron'],
      vendorServices: ['cron.service'],
    } satisfies SystemToolSource;
    const cron = {
      ...tool,
      name: 'cron',
      sources: [vendor],
    } satisfies ToolSpec;

    const [step] = toolSteps(
      [{ tool: cron.name, source: vendor }],
      [cron],
      context,
    );

    expect(step?.check?.argv.at(-1)).toMatch(
      /'oa_pkg_installed' 'cron' && 'oa_service_masked' 'cron\.service'$/u,
    );
    expect(step?.apply.argv.at(-1)).toMatch(
      /'oa_mask_service' 'cron\.service' && 'oa_pkg_install' 'cron'$/u,
    );
  });

  it('should reject a repository without an entry for the system source family', () => {
    expect(() =>
      toolSteps([{ tool: tool.name, source }], [tool], context),
    ).toThrow(
      expect.objectContaining({
        message: expect.stringMatching(
          /Repository custom has no debian entry/u,
        ),
      }),
    );
  });
});
