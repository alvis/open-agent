import type { ProviderCapabilities } from '#domain/declarations';

/** a Sprites 2 disk starts at this size unless the profile asks for more */
export const SPRITE2_DEFAULT_DISK_GB = 100;

/**
 * the private link network a Sprite reaches its host over: each Sprite has a
 * /30 in it on eth0 whose gateway serves the root disk over NBD and carries
 * exec, so routing it into a tunnel freezes the Sprite
 */
// eslint-disable-next-line sonarjs/no-hardcoded-ip -- a routing fact of the platform, not an endpoint to connect to
const LINK_V4_NETWORK = '172.16.0.0/12';

/** the capability axes of a Sprites 2 Sprite */
export const SPRITE2_CAPABILITIES: ProviderCapabilities = {
  guestChannel: 'provider-exec',
  transportNetworks: [LINK_V4_NETWORK],
  keepAwakeMode: 'native-deadline',
  idleForms: ['provider-managed'],
  wakeMode: 'url-traffic',
  supportsCliWakeSleep: false,
  // `sprite-env keep-awake` holds a lease of at most an hour
  maxAwakeDeadlineMinutes: 60,
  // the disk survives suspend and stop and grows on request up to 1 TiB, but
  // only at a cold start, so growing it restarts the Sprite; nothing grows it
  // automatically yet
  storage: {
    persistence: 'provider-disk',
    defaultGb: SPRITE2_DEFAULT_DISK_GB,
    maxGb: 1024,
    path: '/',
    growth: [],
    hostExtend: true,
    growthRestarts: true,
  },
  exposure: 'provider-url',
  discovery: 'provider-metadata',
  // a Sprite has one size, so there is nothing to restart
  resizeRestarts: false,
};
