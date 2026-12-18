/**
 * Standalone artifacts, the entries of the artifact library. Unrelated to artifacts
 * written inside a message, which have no server-side record.
 */
export type TArtifactKind = 'html' | 'react' | 'document' | 'diagram';

export type TArtifact = {
  /** Resource id, for the permission routes. Every other route takes `artifactId`. */
  _id: string;
  artifactId: string;
  title: string;
  description?: string;
  kind: TArtifactKind;
  author: string;
  currentVersion: number;
  /** Send as `expectedRevision` when changing the title or description. */
  revision: number;
  /** Permission bits the caller holds. `0` for someone who only manages artifacts. */
  permissions: number;
  /** The caller may archive and delete it because they manage artifacts, not by a grant. */
  managed?: true;
  archivedAt?: string;
  createdAt: string;
  updatedAt: string;
};

export type TArtifactVersionSummary = {
  number: number;
  /** Path of the file to open first. */
  entry: string;
  fileCount: number;
  totalSize: number;
  label?: string;
  createdBy: { user: string };
  createdAt: string;
};

export type TArtifactVersion = TArtifactVersionSummary & {
  files: { path: string; size: number; sha256: string }[];
};

export type TArtifactFileInput = {
  path: string;
  content: string;
  /** How `content` is encoded. Files that are not text need `base64`. Defaults to `utf8`. */
  encoding?: 'utf8' | 'base64';
};

export type TCreateArtifact = {
  title: string;
  description?: string;
  kind: TArtifactKind;
  files: TArtifactFileInput[];
  entry?: string;
};

export type TPublishArtifact = {
  /** The live version this change was made from. Another live version is a conflict. */
  baseVersion: number;
  /** Version to start from instead, which restores its files. */
  from?: number;
  /** Files to add, or to replace by path. */
  files?: TArtifactFileInput[];
  remove?: string[];
  entry?: string;
  label?: string;
  title?: string;
};

export type TUpdateArtifact = {
  expectedRevision: number;
  title?: string;
  /** An empty string clears the description. */
  description?: string;
};

export type TArtifactDetail = { artifact: TArtifact; version: TArtifactVersion };
/** `version` is null for a caller who may see the artifact but not its content. */
export type TArtifactView = {
  artifact: TArtifact;
  version: TArtifactVersion | null;
  /** Name of whoever made it. Only for someone who manages artifacts and may not see this one. */
  owner?: string;
};

/** A version by its number, or whichever is the newest when the server is asked. */
export type TArtifactVersionRef = number | 'live';

/** Where a version can be seen. Whoever has `url` can read that version until it expires. */
export type TArtifactAddress = TArtifactDetail & { url: string; expiresAt: string };

/**
 * What was found out when a version was displayed. The page writes it itself, so its texts are as
 * untrusted as the artifact.
 */
export type TArtifactFindings = {
  /** `blank`: nothing to see. `timeout`: the page never answered. */
  status: 'ok' | 'blank' | 'errors' | 'timeout';
  errors: { message: string; path?: string; line?: number }[];
  /** Files and addresses that the page asked for and did not get. */
  failedRequests: { url: string; reason: string }[];
  /** What the policy of the page refused. */
  violations: { directive: string; url: string }[];
  signals?: {
    textLength: number;
    elements: number;
    emptyCanvases: number;
    overflows: boolean;
    /** Milliseconds until there was something to see. */
    firstContent?: number;
  };
};

/** `renderId` is made up by the sender for each display. */
export type TArtifactReport = TArtifactFindings & { renderId: string };

/** Answers a run that waits for a report: this client does not display the version. */
export type TArtifactDecline = {
  /** The `ask` of the event that is answered. */
  renderId: string;
  declined: true;
};

export type TArtifactListParams = {
  scope?: 'mine' | 'shared' | 'all';
  archived?: boolean;
  /** Part of the title. */
  query?: string;
  limit?: number;
  cursor?: string;
};

/** `owner` and `everyone` are only told about what others have shared. */
export type TArtifactEntry = TArtifact & {
  /** Name of whoever made it. Absent if they have none, or no account any more. */
  owner?: string;
  /** It is shared with everyone, and not only with this person. */
  everyone?: true;
};
export type TArtifactList = { data: TArtifactEntry[]; nextCursor: string | null };

export type TArtifactVersionListParams = { limit?: number; before?: number };
export type TArtifactVersionList = {
  data: TArtifactVersionSummary[];
  /** Send as `before` for the next page. */
  nextBefore: number | null;
};

export type TArtifactErrorCode =
  | 'invalid_request'
  | 'invalid_encoding'
  | 'invalid_title'
  | 'invalid_description'
  | 'invalid_label'
  | 'invalid_reason'
  | 'invalid_path'
  | 'duplicate_path'
  | 'file_not_found'
  | 'file_too_large'
  | 'version_too_large'
  | 'too_many_files'
  | 'too_many_labels'
  | 'no_files'
  | 'entry_required'
  | 'entry_not_found'
  | 'artifact_limit'
  | 'forbidden'
  | 'not_found'
  | 'version_not_found'
  | 'version_conflict'
  | 'revision_conflict'
  /** This server has no address to show artifacts from. */
  | 'view_unavailable'
  | 'report_too_large'
  | 'too_many_reports'
  | 'server_error';

export type TArtifactError = {
  error: {
    code: TArtifactErrorCode;
    /** The file the error is about. */
    path?: string;
    /** Set on conflicts: the state to start over from. */
    current?: TArtifactView;
  };
};
