import { z } from 'zod';
import type { ListingCapability, ListingKind } from './marketplace';
import { AGENT_DEPENDENCIES_CEILING } from './marketplace';

/** Where an install is: `pending` while its copy is being made, `failed` carries an error code. */
export const INSTALL_STATES = [
  'pending',
  'active',
  'needs_auth',
  'failed',
  'orphaned',
  'disabled',
] as const;
export type InstallState = (typeof INSTALL_STATES)[number];

/** An agent carries up to the ceiling in skills and in MCP servers, each; the map names them all. */
const MAX_DEPENDENCY_VERSIONS = 2 * AGENT_DEPENDENCIES_CEILING;

/** The version id each dependency listing was shown at; a dependency applies that version or none. */
const dependencyVersionsSchema = z
  .record(z.string().max(64), z.string().max(64))
  .refine((versions) => Object.keys(versions).length <= MAX_DEPENDENCY_VERSIONS);

/** The client's key for one install attempt; a retry with the same key makes no second copy. */
export const installListingRequestSchema = z
  .object({
    idempotencyKey: z.string().min(1).max(128),
    versionId: z.string().max(64).optional(),
    dependencies: dependencyVersionsSchema.optional(),
  })
  .strict();
/** `versionId` is the version the user reviewed; when it is not the one applied, nothing changes. */
export const updateListingRequestSchema = z
  .object({
    versionId: z.string().max(64).optional(),
    dependencies: dependencyVersionsSchema.optional(),
  })
  .strict();
export const uninstallListingRequestSchema = z
  .object({
    deleteCopy: z.boolean().default(false),
    /** The copy the caller saw; a different one under the lock (a reinstall since) is a conflict. */
    targetId: z
      .string()
      .regex(/^[a-f0-9]{24}$/i)
      .optional(),
  })
  .strict();

export type TInstallListingRequest = z.infer<typeof installListingRequestSchema>;
export type TUpdateListingRequest = z.input<typeof updateListingRequestSchema>;
export type TUninstallListingRequest = z.input<typeof uninstallListingRequestSchema>;

/** What an uninstall did with the copy: deleted, kept (asked to delete without the right to), or none to keep. */
export type UninstallCopy = 'deleted' | 'kept' | 'none';

export interface TUninstallListingResponse {
  ok: true;
  copy: UninstallCopy;
}

/**
 * Where one dependency of a listing stands for the caller: `installed` at or above the version
 * the listing needs, `installable` (an install or an update the install runs first), or
 * `unavailable` (removed, hidden from the caller, or its latest version is below what is needed).
 */
export type RequirementState = 'installed' | 'installable' | 'unavailable';

export interface TListingRequirement {
  listingId: string;
  kind?: string;
  /** The dependency's card name; absent when the caller cannot see the listing. */
  name?: string;
  minVersion: number;
  state: RequirementState;
  /** An unavailable listing the user could otherwise install if their role allowed it. */
  forbidden?: boolean;
  /** The version an install of the dependency would apply, sent back as the one the user reviewed. */
  versionId?: string;
  /** What the dependency's version may do, shown before the user confirms; absent when it cannot be seen. */
  capabilities?: ListingCapability[];
  /** A skill the install switches on for the user, beyond the agent itself. */
  activates?: boolean;
}

/** The caller's install of one listing and whether a newer approved version is waiting. */
export interface TListingInstall {
  installed: boolean;
  state?: InstallState;
  /** The resource the install created: a prompt group or skill id. */
  targetId?: string;
  /** The installed version number. */
  version?: number;
  /** The stable failure code behind `failed`. */
  error?: { code: string; kind?: ListingKind };
  latestVersion?: number;
  updateAvailable: boolean;
  /** An update stopped part way: the copy mixes versions until it is retried or the repair sweep finishes it. */
  updateIncomplete?: boolean;
  /** MCP installs: the marketplace server's name, the identity the client connects to. */
  serverName?: string;
  /** The installed agent editor and the servers on that copy still awaiting credentials. */
  agentSetup?: { agentId: string; servers: string[] };
  /** What the listing's latest version needs installed first, for the install dialog. */
  requirements?: TListingRequirement[];
}
