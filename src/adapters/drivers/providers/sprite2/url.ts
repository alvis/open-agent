import { guestAsset } from '#adapters/guest/platform/assets';
import { SHARED_MODE } from '#domain/guest';
import { ProviderFault } from '#kernel/provider-fault';

import type { SpriteServiceDefinition } from './service-wire';

/** the built-in service that serves a Sprite's URL */
export const URL_SERVICE = 'http';

/** loopback port the URL proxy listens on, one no agent serves on */
export const URL_PROXY_PORT = 37_730;

/**
 * the proxy the URL service runs in front of the agent, as the Sprite
 * reports requests to its HTTPS URL as plain HTTP in X-Forwarded-Proto
 */
export const URL_PROXY_ASSET = guestAsset(
  'drivers/providers/sprite2/url-proxy.sh',
  SHARED_MODE,
);

/**
 * defines the URL service: the proxy, run as the Sprite's login account
 * since it needs no privilege, listens for the URL and forwards to the agent
 * @param agentPort guest port the agent serves on
 * @returns the definition of the `http` service
 * @throws {ProviderFault} when the agent serves on the proxy's own port
 */
export function urlService(agentPort: number): SpriteServiceDefinition {
  if (agentPort === URL_PROXY_PORT) {
    throw new ProviderFault({
      code: 'conflict',
      message: `The agent port ${agentPort} is the port the Sprite URL proxy listens on`,
    });
  }

  return {
    process: {
      argv: [
        '/bin/sh',
        URL_PROXY_ASSET.installAs,
        String(URL_PROXY_PORT),
        String(agentPort),
      ],
    },
    endpoint: { port: URL_PROXY_PORT, protocol: 'http' },
  };
}
