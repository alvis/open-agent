import { tmpdir } from 'node:os';

import { describe, expect, it, vi } from 'vitest';

import {
  growStorageWhenRequested,
  requireGrowableStorage,
} from '#application/setup/storage';

import { dependencies } from '../../mocks/dependencies';
import { createFilesystemSprite, workstationOf } from '../../mocks/sprites';

import type { CommandOptions } from '#application/contracts';
import type { ProviderDriver } from '#application/ports/drivers';
import type { Interaction } from '#application/ports/interaction';
import type { WorkstationRecord } from '#domain/workstation';

// --- CONSTANTS --- //

/** the size the fake provider's storage already has */
const CURRENT_GB = 40;

const workstation = workstationOf(
  createFilesystemSprite({ root: tmpdir() }),
).workstation;
const growable = dependencies.registry.providers['fly-machine'].capabilities;
// every registered provider grows its storage on request, so a fixed disk is a declaration only
const fixed: ProviderDriver['capabilities'] = {
  ...growable,
  storage: { ...growable.storage, hostExtend: false },
};
const restarting: ProviderDriver['capabilities'] = {
  ...growable,
  storage: { ...growable.storage, growthRestarts: true },
};

// --- HELPERS --- //

/**
 * a provider whose storage is CURRENT_GB and grows to any larger size
 * @param provider what sets the provider apart
 * @param provider.extension what the provider reports after growing, by requested size
 * @param provider.capabilities what the provider declares; host growth that keeps the machine running by default
 * @returns the provider and its extend operation
 */
function providerGrowing({
  extension = async (_, sizeGb) => ({
    sizeGb: Math.max(CURRENT_GB, sizeGb),
    needsRestart: false,
  }),
  capabilities = growable,
}: {
  extension?: ProviderDriver['extendStorage'];
  capabilities?: ProviderDriver['capabilities'];
} = {}): {
  provider: ProviderDriver;
  extendStorage: ReturnType<typeof vi.fn<NonNullable<typeof extension>>>;
} {
  const extendStorage = vi.fn<NonNullable<typeof extension>>(extension);
  const provider = {
    displayName: 'Test provider',
    capabilities,
    extendStorage,
  } satisfies Partial<ProviderDriver> as Partial<ProviderDriver> as ProviderDriver;

  return { provider, extendStorage };
}

/** how a growth run is invoked beyond its provider */
interface GrowthRun {
  /** size supplied by --storage; none by default */
  minStorageGb?: number;
  /** parsed setup flags; none by default */
  options?: CommandOptions;
  /** the answer to the restart question; a decline by default */
  answer?: boolean;
  /** the workstation as recorded; the shared fixture by default */
  target?: WorkstationRecord;
}

/**
 * runs the growth with a status sink and a confirm prompt
 * @param provider provider hosting the workstation
 * @param run size, flags, prompt answer and workstation of the run
 * @returns the outcome, every status line published and every question asked
 */
async function grow(
  provider: ProviderDriver,
  run: GrowthRun = {},
): Promise<{
  outcome: Awaited<ReturnType<typeof growStorageWhenRequested>>;
  statuses: unknown[];
  questions: unknown[];
}> {
  const {
    minStorageGb,
    options = {},
    answer = false,
    target = workstation,
  } = run;
  const status = vi.fn<Interaction['status']>();
  const confirm = vi.fn<Interaction['confirm']>(async () => answer);
  const interaction = {
    status,
    confirm,
  } satisfies Partial<Interaction> as Partial<Interaction> as Interaction;
  const outcome = await growStorageWhenRequested({
    provider,
    workstation: target,
    supplied: {
      options: minStorageGb === undefined ? {} : { minStorageGb },
    },
    options,
    interaction,
  });

  return {
    outcome,
    statuses: status.mock.calls.map(([update]) => update),
    questions: confirm.mock.calls.map(([question]) => question),
  };
}

/**
 * runs the growth with no interaction at all
 * @param provider provider hosting the workstation
 * @param minStorageGb size supplied by --storage
 * @returns the outcome
 */
async function growWithoutInteraction(
  provider: ProviderDriver,
  minStorageGb: number,
): ReturnType<typeof growStorageWhenRequested> {
  return growStorageWhenRequested({
    provider,
    workstation,
    supplied: { options: { minStorageGb } },
    options: {},
  });
}

// --- TEST SUITES --- //

describe('fn:growStorageWhenRequested', () => {
  it('should leave storage alone when no size was supplied', async () => {
    const { provider, extendStorage } = providerGrowing();

    await expect(grow(provider)).resolves.toEqual({
      outcome: undefined,
      statuses: [],
      questions: [],
    });
    expect(extendStorage.mock.calls).toEqual([]);
  });

  it('should grow storage to the supplied size and report it', async () => {
    const { provider, extendStorage } = providerGrowing();

    await expect(grow(provider, { minStorageGb: 60 })).resolves.toEqual({
      outcome: { sizeGb: 60, needsRestart: false },
      statuses: [{ kind: 'success', message: 'Storage is 60 GB' }],
      questions: [],
    });
    expect(extendStorage.mock.calls).toEqual([[workstation, 60]]);
  });

  it('should report storage already at the supplied size as unchanged', async () => {
    const { provider } = providerGrowing();

    await expect(grow(provider, { minStorageGb: CURRENT_GB })).resolves.toEqual(
      {
        outcome: { sizeGb: CURRENT_GB, needsRestart: false },
        statuses: [{ kind: 'success', message: 'Storage is 40 GB' }],
        questions: [],
      },
    );
  });

  it('should grow beyond the automatic growth limit up to the provider maximum', async () => {
    const { provider } = providerGrowing();

    const { outcome } = await grow(provider, { minStorageGb: 500 });

    expect(outcome).toEqual({ sizeGb: 500, needsRestart: false });
  });

  it('should report that the added space needs a restart to become usable', async () => {
    const { provider } = providerGrowing({
      extension: async (_, sizeGb) => ({
        sizeGb,
        needsRestart: true,
      }),
    });

    await expect(grow(provider, { minStorageGb: 60 })).resolves.toEqual({
      outcome: { sizeGb: 60, needsRestart: true },
      statuses: [
        {
          kind: 'warning',
          message: expect.stringContaining('usable after the next restart'),
        },
      ],
      questions: [],
    });
  });

  it('should refuse a size below the current storage because storage never shrinks', async () => {
    const { provider } = providerGrowing();

    await expect(grow(provider, { minStorageGb: 20 })).rejects.toMatchObject({
      code: 'INPUT',
      message: expect.stringContaining('already 40 GB; storage never shrinks'),
    });
  });

  it('should refuse a provider that declares host growth but has no extend operation', async () => {
    const { extendStorage: _, ...provider } = providerGrowing().provider;

    await expect(grow(provider, { minStorageGb: 60 })).rejects.toMatchObject({
      code: 'INPUT',
      message: expect.stringContaining('cannot grow its storage on request'),
    });
  });

  it('should refuse a provider that reports less storage than it was asked to grow to', async () => {
    const { provider } = providerGrowing({
      extension: async () => ({
        sizeGb: 50,
        needsRestart: false,
      }),
    });

    await expect(grow(provider, { minStorageGb: 60 })).rejects.toMatchObject({
      code: 'PROVIDER',
      message: expect.stringContaining('50 GB'),
    });
  });

  it('should grow without a restart warning or question when the provider grows live', async () => {
    const { provider } = providerGrowing();

    await expect(
      grow(provider, { minStorageGb: 60, options: { nonInteractive: true } }),
    ).resolves.toEqual({
      outcome: { sizeGb: 60, needsRestart: false },
      statuses: [{ kind: 'success', message: 'Storage is 60 GB' }],
      questions: [],
    });
  });

  describe('on a provider whose growth restarts the machine', () => {
    const warning = {
      kind: 'warning',
      message: `Growing the storage of ${workstation.name} to 60 GB restarts the machine to take effect; running sessions and processes stop`,
    };

    it('should grow without asking when --yes gives consent', async () => {
      const { provider, extendStorage } = providerGrowing({
        capabilities: restarting,
      });

      await expect(
        grow(provider, { minStorageGb: 60, options: { yes: true } }),
      ).resolves.toEqual({
        outcome: { sizeGb: 60, needsRestart: false },
        statuses: [warning, { kind: 'success', message: 'Storage is 60 GB' }],
        questions: [],
      });
      expect(extendStorage.mock.calls).toEqual([[workstation, 60]]);
    });

    it('should grow once the user agrees to restart', async () => {
      const { provider, extendStorage } = providerGrowing({
        capabilities: restarting,
      });

      await expect(
        grow(provider, { minStorageGb: 60, answer: true }),
      ).resolves.toEqual({
        outcome: { sizeGb: 60, needsRestart: false },
        statuses: [warning, { kind: 'success', message: 'Storage is 60 GB' }],
        questions: [
          {
            message: `Restart ${workstation.name} to grow its storage to 60 GB?`,
            defaultAnswer: false,
          },
        ],
      });
      expect(extendStorage.mock.calls).toEqual([[workstation, 60]]);
    });

    it('should pass on that the growth restarted the machine, so setup reconnects', async () => {
      const { provider } = providerGrowing({
        extension: async (_, sizeGb) => ({
          sizeGb,
          needsRestart: false,
          restarted: true,
        }),
        capabilities: restarting,
      });

      const { outcome, statuses } = await grow(provider, {
        minStorageGb: 60,
        options: { yes: true },
      });

      expect({ outcome, statuses }).toEqual({
        outcome: { sizeGb: 60, needsRestart: false, restarted: true },
        statuses: [warning, { kind: 'success', message: 'Storage is 60 GB' }],
      });
    });

    it('should cancel without growing when the user declines to restart', async () => {
      const { provider, extendStorage } = providerGrowing({
        capabilities: restarting,
      });

      await expect(
        grow(provider, { minStorageGb: 60, answer: false }),
      ).rejects.toMatchObject({ action: 'cancel' });
      expect(extendStorage.mock.calls).toEqual([]);
    });

    it.each([
      { label: 'a non-interactive run', nonInteractive: true },
      { label: 'a run without prompts', nonInteractive: false },
    ])(
      'should refuse $label that did not pass --yes',
      async ({ nonInteractive }) => {
        const { provider, extendStorage } = providerGrowing({
          capabilities: restarting,
        });

        const growing = nonInteractive
          ? grow(provider, {
              minStorageGb: 60,
              options: { nonInteractive: true },
            })
          : growWithoutInteraction(provider, 60);

        await expect(growing).rejects.toMatchObject({
          code: 'USAGE',
          message: `${warning.message}; pass --yes to grow storage without asking`,
        });
        expect(extendStorage.mock.calls).toEqual([]);
      },
    );

    it('should neither ask nor grow when the recorded storage is already the supplied size', async () => {
      const { provider, extendStorage } = providerGrowing({
        capabilities: restarting,
      });

      await expect(
        grow(provider, {
          minStorageGb: CURRENT_GB,
          target: { ...workstation, storageGb: CURRENT_GB },
        }),
      ).resolves.toEqual({
        outcome: { sizeGb: CURRENT_GB, needsRestart: false },
        statuses: [{ kind: 'success', message: 'Storage is 40 GB' }],
        questions: [],
      });
      expect(extendStorage.mock.calls).toEqual([]);
    });

    it.each([
      { label: 'already the supplied size', measuredGb: 60, grows: false },
      { label: 'smaller than the supplied size', measuredGb: 40, grows: true },
    ])(
      'should measure storage the record leaves out, when it is $label',
      async ({ measuredGb, grows }) => {
        const { provider, extendStorage } = providerGrowing({
          capabilities: restarting,
        });
        const measureStorage = vi.fn(async () => measuredGb);

        const { outcome, questions } = await grow(
          { ...provider, measureStorage },
          { minStorageGb: 60, answer: true },
        );

        expect(outcome).toEqual({ sizeGb: 60, needsRestart: false });
        expect(measureStorage.mock.calls).toEqual([[workstation]]);
        expect(questions).toHaveLength(grows ? 1 : 0);
        expect(extendStorage).toHaveBeenCalledTimes(grows ? 1 : 0);
      },
    );

    it('should refuse to shrink the recorded storage without asking', async () => {
      const { provider, extendStorage } = providerGrowing({
        capabilities: restarting,
      });

      const growing = grow(provider, {
        minStorageGb: 20,
        target: { ...workstation, storageGb: CURRENT_GB },
        answer: true,
      });

      await expect(growing).rejects.toMatchObject({
        code: 'INPUT',
        message: expect.stringContaining(
          'already 40 GB; storage never shrinks',
        ),
      });
      expect(extendStorage.mock.calls).toEqual([]);
    });

    it('should ask when the recorded storage is smaller than the supplied size', async () => {
      const { provider, extendStorage } = providerGrowing({
        capabilities: restarting,
      });

      const { questions } = await grow(provider, {
        minStorageGb: 60,
        target: { ...workstation, storageGb: CURRENT_GB },
        answer: true,
      });

      expect(questions).toHaveLength(1);
      expect(extendStorage.mock.calls).toEqual([
        [{ ...workstation, storageGb: CURRENT_GB }, 60],
      ]);
    });
  });
});

describe('fn:requireGrowableStorage', () => {
  const declared = (capabilities: ProviderDriver['capabilities']) =>
    ({ displayName: 'Test provider', capabilities }) satisfies Pick<
      ProviderDriver,
      'displayName' | 'capabilities'
    >;

  it('should accept a run without a storage size whatever the provider', () => {
    expect(() =>
      requireGrowableStorage(declared(fixed), { options: {} }),
    ).not.toThrow();
  });

  it('should accept a size up to the provider maximum, past the automatic growth limit', () => {
    expect(() =>
      requireGrowableStorage(declared(growable), {
        options: { minStorageGb: 500 },
      }),
    ).not.toThrow();
  });

  it.each([
    {
      label: 'a size above the provider maximum',
      capabilities: growable,
      expected:
        'Cannot grow storage on Test provider: storage of 501 GB is more than the provider allows: at most 500 GB',
    },
    {
      label: 'a provider without host growth',
      capabilities: fixed,
      expected:
        'Cannot grow storage on Test provider: the provider cannot grow its storage on request',
    },
  ])('should refuse $label', ({ capabilities, expected }) => {
    expect(() =>
      requireGrowableStorage(declared(capabilities), {
        options: { minStorageGb: 501 },
      }),
    ).toThrow(expect.objectContaining({ code: 'INPUT', message: expected }));
  });
});
