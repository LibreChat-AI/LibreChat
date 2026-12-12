/**
 * The artifact library: an artifact published from a chat as a snapshot that no longer depends on
 * the conversation. Access to an item goes through the ACL (`ResourceType.PUBLISHED_ARTIFACT`).
 */

/** Artifact types an item can hold: the kinds the artifact panel renders from a message. */
export const LIBRARY_ARTIFACT_TYPES = [
  'text/html',
  'application/vnd.react',
  'image/svg+xml',
  'application/vnd.mermaid',
  'text/markdown',
] as const;

export type LibraryArtifactType = (typeof LIBRARY_ARTIFACT_TYPES)[number];

/** Other spellings of the same types, as the artifact panel reads them from a model's reply. */
const LIBRARY_ARTIFACT_TYPE_ALIASES: Record<string, LibraryArtifactType> = {
  'application/vnd.ant.react': 'application/vnd.react',
  'application/vnd.code-html': 'text/html',
  'text/md': 'text/markdown',
  'image/svg': 'image/svg+xml',
  react: 'application/vnd.react',
  html: 'text/html',
  markdown: 'text/markdown',
  md: 'text/markdown',
  mermaid: 'application/vnd.mermaid',
  svg: 'image/svg+xml',
};

/** The library type of an artifact type attribute, or `null` when the library does not take it. */
export function toLibraryArtifactType(type: unknown): LibraryArtifactType | null {
  if (typeof type !== 'string') {
    return null;
  }
  const key = type.trim().toLowerCase();
  if ((LIBRARY_ARTIFACT_TYPES as readonly string[]).includes(key)) {
    return key as LibraryArtifactType;
  }
  return Object.prototype.hasOwnProperty.call(LIBRARY_ARTIFACT_TYPE_ALIASES, key)
    ? LIBRARY_ARTIFACT_TYPE_ALIASES[key]
    : null;
}

export const LIBRARY_TITLE_MAX_LENGTH = 120;
export const LIBRARY_DESCRIPTION_MAX_LENGTH = 1000;
/** Largest artifact a library item holds unless `interface.artifactLibrary.maxBytes` sets one. */
export const LIBRARY_DEFAULT_MAX_BYTES = 1024 * 1024;

/** Why a publish was refused. The client maps each code to its own message. */
export const LibraryErrorCodes = {
  invalidRequest: 'invalid_request',
  titleRequired: 'title_required',
  messageNotFound: 'message_not_found',
  temporaryChat: 'temporary_chat',
  artifactNotFound: 'artifact_not_found',
  unsupportedType: 'unsupported_type',
  incomplete: 'artifact_incomplete',
  empty: 'artifact_empty',
  tooLarge: 'artifact_too_large',
  itemNotFound: 'item_not_found',
  forbidden: 'forbidden',
} as const;

export type LibraryErrorCode = (typeof LibraryErrorCodes)[keyof typeof LibraryErrorCodes];

/** A non-success answer of the library API. `error` is a short English fallback. */
export interface LibraryErrorResponse {
  code: LibraryErrorCode;
  error: string;
  /** With `artifact_too_large`: the largest artifact an item may hold, in bytes. */
  maxBytes?: number;
}

/**
 * The keys the artifact panel identifies an artifact of a message by: its `identifier`, `type`
 * and `title` attributes, with the panel's defaults for a missing one.
 */
export interface ArtifactSelector {
  identifier: string;
  type: string;
  title: string;
}

export interface PublishArtifactRequest {
  messageId: string;
  artifact: ArtifactSelector;
  title: string;
  description?: string;
}

export interface PublishedArtifact {
  id: string;
  title: string;
  description?: string;
  type: LibraryArtifactType;
  authorName: string;
  /** The person asking published it. */
  isOwner: boolean;
  /** Size of the content, in bytes. */
  size: number;
  createdAt: string;
  updatedAt: string;
}

export interface PublishedArtifactDetail extends PublishedArtifact {
  content: string;
  identifier?: string;
  /** The author, or a holder of the library's management capability. */
  canUnpublish: boolean;
  /** Where it was published from; sent to its author only. */
  source?: { conversationId: string; messageId: string };
}

/** `mine` lists what the person published; `all` lists every item, for holders of the
 * library's management capability. */
export type LibraryScope = 'mine' | 'all';

export interface PublishedArtifactsParams {
  search?: string;
  type?: LibraryArtifactType;
  scope?: LibraryScope;
  cursor?: string;
  limit?: number;
}

export interface PublishedArtifactsPage {
  artifacts: PublishedArtifact[];
  nextCursor: string | null;
  /** The person may list every item (`scope: 'all'`). */
  canListAll: boolean;
}
