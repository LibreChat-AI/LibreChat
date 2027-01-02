import type {
  InstallState,
  ListingKind,
  ResourceType,
  TListingCard,
  ListingCapability,
} from 'librechat-data-provider';

/** Anything that prints as an id, so a driver id type fits without being named here. */
interface Ref {
  toString(): string;
}

/** An install row with plain string ids; only the fields the install flow reads. */
export interface InstallRow {
  _id: string;
  userId: string;
  listingId: string;
  versionId: string;
  targetType: ResourceType;
  targetId: string;
  state: InstallState;
  attempts?: number;
  grantVersion?: string;
  error?: { code: string; kind?: ListingKind };
  /** On a skill dependency's row: the agent copy ids that need it switched on. */
  activatedBy?: string[];
  /** The version an update is writing onto the copy, until the row moves to it. */
  updating?: { versionId: string };
  /** On a parent row: the version id each dependency was shown to the user at. */
  dependencies?: Array<{ listingId: string; versionId: string }>;
}

export interface InstallPrincipal {
  principalType: string;
  principalId?: string;
}

/** The approved version an install is built from, as far as the service reads it. */
export interface InstallableVersion {
  _id: Ref;
  version: number;
  /** Absent from a `metadata` read. */
  payload: Record<string, unknown>;
  files?: Array<{ path: string; sha256: string }>;
  capabilities?: ListingCapability[];
  /** Listings this version needs installed first. */
  requires?: Array<{ listingId: Ref; minVersion: number }>;
}

export interface InstallableListing {
  listing: { kind: ListingKind; card: TListingCard };
  version: InstallableVersion;
}

export type InstallableResult =
  | { ok: true; value: InstallableListing }
  | { ok: false; error: { code: string } };

export interface InstallStatus {
  install: InstallRow | null;
  /** The installed copy, or the running shared version for a dependency lookup. */
  versionId?: string;
  version?: number;
  capabilities?: ListingCapability[];
  latest?: { version: number };
}

/** The database methods the install service calls; the data-schemas methods object satisfies it. */
export interface InstallDb {
  getInstall: (userId: string, listingId: string) => Promise<InstallRow | null>;
  getSkillStates: (userId: string) => Promise<Record<string, boolean>>;
  getListing: (
    id: string,
    options?: { primary?: boolean },
  ) => Promise<{ state: string; kind: ListingKind } | null>;
  getInstallStatus: (
    userId: string,
    listingId: string,
    options?: { dependency?: boolean },
  ) => Promise<InstallStatus>;
  getInstallableListing: (
    id: string,
    viewer: { userId: string; principals: () => Promise<InstallPrincipal[]> },
    /** `metadata` reads the version without its payload and files. */
    options?: { primary?: boolean; metadata?: boolean },
  ) => Promise<InstallableResult>;
  beginInstall: (input: {
    userId: string;
    listingId: string;
    versionId: string;
    targetType: ResourceType;
    idempotencyKey: string;
    dependencies?: Record<string, string>;
  }) => Promise<InstallRow>;
  setInstallState: (params: {
    id: string;
    state: InstallState;
    from?: InstallState[];
    versionId?: string;
    targetId?: string;
    fromTargetId?: string;
    /** Restarts the repair budget, for a rebuild onto a fresh copy. */
    attempts?: number;
    /** The reviewed dependency versions this attempt installs; `null` clears an earlier attempt's map. */
    dependencies?: Record<string, string> | null;
    error?: InstallRow['error'];
  }) => Promise<InstallRow | null>;
  /**
   * Adds the agent copy `agentId` to the owners of the user's skill install: `created` when it
   * was made under `key`, `joined` when other copies already own it, `null` when it is the user's own.
   */
  claimSkillActivation: (params: {
    userId: string;
    listingId: string;
    /** The skill copy the agent binds: a row moved to another copy is not claimed. */
    targetId: string;
    agentId: string;
    key: string;
  }) => Promise<'created' | 'joined' | null>;
  /** Records the version an update is about to write; false when the row is no longer live. */
  markInstallUpdating: (params: {
    id: string;
    versionId: string;
    dependencies?: Record<string, string> | null;
  }) => Promise<boolean>;
  withInstallGrant: (
    targetId: string,
    work: (fence: () => Promise<void>) => Promise<void>,
  ) => Promise<void>;
  recordInstallGrant: (id: string, targetId: string, versionId: string) => Promise<boolean>;
  deleteInstall: (id: string, targetId: string) => Promise<boolean>;
  /** Marks the listing's install count as owed a recount, before a row enters or leaves the counted states. */
  markInstallsDirty: (listingId: string) => Promise<void>;
  /** System work: recounts up to `limit` marked listings; returns how many settled. */
  /** `before`: only markers set before it, so a transition still in flight keeps its marker. */
  recountDirtyInstalls: (limit: number, before?: Date, attempts?: number) => Promise<number>;
}

/** A row the repair sweep claims: it also carries the tenant. */
export interface RepairRow extends InstallRow {
  tenantId?: string;
}

/** The database methods the install repair sweep adds to `InstallDb`, with plain string ids. */
export interface RepairDb {
  repairListingVisibility: (limit: number, attempts?: number) => Promise<void>;
  getListingVersion: (listingId: string, versionId: string) => Promise<InstallableVersion | null>;
  claimStaleInstall: (params: { before: Date; maxAttempts: number }) => Promise<RepairRow | null>;
  claimStaleUpdate: (params: { before: Date }) => Promise<RepairRow | null>;
  releaseInstallAttempt: (id: string) => Promise<void>;
  touchInstall: (id: string) => Promise<void>;
  listExhaustedInstalls: (params: {
    before: Date;
    maxAttempts: number;
    limit: number;
  }) => Promise<RepairRow[]>;
}

/** The database methods the copy takedown steps call, with plain string ids. */
export interface TakedownDb {
  listInstallsAfter: (params: {
    listingId: string;
    after?: string;
    limit: number;
  }) => Promise<InstallRow[]>;
  disableListingCopies: (params: {
    listingId: string;
    targetType: ResourceType;
    after?: string;
    limit: number;
  }) => Promise<{ last: string; ids: string[] } | null>;
  setInstallsDisabled: (ids: string[]) => Promise<void>;
}
