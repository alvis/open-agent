import { checkDeclaredPrerequisites } from '#domain/prerequisites';

import type {
  PrerequisiteProblem,
  ProviderPrerequisites,
  ProviderPreflightParams,
} from '#domain/prerequisites';

/** the Sprites client needs no host tool; only the organization key */
export const SPRITE_PREREQUISITES: ProviderPrerequisites = {
  tools: [],
  credential: {
    label: 'Sprites API key',
    environment: 'SPRITES_API_KEY',
    store: 'sprites',
    scope:
      'a Sprites organization key for the organization that owns the workstations',
    obtain:
      'Get one at https://sprites.dev/account; sign in with Fly, select the intended organization and create a new token (fm2_…).',
    // a Sprites key shares the fm2_ prefix of a Fly organization token, so
    // only shapes no Sprites key takes are refused offline; any other shape
    // is left for the Sprites API to accept or reject as AUTH
    refused: [
      { pattern: /^(?:FlyV1\s|fo\d_)/u, holds: 'a Fly API token' },
      // once Sprites 2 is on, an organization's new tokens take the fm2_
      // shape, so an fm2_ key is a cheap signal that its organization
      // creates Sprites 2 machines, and an older token signals it may not
      {
        pattern: /^[\w-]+\/\d+\/[\da-f]+\/[\da-f]+$/u,
        holds: 'a Sprites token in the older format',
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
 * Sprites key never takes
 * @param params resolved credential, its source and host tool probes
 * @returns every missing or misconfigured prerequisite with its fix
 */
export async function preflightSprite(
  params: ProviderPreflightParams,
): Promise<PrerequisiteProblem[]> {
  return checkDeclaredPrerequisites(SPRITE_PREREQUISITES, params);
}
