import { checkDeclaredPrerequisites } from '#domain/prerequisites';

import type {
  PrerequisiteProblem,
  ProviderPrerequisites,
  ProviderPreflightParams,
} from '#domain/prerequisites';

/** the Sprites 2 client needs no host tool; only the organization key */
export const SPRITE2_PREREQUISITES: ProviderPrerequisites = {
  tools: [],
  credential: {
    label: 'Sprites 2 API key',
    environment: 'SPRITES2_API_KEY',
    store: 'sprites2',
    scope:
      'a Sprites 2 organization key for the organization that owns the workstations',
    obtain:
      'Get one at https://sprites.dev/account; sign in with Fly, select the intended organization and create a Sprites 2 key (fm2_…).',
    // a Sprites 2 key shares the fm2_ prefix of a Fly organization token, so
    // only shapes no Sprites 2 key takes are refused offline; any other shape
    // is left for the Sprites API to accept or reject as AUTH
    refused: [
      { pattern: /^(?:FlyV1\s|fo\d_)/u, holds: 'a Fly API token' },
      {
        pattern: /^[\w-]+\/\d+\/[\da-f]+\/[\da-f]+$/u,
        holds: 'a Sprites 1 API token',
      },
    ],
  },
  documentation: [
    'https://docs.fly.io/sprites/cli/authentication',
    'https://docs.fly.io/sprites/quickstart',
  ],
};

/**
 * checks the declared credential and refuses, offline, the token shapes a
 * Sprites 2 key never takes
 * @param params resolved credential, its source and host tool probes
 * @returns every missing or misconfigured prerequisite with its fix
 */
export async function preflightSprite2(
  params: ProviderPreflightParams,
): Promise<PrerequisiteProblem[]> {
  return checkDeclaredPrerequisites(SPRITE2_PREREQUISITES, params);
}
