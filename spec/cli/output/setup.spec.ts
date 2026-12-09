import { describe, expect, it } from 'vitest';

import { projectSetup } from '#cli/output/setup';

import { CORPUS } from '../../fixtures/output/corpus';

import type { SetupData } from '#application/data';

/**
 * the setup data of a corpus case
 * @param name corpus case identity
 * @returns its setup data
 */
function setupDataOf(name: string): SetupData {
  const entry = CORPUS.find((candidate) => candidate.name === name);
  if (entry?.result.ok !== true || entry.result.command !== 'setup') {
    throw new Error(`no successful setup corpus case ${name}`);
  }

  return entry.result.data;
}

describe('fn:projectSetup', () => {
  it('should leave out whether the storage growth restarted the machine', () => {
    const data = setupDataOf('setup-all-disabled');

    const output = projectSetup({
      ...data,
      storage: { sizeGb: 250, needsRestart: false, restarted: true },
    });

    expect(output.storage).toEqual({ sizeGb: 250, needsRestart: false });
  });
});
