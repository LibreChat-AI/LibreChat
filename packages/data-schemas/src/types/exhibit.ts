import type { Types } from 'mongoose';

/**
 * Standalone artifacts: stored entities with immutable versions, shared through
 * the ACL system. Unrelated to the `:::artifact` text directive in messages and
 * to channel response files, which also use the word "artifact" in this codebase;
 * the internal module is called `exhibit` to keep the three apart.
 */
export type ArtifactKind = 'html' | 'react' | 'document' | 'diagram';

/**
 * Who can see an artifact, as the widest kind of grant on it. Names and numbers stay out of it.
 * `link`: a public link follows the newest version, so anyone who has it sees a change at once.
 */
export type ArtifactAudience = 'owner' | 'users' | 'groups' | 'everyone' | 'link';

/** The version that an artifact was copied from. It may be gone, or closed to whoever has the copy. */
export interface ArtifactSource {
  artifactId: string;
  number: number;
}

/** Stored as text so that field names chosen by an artifact never become database paths. */
export interface StoredArtifactRow {
  id: string;
  revision: string;
  json: string;
}

export interface IArtifact {
  /** Public id. Version and blob rows reference it so they can be read in parallel with the row. */
  artifactId: string;
  /** Creator. Access is decided by ACL grants, never by this field. */
  author: Types.ObjectId;
  title: string;
  description?: string;
  kind: ArtifactKind;
  /** Number of the live version. `0` only until the first version is published. */
  currentVersion: number;
  /** Whether the page of the live version may make calls. */
  isLive?: boolean;
  /** Chosen at creation and kept across every code version. */
  records?: boolean;
  recordRevision?: string;
  /** Excluded from ordinary reads, including all queries that serve files to the sandbox. */
  rows?: StoredArtifactRow[];
  /** When a note was kept on it last, while there is one. Saves opening it a query. */
  notedAt?: Date;
  /** Notes are shown without the names of their authors. */
  hidesNames?: boolean;
  /** Highest number given to a person who kept notes without a name. */
  readerCount?: number;
  /** Highest version number handed to a writer, published or not. */
  lastNumber: number;
  /** Guards title and description edits; publishing is guarded by `currentVersion`. */
  revision: number;
  archivedAt?: Date;
  /** Only for its author: others may not know that the source exists. */
  copiedFrom?: ArtifactSource;
  /**
   * When the sweep looks whether anyone has access, set by the call that creates the artifact and
   * gone once it looked. Nobody has when that call ended before it recorded the owner.
   */
  checkAt?: Date;
  /** Set when deletion starts; the row is hidden from every read from then on. */
  deletingAt?: Date;
  tenantId?: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface IArtifactFile {
  path: string;
  size: number;
  sha256: string;
  blobId: Types.ObjectId;
  /**
   * Made from the other files and shown in their place. It is an entry here and not in a list of its
   * own, since the collector deletes content that no version names in `files`. Its path can be that
   * of a source, so a lookup by path has to choose between the two.
   */
  built?: true;
}

/**
 * How a version came about. `createdBy` is the person either way. The ids lead into a private
 * chat, so only that person may see them, not everyone who can see the artifact.
 */
export interface ArtifactOrigin {
  by: 'model' | 'person';
  model?: string;
  agentId?: string;
  conversationId?: string;
  messageId?: string;
  toolCallId?: string;
  /** Why the model made this version, in its own words. */
  reason?: string;
}

/**
 * What makes a version a live one: its page may make calls, or shows an artifact that may. It is
 * served more strictly.
 */
export interface ArtifactLive {
  /**
   * The calls as JSON text, because names in it can hold characters that a field cannot.
   * `NO_ARTIFACT_CALLS` when only an artifact inside the page makes any.
   */
  calls: string;
  /** The addresses in its files. Its page may ask to open these and no others. */
  links: string[];
}

/** An artifact that the page of a version shows inside itself. */
export interface ArtifactEmbed {
  /** What the page calls it. */
  name: string;
  artifactId: string;
  /** Absent for the live version, whichever that is. */
  version?: number;
  /** It may make its calls there. */
  live?: boolean;
}

export interface IArtifactVersion {
  artifactId: string;
  /** Unique per artifact and increasing, with gaps where a writer lost a race. */
  number: number;
  files: IArtifactFile[];
  /** Path of the file to open first. */
  entry: string;
  /** Without built files, unlike `totalSize`. */
  fileCount: number;
  totalSize: number;
  /** What built the files marked `built`. */
  toolchain?: string;
  live?: ArtifactLive;
  embeds?: ArtifactEmbed[];
  /** Labelled versions are never pruned. */
  label?: string;
  /** When a public link was made for this version. It is not pruned while the link names it. */
  linkedAt?: Date;
  /** See `isVersionPublished`: the live version may not carry this flag yet. */
  published: boolean;
  createdBy: { user: Types.ObjectId };
  /** The call that made this version, and the version that was live when it started. */
  call?: { key: string; base: number };
  origin?: ArtifactOrigin;
  tenantId?: string;
  createdAt: Date;
}

/**
 * A `pending` row is waiting for its upload. `ready` rows can be referenced by new versions. The collector moves a row to
 * `condemned` while it checks for references and to `doomed` once it has decided
 * to delete the content; `doomed` is final.
 */
export type ArtifactBlobState = 'pending' | 'ready' | 'condemned' | 'doomed';

/**
 * Where content too large for the database is stored. Recorded before the object is
 * written, so an upload that fails halfway can still be found and removed.
 */
export interface ArtifactStorage {
  source: string;
  filepath: string;
  storageKey?: string;
  storageRegion?: string;
  /** Owner segment of the object's path: whoever wrote it, even after that account is gone. */
  userId: string;
}

/** Text, or the bytes of a file that is not valid UTF-8. Only text can be stored in the database. */
export type ArtifactContent = string | Buffer;

export interface ArtifactObject {
  storage: ArtifactStorage;
  write: (content: ArtifactContent) => Promise<void>;
}

/** Picks the place for one object without writing it. Names are never used twice. */
export type ReserveArtifactObject = (name: string) => Promise<ArtifactObject>;

/** Content of one or more identical files within a single artifact. */
export interface IArtifactBlob {
  artifactId: string;
  sha256: string;
  size: number;
  /** Set when the content is stored in this row. */
  content?: string;
  /** Set when the content is stored elsewhere. */
  storage?: ArtifactStorage;
  state: ArtifactBlobState;
  /** Token of the collector deciding about this row. */
  claim?: string;
  /** State to return to if the row turns out to be in use. */
  prior?: 'pending' | 'ready';
  /** Earliest time the collector may examine this row. Absent while nothing can have orphaned it. */
  checkAt?: Date;
  tenantId?: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * What was found out when a version was displayed. `blank` drew nothing, `timeout` never answered.
 * `declined` is only in a row of the source of that name.
 */
export type ArtifactReportStatus = 'ok' | 'blank' | 'errors' | 'timeout' | 'declined';

/**
 * Where it comes from. A row of its own for each, so that one does not replace the other.
 * `declined` is a client that a run asked and that does not display the version. Its `renderId` is
 * the id of the question, so that an old no is not taken for an answer to a new one.
 */
export type ArtifactReportSource = 'viewer' | 'declined';

/** Written by the page itself, so every text in it is as untrusted as the artifact. */
export interface ArtifactReport {
  status: ArtifactReportStatus;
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
}

/** The last report of one person about one version. Others who see the artifact do not see it. */
export interface IArtifactReport extends ArtifactReport {
  artifactId: string;
  number: number;
  user: Types.ObjectId;
  source: ArtifactReportSource;
  /** Tells one display from the next, so that an old report is not taken for an answer. */
  renderId: string;
  /** When the row is removed. Whoever saves a report decides how long it is kept. */
  expiresAt: Date;
  tenantId?: string;
  createdAt: Date;
  updatedAt: Date;
}

/** One call that a person was asked about. */
export interface ArtifactAnsweredCall {
  /** Digest of the call as the version declares it, which says nothing about their servers. */
  call: string;
  /** Digest of everything they were shown about it. If any of it changes, they are asked again. */
  seen: string;
  isAllowed: boolean;
}

/** What a person has answered for all calls of a page together. */
export interface ArtifactConsentAnswer {
  /** Digest of who publishes the page and of all calls it declares. */
  page: string;
  calls: ArtifactAnsweredCall[];
  /** When they are asked again. Answering for another page does not change it. */
  expiresAt: Date;
}

/** What one person allows the pages of an artifact to do for them. */
export interface ArtifactConsent {
  /** The latest first. */
  answers: ArtifactConsentAnswer[];
  /** Another one each time it is saved. */
  revision: string;
}

export interface IArtifactConsent extends ArtifactConsent {
  /** The end of the answer that lasts longest. */
  expiresAt: Date;
  artifactId: string;
  user: Types.ObjectId;
  tenantId?: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface ArtifactConsentKey {
  artifactId: string;
  user: string;
}

/** What the page has at a place, as its script tells it. */
export interface ArtifactMarkupElement {
  /** Its tag, with its id and classes. */
  name: string;
  text?: string;
}

/** One mark of a drawing. */
export interface ArtifactMarkupMark {
  type: 'pen' | 'box' | 'arrow' | 'pin';
  /** Left, top, width and height in thousandths of what was visible. For an arrow, its tip. */
  box: number[];
  /** Written by the page, so as untrusted as the artifact. Absent where no script can tell. */
  element?: ArtifactMarkupElement;
  inside?: ArtifactMarkupElement[];
}

/**
 * Where a person marked a version, for the agent that reads their message. The message names it by
 * its id and has their notes, which are not here. It ends with the chats that the message is in.
 */
export interface IArtifactMarkup {
  markupId: string;
  artifactId: string;
  number: number;
  user: Types.ObjectId;
  /** Width and height of what was visible, in CSS pixels. */
  size: number[];
  marks: ArtifactMarkupMark[];
  /** The chats it was sent in. */
  chats: string[];
  /** Until it is sent. */
  expiresAt?: Date;
  /** Where the deployment limits how long a drawing lasts. */
  endsAt?: Date;
  /** When to look whether its chats are still there. */
  checkAt?: Date;
  tenantId?: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * One note that a person has kept on a version, with its mark. Everybody who sees the artifact reads
 * it, and the author of the page may be one of them. So nothing here was written by the page, and the
 * positions that come from it are in coarse steps.
 */
export interface IArtifactNote {
  noteId: string;
  artifactId: string;
  number: number;
  user: Types.ObjectId;
  /** Width and height of what was visible, in CSS pixels. */
  size: number[];
  type: ArtifactMarkupMark['type'];
  /** Across and down, in thousandths of what was visible. */
  points: number[][];
  /**
   * How far the page was scrolled there, in pixels. With `isInPart`, the part of it as well. With
   * `isFixed`, the part alone, if anything.
   */
  scroll: number;
  isInPart?: boolean;
  isFixed?: boolean;
  note?: string;
  /**
   * The author was told that others see their name. Never changed later, and without it the name
   * is shown to nobody.
   */
  isNamed?: boolean;
  /** Stands for the author where they were told that their name is not shown. */
  reader?: number;
  tenantId?: string;
  createdAt: Date;
}

export type LeanArtifactNote = IArtifactNote & { _id: Types.ObjectId };

export type ArtifactNoteMark = Pick<
  IArtifactNote,
  'type' | 'points' | 'scroll' | 'isInPart' | 'isFixed' | 'note'
>;

export interface KeepArtifactNotesInput {
  artifactId: string;
  number: number;
  user: string;
  size: number[];
  isNamed: boolean;
  marks: ArtifactNoteMark[];
  /** The most notes on the artifact, and of this person there. */
  limits: { all: number; each: number };
}

export type LeanArtifactMarkup = IArtifactMarkup & { _id: Types.ObjectId };

export type SaveArtifactMarkupInput = Pick<
  IArtifactMarkup,
  'artifactId' | 'number' | 'size' | 'marks' | 'endsAt'
> & { user: string };

/**
 * The public address of an artifact. Whoever has it may look, without an account. There is one for
 * each artifact at most, so that its owner sees at a glance whether the artifact is public.
 */
export interface IArtifactLink {
  /** What the address ends in, and all that keeps the artifact from strangers. */
  linkId: string;
  artifactId: string;
  /** Absent for the live version, whichever that is. */
  version?: number;
  /** Who chose its present state. It works only while this person may make the artifact public. */
  publishedBy: Types.ObjectId;
  /** Grows with every change, so that nobody replaces a state they have not seen. */
  revision: number;
  /** When the link ends and the row is removed. Absent for no end. */
  expiresAt?: Date;
  /** When that end, or none, was chosen. A limit on how long links last counts from here. */
  endChosenAt: Date;
  tenantId?: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface SaveArtifactLinkInput {
  artifactId: string;
  /** The link that the person saw, or null if there was none. Anything else is a conflict. */
  seen: Pick<IArtifactLink, 'linkId' | 'revision'> | null;
  version?: number;
  /** Null for no end. Left out, the end of an existing link stays as it is. */
  expiresAt?: Date | null;
  publishedBy: string | Types.ObjectId;
  /** Gives it another address. The one from before stops working. */
  replace?: boolean;
}

export type SaveArtifactLinkFailure =
  | { code: 'version_not_found' }
  | { code: 'link_conflict'; current: LeanArtifactLink | null };

export type LeanArtifactLink = IArtifactLink & { _id: Types.ObjectId };

export interface ArtifactReportKey {
  artifactId: string;
  number: number;
  user: string | Types.ObjectId;
  source: ArtifactReportSource;
}

/** What a run that has asked for a report finds. */
export interface ArtifactAnswer {
  report: LeanArtifactReport | null;
  declined: boolean;
}

export type SaveArtifactReportInput = ArtifactReportKey &
  Pick<IArtifactReport, 'renderId' | 'expiresAt'> & { report: ArtifactReport };

export type LeanArtifactReport = IArtifactReport & { _id: Types.ObjectId };
export type LeanArtifact = IArtifact & { _id: Types.ObjectId };
export type LeanArtifactVersion = IArtifactVersion & { _id: Types.ObjectId };
export type LeanArtifactBlob = IArtifactBlob & { _id: Types.ObjectId };
export type ArtifactVersionSummary = Omit<LeanArtifactVersion, 'files' | 'live' | 'embeds'>;

export interface ArtifactSnapshot {
  artifact: LeanArtifact;
  version: LeanArtifactVersion;
}

export interface ArtifactPublication extends ArtifactSnapshot {
  /** The same call had already made this version live. `artifact` can be at a later one. */
  replayed?: true;
}

export interface ArtifactLimits {
  /**
   * Bytes in one added or replaced file. Files carried over from an earlier version
   * are exempt: they store nothing new, and after the limit is lowered they would
   * otherwise block every unrelated edit. The other limits cover the whole version.
   */
  fileSize: number;
  /** Bytes across all files of one version. */
  versionSize: number;
  /** Files in one version. */
  files: number;
  /** Newest published versions kept per artifact. Older labelled versions are kept as well. */
  versions: number;
  /** Labelled versions per artifact. */
  labelled: number;
  /** Files of one publish that are uploaded to file storage at the same time, at least 1. */
  uploads: number;
}

export type ArtifactInputCode =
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
  | 'entry_not_found';

export type ArtifactInputFailure = { code: ArtifactInputCode; path?: string };

/** One reason why the sources do not build. Its texts repeat them, so they are as untrusted. */
export interface ArtifactBuildError {
  code: string;
  message: string;
  path?: string;
  line?: number;
  column?: number;
  /** The package that cannot be imported, and those that can. */
  package?: string;
  available?: string[];
}

export type ArtifactBuildFailure =
  | { code: 'build_failed'; errors: ArtifactBuildError[] }
  /** Nothing is known about the sources: there was nothing to build them with. */
  | { code: 'build_unavailable' };

export type ArtifactFailure =
  | ArtifactInputFailure
  | ArtifactBuildFailure
  | { code: 'not_found' }
  | { code: 'version_not_found' }
  | { code: 'version_conflict'; current: ArtifactSnapshot }
  | { code: 'revision_conflict'; current: LeanArtifact };

export type ArtifactResult<T, E = ArtifactFailure> =
  | { ok: true; value: T }
  | { ok: false; error: E };

export interface ArtifactFileInput {
  path: string;
  content: ArtifactContent;
}

/**
 * A file whose content is stored elsewhere and loaded when its turn to be written comes, so that
 * the files of a large artifact are never all in memory. Size and hash are trusted.
 */
export interface ArtifactFileSource {
  path: string;
  size: number;
  sha256: string;
  load: () => Promise<ArtifactContent>;
}

/** What a build returns. One of the files is `ARTIFACT_BUNDLE_ENTRY`. */
export interface ArtifactBundle {
  toolchain: string;
  files: ArtifactFileInput[];
}

/** The complete sources of a version. Those it carries over are named by where they are stored. */
export interface ArtifactSources {
  entry: string;
  files: (IArtifactFile | ArtifactFileInput | ArtifactFileSource)[];
}

/**
 * Runs once the input is known to fit the limits and before anything is written. A version whose
 * sources are unchanged keeps its built files, and then it does not run.
 */
export type BuildArtifact = (
  sources: ArtifactSources,
) => Promise<ArtifactResult<ArtifactBundle, ArtifactBuildFailure | { code: 'version_not_found' }>>;

export interface CreateArtifactInput {
  records?: true;
  author: string | Types.ObjectId;
  title: string;
  description?: string;
  kind: ArtifactKind;
  files: (ArtifactFileInput | ArtifactFileSource)[];
  entry?: string;
  copiedFrom?: ArtifactSource;
  /** For a kind that is not shown as it is written. */
  build?: BuildArtifact;
  /** Built files that come along from another version, with what built them. */
  bundle?: { toolchain: string; files: (ArtifactFileInput | ArtifactFileSource)[] };
  live?: ArtifactLive;
  embeds?: ArtifactEmbed[];
  /**
   * Looks at content that is still to be loaded. Runs once the input is known to fit the limits,
   * before anything is written. What it throws ends the call.
   */
  screen?: () => Promise<void>;
  /**
   * Names one call, for callers that may repeat it. A repetition has the same input and returns
   * what the first one made, or finishes it. The key decides the artifact's id.
   */
  callKey?: string;
  origin?: ArtifactOrigin;
}

export interface PublishArtifactInput {
  artifactId: string;
  user: string | Types.ObjectId;
  /** The live version the writer started from. A different live version is a conflict. */
  baseVersion: number;
  /** Version whose files this one starts from; defaults to `baseVersion`. */
  from?: number;
  /** Files to add, or to replace by exact path. */
  files?: ArtifactFileInput[];
  remove?: string[];
  entry?: string;
  label?: string;
  title?: string;
  build?: BuildArtifact;
  /**
   * The calls of a live version. Null takes them away. Left out, they are those of the version
   * that this one starts from.
   */
  calls?: string | null;
  /** The artifacts the page shows. Null and left out mean the same as for `calls`. */
  embeds?: ArtifactEmbed[] | null;
  /** Finds `ArtifactLive.links`. Runs like `build`, and only for a live version. */
  findLinks?: (
    sources: ArtifactSources,
  ) => Promise<ArtifactResult<string[], { code: 'version_not_found' }>>;
  /** See `CreateArtifactInput`. */
  callKey?: string;
  origin?: ArtifactOrigin;
}

export interface UpdateArtifactInput {
  artifactId: string;
  expectedRevision: number;
  title?: string;
  /** An empty string clears the description. */
  description?: string;
}

export interface LabelArtifactInput {
  artifactId: string;
  number: number;
  /** `null` clears the label. */
  label: string | null;
}

export interface ListArtifactsParams {
  /** Ids the caller may view, from the ACL. */
  accessibleIds: Types.ObjectId[];
  author?: string | Types.ObjectId;
  excludeAuthor?: string | Types.ObjectId;
  archived?: boolean;
  /** Part of the title, in any case. */
  query?: string;
  /** Only artifacts with a version that was made in this conversation and became live. */
  conversationId?: string;
  limit?: number;
  cursor?: string | null;
}

export interface ListArtifactsResult {
  artifacts: LeanArtifact[];
  nextCursor: string | null;
}

export interface ListArtifactVersionsResult {
  versions: ArtifactVersionSummary[];
  /** Pass as `before` to read the next page. */
  nextBefore: number | null;
}
