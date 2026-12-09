import type { CreatePreflight } from '#application/create/context';
import type { MachineSummary } from '#application/machine';
import type { StorageExtension } from '#application/ports/drivers';
import type { ReadinessAssessment } from '#application/readiness';
import type {
  CredentialSaveResult,
  ManagementCredentialName,
} from '#domain/credentials';
import type { HarnessId, ProviderId } from '#domain/ids';
import type { BootReport } from '#domain/observations/boot';
import type { GuestEnvironment } from '#domain/observations/environment';
import type { GuestInspection } from '#domain/observations/inspection';
import type { StorageReport } from '#domain/observations/storage';
import type {
  UpdateStatus,
  UpdateToolOutcome,
} from '#domain/observations/updates';
import type { WorkstationProfile } from '#domain/profile';
import type { StoragePolicy } from '#domain/storage';
import type { CommandErrorCode } from '#kernel/faults';
import type { PairingSecret } from '#kernel/pairing-secret';

/** pairing metadata with explicitly marked disclosure material */
export interface PairingData {
  status: 'created' | 'failed' | 'not requested';
  expiresAt?: string;
  token?: PairingSecret;
  reason?: string;
  retry?: string;
}

/** current service state without executable arguments */
export interface ServiceSummary {
  name: string;
  state?: string;
}

/** the storage a new workstation starts with and the growth policy it runs with */
export interface StorageSummary {
  /** starting size, in whole GB */
  sizeGb: number;
  /** effective growth policy on the provider */
  policy: StoragePolicy;
}

/** successful creation with verified preflight and current guest evidence */
export interface CreateData {
  retainedCredentials?: Partial<
    Record<ManagementCredentialName, CredentialSaveResult>
  >;
  machine: MachineSummary;
  preflight: CreatePreflight;
  /** driver selection and options the workstation recorded */
  profile: WorkstationProfile;
  /** the storage the workstation started with and how it grows */
  storage: StorageSummary;
  readiness: ReadinessAssessment;
  network: GuestInspection['network'];
  hub: GuestInspection['hub'];
  services: ServiceSummary[];
  native: GuestInspection['native'];
  pairing: PairingData;
}

/** a provider list could not query, with the normalized failure code */
export interface UnavailableProvider {
  /** provider that could not be queried */
  provider: ProviderId;
  /** failure class, such as AUTH for a revoked credential */
  code: CommandErrorCode;
  /** redacted reason */
  reason: string;
}

/** live control-plane list merged across every provider with credentials */
export interface ListData {
  machines: Array<
    MachineSummary & {
      provider: ProviderId;
      /** the release that set it up, when newer than this open-agent, which then refuses to manage it */
      newerRelease?: string;
    }
  >;
  /** providers that could not be queried, with the reason */
  unavailable: UnavailableProvider[];
}

/** selected workstation and explicitly requested inspection or local action */
export interface ShowData {
  machine: MachineSummary;
  inspection?: GuestInspection & { readiness?: ReadinessAssessment };
  pairing?: PairingData;
  action?: 'copy';
}

/** readiness evidence retained even when the workstation is not ready */
export interface CurrentReadiness extends ReadinessAssessment {
  network: GuestInspection['network'];
  hub: GuestInspection['hub'];
  native: GuestInspection['native'];
  services: ServiceSummary[];
  environment: GuestInspection['environment'];
  updates?: UpdateStatus;
  governor: GuestInspection['governor'];
  boot?: BootReport;
  /** the storage size, usage and growth policy; absent when it could not be measured */
  storage?: StorageReport;
  /** what needs attention without failing readiness */
  warnings: string[];
}

/** bounded doctor inspection result */
export interface DoctorData {
  machine: MachineSummary;
  currentReadiness: CurrentReadiness;
}

/** completed workstation deletion and separately observed network cleanup */
export interface TerminateData {
  machine: MachineSummary;
  workstation: { status: 'deleted'; id: string; name: string };
  network: {
    status:
      | 'no device identity recorded'
      | 'cleanup required'
      | 'deleted'
      | 'cleanup failed';
    deviceId?: string;
    address?: string;
  };
}

/** native agent setup or explicitly requested pairing */
export interface AgentSetupData {
  service?: 'configured';
  pairing: PairingData;
}

/** selected native networking outcome */
export interface NetworkSetupData {
  network:
    | { status: 'configured'; exitNode?: string }
    | { status: 'disabled'; readiness: 'skipped' };
}

/** native GitHub authentication outcome */
export interface GithubSetupData {
  github: 'configured' | 'preserved' | 'skipped';
}

/** native Git identity outcome */
export interface GitSetupData {
  gitIdentity: 'configured' | 'preserved';
}

/** selected native gateway outcome */
export interface ProxySetupData {
  proxy: { status: 'configured'; baseUrl?: string } | { status: 'disabled' };
}

/** names of configured environment values without their secret contents */
export interface EnvironmentSetupData {
  runtimeEnvironment:
    { status: 'configured'; names: string[] } | { status: 'skipped' };
}

/** whether the selected setup file ran */
export interface SystemSetupData {
  setupFile: 'ran' | 'skipped';
}

/** selected plugin changes by native harness */
export interface PluginsSetupData {
  plugins: Record<HarnessId, 'applied' | 'preserved'>;
}

/** how many tools an update left current, did not run for, and failed */
export interface ComponentCounts {
  /** tools current after the update */
  installed: number;
  /** tools the update did not run for */
  skipped: number;
  /** tools whose update failed */
  failed: number;
}

/** tool mutation, an update schedule change, or recorded installation facts */
export interface ToolsSetupData {
  /** what the update did to the managed tools, when it recorded it */
  components?: ComponentCounts;
  tools:
    | 'updated'
    | 'scheduled'
    | 'unchanged'
    | {
        status: 'recorded versions';
        /** the installed tools environment.json records */
        tools: GuestEnvironment['tools'];
        /** the optional tools setup skipped */
        skipped: GuestEnvironment['setup']['skipped'];
        /** what the last update recorded, when one ran */
        lastUpdate?: UpdateStatus;
      };
}

/** all-section recovery retains each independently selected outcome */
export interface AllSetupData
  extends
    Partial<AgentSetupData>,
    Partial<GithubSetupData>,
    Partial<GitSetupData>,
    Partial<EnvironmentSetupData>,
    Partial<SystemSetupData>,
    Partial<PluginsSetupData>,
    NetworkSetupData,
    ProxySetupData,
    ToolsSetupData {}

/** concrete outcomes keyed by the executed guest setup section */
interface SetupSectionData {
  all: AllSetupData;
  agent: AgentSetupData;
  network: NetworkSetupData;
  github: GithubSetupData;
  git: GitSetupData;
  proxy: ProxySetupData;
  env: EnvironmentSetupData;
  system: SystemSetupData;
  plugins: PluginsSetupData;
  tools: ToolsSetupData;
}

/** section identity stays correlated with its concrete result */
export type AppliedSetupSection = {
  [Section in keyof SetupSectionData]: {
    section: Section;
  } & SetupSectionData[Section];
}[keyof SetupSectionData];

/** caller-side credential storage has no workstation identity */
export interface LocalCredentialData {
  localCredential: {
    status: 'unchanged' | 'replaced';
    scope: 'this computer; all workstations';
    storage?: CredentialSaveResult['storage'];
    fallbackReason?: NonNullable<CredentialSaveResult['fallbackReason']>;
  };
}

/** setup can configure one guest or replace the shared local credential */
export type SetupData =
  | (AppliedSetupSection & {
      machine: MachineSummary;
      /** the storage `--storage` grew, when given */
      storage?: StorageExtension;
      retainedCredentials?: Partial<
        Record<ManagementCredentialName, CredentialSaveResult>
      >;
    })
  | LocalCredentialData;

/** what an upgrade did to one service still running an older tool */
export type ServiceRestart = RestartedService | UnrestartedService;

/** a stale service that runs again on its upgraded tools */
export interface RestartedService {
  /** name of the restarted service */
  service: string;
  /** the tools installed since the service started */
  tools: string[];
  /** it runs again */
  outcome: 'restarted';
}

/** a stale service an upgrade left running an older tool */
export interface UnrestartedService {
  /** name of the service left running */
  service: string;
  /** the tools installed since the service started */
  tools: string[];
  /** `deferred` when the agent stayed busy, `failed` otherwise */
  outcome: 'deferred' | 'failed';
  /** why it was deferred or failed */
  reason: string;
}

/** the tools an upgrade installed and the services it restarted */
export interface UpgradeData {
  machine: MachineSummary;
  /** the tools the upgrade was asked for: those named, or every recorded tool */
  selection: string[];
  /** how many tools are current, were skipped and failed, when the update recorded a finished run */
  components?: ComponentCounts;
  /** what the update did to each selected tool, as it recorded it */
  tools: UpdateToolOutcome[];
  /** each service still running an older tool and what became of it; absent without --restart */
  restarts?: ServiceRestart[];
}

/** success payload for each executed command */
export interface CommandData {
  create: CreateData;
  setup: SetupData;
  list: ListData;
  show: ShowData;
  terminate: TerminateData;
  doctor: DoctorData;
  upgrade: UpgradeData;
}

/** failed creation can still preserve verified preflight facts */
export interface CreateFailureData {
  preflight: CreatePreflight;
  readiness?: ReadinessAssessment;
  setup?: 'ready';
  recovery?: {
    privacy: 'confirmed' | 'unconfirmed';
    incompleteLabel: 'confirmed' | 'unconfirmed';
  };
}

/** typed observations that remain meaningful after failure */
export interface CommandFailureData {
  create: CreateFailureData;
  setup: {
    readiness?: ReadinessAssessment;
    recovery?: { incompleteLabel: 'confirmed' | 'unconfirmed' };
  };
  list: never;
  show: never;
  terminate: TerminateData;
  doctor: DoctorData;
  upgrade: UpgradeData;
}
