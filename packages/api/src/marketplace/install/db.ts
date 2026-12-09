import type {
  InstallState,
  ListingKind,
  ResourceType,
  TListingCard,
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
  error?: { code: string };
}

export interface InstallPrincipal {
  principalType: string;
  principalId?: string;
}

/** The approved version an install is built from, as far as the service reads it. */
export interface InstallableVersion {
  _id: Ref;
  version: number;
  payload: Record<string, unknown>;
  files?: Array<{ path: string; sha256: string }>;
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
  /** The installed version number. */
  version?: number;
  latest?: { version: number };
}

/** The database methods the install service calls; the data-schemas methods object satisfies it. */
export interface InstallDb {
  getInstall: (userId: string, listingId: string) => Promise<InstallRow | null>;
  getListing: (
    id: string,
    options?: { primary?: boolean },
  ) => Promise<{ state: string; kind: ListingKind } | null>;
  getInstallStatus: (userId: string, listingId: string) => Promise<InstallStatus>;
  getInstallableListing: (
    id: string,
    viewer: { userId: string; principals: () => Promise<InstallPrincipal[]> },
    options?: { primary?: boolean },
  ) => Promise<InstallableResult>;
  beginInstall: (input: {
    userId: string;
    listingId: string;
    versionId: string;
    targetType: ResourceType;
    idempotencyKey: string;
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
    error?: { code: string };
  }) => Promise<InstallRow | null>;
  deleteInstall: (id: string) => Promise<boolean>;
  recountListingInstalls: (listingId: string) => Promise<number>;
}
