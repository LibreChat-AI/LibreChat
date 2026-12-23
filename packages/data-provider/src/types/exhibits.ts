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
  /** Files that were built from these are not among them, but `totalSize` has their bytes. */
  fileCount: number;
  totalSize: number;
  label?: string;
  createdBy: { user: string };
  createdAt: string;
};

export type TArtifactVersion = TArtifactVersionSummary & {
  files: { path: string; size: number; sha256: string }[];
  /** Only a version with calls of its own has this. */
  live?: TArtifactLive;
};

/** What a page may fill in when it makes a call. There is no free text on purpose. */
export type TLiveParam =
  | { type: 'enum'; values: (string | number)[] }
  | { type: 'boolean' }
  /** A day such as `2026-01-31`. Both ends count. */
  | { type: 'date'; min: string; max: string }
  | { type: 'integer'; min: number; max: number };

/** One call of an MCP tool that a page may make. */
export type TLiveCall = {
  server: string;
  tool: string;
  /** Sent as they are. The page cannot see or change them. */
  arguments: Record<string, unknown>;
  /** The other arguments, by name. */
  params: Record<string, TLiveParam>;
  /** Seconds after which an open page makes the call again. */
  refresh?: number;
};

/** The calls that the page of a version may make, by the name that the page uses for each. */
export type TArtifactLive = { calls: Record<string, TLiveCall> };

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
  live?: TArtifactLive;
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
  /** Null takes the calls away. Left out, they are those of the version this one starts from. */
  live?: TArtifactLive | null;
};

/** Makes an artifact of the person's own from one version of another. */
export type TCopyArtifact = {
  version: number;
  /** Title of the copy. Left out, it has the title of the source. */
  title?: string;
  /** Made up by the sender for each copy. The same one again returns the copy it made. */
  key?: string;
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
  /** What it was copied from. Only for whoever made the copy, while they may still see it. */
  source?: { artifactId: string; title: string };
};

/** A version by its number, or whichever is the newest when the server is asked. */
export type TArtifactVersionRef = number | 'live';

/** Where a version can be seen. Whoever has `url` can read that version until it expires. */
export type TArtifactAddress = TArtifactDetail & { url: string; expiresAt: string };

/** The public link of an artifact, as people who may share it see it. */
export type TArtifactLink = {
  /** The secret part of the address `/share/artifact/:linkId`. */
  linkId: string;
  /** Names this state of the link; sent back with a change. */
  revision: number;
  /** Null when it follows the newest version. */
  version: number | null;
  /** Null when it has no end. */
  expiresAt: string | null;
  createdAt: string;
};

/** Null: the artifact has no public link. */
export type TArtifactLinkState = { link: TArtifactLink | null };

export type TSaveArtifactLink = {
  /** The link on the person's screen, or null when there was none. */
  seen: Pick<TArtifactLink, 'linkId' | 'revision'> | null;
  /** Null to follow the newest version. */
  version: number | null;
  /** Days from now, or null for no end. Left out, the end stays as it is. */
  days?: number | null;
  /** Gives the artifact another address. The old one stops working. */
  replace?: boolean;
};

/** What a chat's owner is told before sharing it: artifacts in it, and those they may share. */
export type TChatArtifacts = { shown: number; allowed: number };

/**
 * What a public link shows a visitor, or a shared chat its reader. Nothing names a person, a tenant
 * or the artifact's id.
 */
export type TPublicArtifact = {
  title: string;
  kind: TArtifactKind;
  /** The signed address of the content, on the artifact host. */
  url: string;
  /** When that address ends; ask again before. */
  expiresAt: string;
};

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
  | 'links_disabled'
  | 'link_conflict'
  | 'invalid_end'
  | 'too_many_links'
  /** The sources do not build. Nothing was saved. */
  | 'build_failed'
  /** This server cannot build now, or not at all. Says nothing about the sources. */
  | 'build_unavailable'
  /** Live artifacts are switched off, or not for this person. */
  | 'live_disabled'
  /** The calls of a live artifact are not written as they should be, or its kind has none. */
  | 'invalid_live'
  | 'server_error';

/** One reason why the sources of an artifact do not build. Its texts repeat the sources. */
export type TArtifactBuildError = {
  code: string;
  message: string;
  path?: string;
  line?: number;
  column?: number;
  /** The package that cannot be imported, and those that can. */
  package?: string;
  available?: string[];
};

export type TArtifactError = {
  error: {
    code: TArtifactErrorCode;
    /** The file the error is about. */
    path?: string;
    /** Set on conflicts: the state to start over from. */
    current?: TArtifactView;
    /** Set on `link_conflict`: the link as it is now, or null when it was withdrawn. */
    link?: TArtifactLink | null;
    /** Set on `build_failed` and `invalid_live`. */
    errors?: TArtifactBuildError[];
    /** Set on `invalid_end`: the most days a link may last. */
    maxDays?: number;
  };
};
