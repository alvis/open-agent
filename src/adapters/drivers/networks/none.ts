import type { NetworkCleanup, NetworkDriver } from '#application/ports/drivers';
import type { NetworkStatus } from '#domain/observations/network';
import type { ReadinessFinding } from '#domain/readiness';

/** why the workstation reports no network, and why it cannot use one */
const NOT_SELECTED = 'No private network is selected';

/**
 * reports the status of a workstation that joins no private network
 * @returns a neutral status that is offline and skipped
 */
function notConnected(): NetworkStatus {
  return { online: false, skipped: true, reason: NOT_SELECTED };
}

/**
 * keeps the workstation off any private network: it installs nothing, runs no
 * daemon, takes no inputs, and every action leaves the guest and the caller's
 * network accounts untouched
 */
export const none: NetworkDriver<'none'> = {
  id: 'none',
  kind: 'networks',
  displayName: 'None',
  supportsExitNode: false,
  tools: [],
  preflight: async () => ({ problems: [] }),
  verifyExitNode: async () => {
    throw new Error(NOT_SELECTED);
  },
  issueCredential: async () => {
    throw new Error(NOT_SELECTED);
  },
  enroll: async () => {
    // no daemon runs, so there is no device to enrol
  },
  release: async () => {
    // no daemon runs, so there is nothing to stop
  },
  status: async () => notConnected(),
  matchesExitNode: () => false,
  readiness: (): ReadinessFinding[] => [
    { name: 'private network', status: 'skipped' },
  ],
  identify: async () => notConnected(),
  assertSafeTarget: async () => {
    // no device is enrolled, so none can be protected
  },
  cleanup: async (): Promise<NetworkCleanup> => ({
    ok: true,
    status: 'no device identity recorded',
  }),
};
