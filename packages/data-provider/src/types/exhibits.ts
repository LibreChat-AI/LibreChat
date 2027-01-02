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
  /** The page of the current version reads live data. */
  isLive?: true;
  /** The signed-in viewer may open this app's shared records. */
  records?: true;
  /** Somebody has kept notes on it. */
  isNoted?: true;
  /** Notes on it are shown without names. */
  hidesNames?: true;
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
  /** For a version whose page makes calls, or, without any, for one that shows a live artifact. */
  live?: TArtifactLive;
  embeds?: TArtifactEmbeds;
};

/** An artifact that a page shows inside itself, to whoever may open it. */
export type TArtifactEmbed = {
  artifact: string;
  /** With `newest`, whoever changes that artifact changes what the page shows. */
  version: number | 'newest';
  /** It may read live data there. The whole page is then served as strictly as a live one. */
  live?: boolean;
};

/** The artifacts that the page of a version shows, by the name that the page uses for each. */
export type TArtifactEmbeds = Record<string, TArtifactEmbed>;

/**
 * What is shown in one of these places. `isShown` is false for every reason there is, so that
 * nobody learns whether there is such an artifact.
 */
export type TArtifactSlot =
  | { isShown: false }
  | {
      isShown: true;
      title: string;
      kind: TArtifactKind;
      url: string;
      /** The only address that the frame around it may be led to, or with a slash all below it. */
      scope: string;
      expiresAt: string;
      /** The page cannot say that it is there, because it is no page. */
      isPlain?: true;
      /** The only addresses that it may ask to open. Without this, any. */
      links?: string[];
      /** Only for a signed-in person. */
      artifactId?: string;
      version?: number;
      /** Its calls may be answered here, and these are all that it has. */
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

/** Why a page gets no result. This is all that it learns. */
export type TLiveCode =
  /** Live artifacts are switched off. */
  | 'off'
  /** No such call, tool or server for this person, or a rule of the deployment is against it. */
  | 'not_allowed'
  /** The person has not agreed to this call. */
  | 'declined'
  /** The person has to sign in to the server, or to give it a value. */
  | 'needs_connection'
  /** They have to sign in to LibreChat with the company account. A page gets `needs_connection`. */
  | 'sign_in'
  /** Too many calls. Trying again later helps. */
  | 'busy'
  | 'timeout'
  | 'too_large'
  | 'invalid_params'
  | 'failed';

/** What a page gets of a tool's result. */
export type TLiveResult = {
  content: { type: 'text'; text: string }[];
  structuredContent?: Record<string, unknown>;
};

/** Calls of one page that are sent together. */
export type TLiveRequest = { calls: { name: string; params?: Record<string, unknown> }[] };

export type TLiveAnswer =
  | { ok: true; result: TLiveResult }
  /** `isFinal`: asking again brings the same until something has changed. A page is not told. */
  | { ok: false; code: TLiveCode; isFinal?: true };

/**
 * The answer to a `TLiveRequest`, one JSON text in each line: first whose data it is, then the
 * answers by their place in the request, in the order in which they are ready.
 */
export type TLiveLine = { user: string } | ({ index: number } & TLiveAnswer);

/** One call that a person can agree to, with everything there is to know about it. */
export type TLiveOffer = Pick<TLiveCall, 'server' | 'tool' | 'arguments' | 'params'> & {
  /** What the page calls it. */
  name: string;
  /** `other`: somebody else can decide what the server does. */
  owner: 'deployment' | 'viewer' | 'other';
  /** Who made the server, when it is `other` and somebody else made it. */
  ownerName?: string;
  /** The server does not know who asks: all people use it with the same account. */
  isShared: boolean;
  /** The server is given the token of the person's sign-in, and can use it. */
  getsSignIn?: true;
  /** `silent`: the server does not tell of any of its tools whether it only reads. */
  kind: 'reads' | 'silent';
  /** Whether the person has agreed to exactly this before. */
  isAllowed: boolean;
};

/** What a person is asked before the page of a version may call anything. */
export type TLiveQuestion = {
  /** Who is asked. Another account can have signed in since the page was opened. */
  user: string;
  /** Who made the artifact, and who published this version of it. Without a name if unknown. */
  maker: { id: string; name?: string };
  publisher: { id: string; name?: string };
  /** The maker, who is asked, has it from another artifact. Nobody else is told. */
  isCopy?: true;
  publishedAt: string;
  offers: TLiveOffer[];
  /** Calls that cannot be made now, whatever the person answers. */
  missing: { name: string; server: string; code: TLiveCode }[];
  /** Whether nothing is left to ask: the person has answered for this publisher and these calls. */
  isAnswered: boolean;
  /** Stands for everything above. An answer to anything else is refused. */
  stamp: string;
};

/** The person's answer. `allow` has the names of the calls they agree to. */
export type TLiveConsent = { stamp: string; allow: string[] };

/** `isForeign`: somebody else is signed in than the request was meant for. Nothing has changed. */
export type TLiveWithdrawal = { withdrawn: boolean; isForeign?: true };

export type TArtifactFileInput = {
  path: string;
  content: string;
  /** How `content` is encoded. Files that are not text need `base64`. Defaults to `utf8`. */
  encoding?: 'utf8' | 'base64';
};

export type TArtifactRecord = {
  id: string;
  revision: string;
  values: Record<string, string | boolean | number>;
};

export type TArtifactRecordChange =
  | ({ action: 'add' } & Pick<TArtifactRecord, 'id' | 'values'>)
  | ({ action: 'replace' } & TArtifactRecord)
  | ({ action: 'remove' } & Pick<TArtifactRecord, 'id' | 'revision'>);

export type TArtifactRecords = {
  revision: string;
  /** Omitted when the client already has this revision. */
  rows?: TArtifactRecord[];
  canAdd: boolean;
  canEdit: boolean;
};

export type TCreateArtifact = {
  records?: true;
  title: string;
  description?: string;
  kind: TArtifactKind;
  files: TArtifactFileInput[];
  entry?: string;
  live?: TArtifactLive;
  embeds?: TArtifactEmbeds;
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
  /** The same for the artifacts that it shows. */
  embeds?: TArtifactEmbeds | null;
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
  /** It opens nothing now: whoever chose its present state may not make the artifact public. */
  isBlocked?: true;
};

/** What may be chosen as the end of a link, as the server checks it. */
export type TArtifactLinkEnds = {
  /** Days a new link lasts when nothing is chosen. */
  usual: number;
  /** The most days that can be chosen. */
  most: number;
  /** Whether a link may have no end. */
  endless: boolean;
};

export type TArtifactLinkState = {
  /** Null: the artifact has no public link. */
  link: TArtifactLink | null;
  /** Only for who may make public links. An older server does not send it. */
  ends?: TArtifactLinkEnds;
  /** Pages may show other artifacts here, which visitors may not see. */
  hasEmbeds?: true;
};

/** A place of a page that visitors would see empty, and what would change that. */
export type TArtifactHiddenPlace = {
  name: string;
  /** Only for someone who may open the artifact. */
  title?: string;
  reason: 'not_shared' | 'no_link' | 'other_version';
};
export type TArtifactHiddenPlaces = { places: TArtifactHiddenPlace[] };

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

/** What an open page has on the screen, by the addresses that its content was loaded from. */
export type TArtifactCheckRequest = {
  page: string;
  /** Of what it shows in its places. */
  places: string[];
};

export type TArtifactCheck = {
  /** `replaced`: ask for the page again, which now shows something else. */
  page: 'shown' | 'replaced' | 'gone';
  /** The places to ask for again, by their index in what was sent. */
  stale: number[];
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

/** What the page has at a place. Written by the page itself. */
export type TArtifactElement = { name: string; text?: string };

/** One mark of a drawing. Its number is its place in the list. */
export type TArtifactMark = {
  type: 'pen' | 'box' | 'arrow' | 'pin';
  /** Left, top, width and height in thousandths of what was visible. For an arrow, its tip. */
  box: [number, number, number, number];
  element?: TArtifactElement;
  inside?: TArtifactElement[];
};

/** Where a person marked a version. Their notes are in the message that names it. */
export type TArtifactMarkup = {
  /** Width and height of what was visible, in CSS pixels. */
  size: [number, number];
  marks: TArtifactMark[];
};

export type TSavedArtifactMarkup = { markupId: string };

/** A mark with its note, as it is kept on an artifact. Nothing in it was written by the page. */
export type TArtifactNoteMark = {
  type: TArtifactMark['type'];
  /** Across and down, in thousandths of what was visible. */
  points: [number, number][];
  /**
   * How far the page was scrolled there, in pixels. With `isInPart`, the part of it as well. With
   * `isFixed`, the part alone, if anything.
   */
  scroll: number;
  /** It moves with the part of the page that scrolls most, and not only with the page. */
  isInPart?: boolean;
  /** It stays where it is while the page scrolls. */
  isFixed?: boolean;
  note?: string;
};

export type TKeepArtifactNotes = {
  size: [number, number];
  marks: TArtifactNoteMark[];
  /** What the person was told: whether others see their name with these notes. */
  isNamed: boolean;
};

export type TArtifactNote = TArtifactNoteMark & {
  noteId: string;
  /** The version it is on. */
  version: number;
  size: [number, number];
  /** Absent if the name is not known, or not shown. */
  author?: string;
  /** Shown without a name. `createdAt` is then only the day. */
  isUnnamed?: true;
  /** Tells apart those who kept notes without a name, on this artifact alone. */
  reader?: number;
  isOwn: boolean;
  createdAt: string;
};

export type TArtifactNoteList = { notes: TArtifactNote[] };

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
  /** It has a public link. Only told to whoever may share it. */
  isLinked?: true;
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
  /** Drawing on artifacts is switched off, or not for this person. */
  | 'markup_disabled'
  | 'markup_too_large'
  | 'too_many_markups'
  /** This person, or everybody together, has kept as many notes on the artifact as it can have. */
  | 'notes_full'
  | 'records_disabled'
  | 'records_full'
  | 'too_many_record_changes'
  | 'record_conflict'
  | 'record_too_large'
  /** Names are shown and the person was told that they are not, or the other way round. */
  | 'names_changed'
  /** Deleted already, or never one that this person may delete. */
  | 'note_not_found'
  | 'links_disabled'
  | 'link_conflict'
  | 'invalid_end'
  | 'too_many_links'
  /** An open page asked too often whether it may go on showing what it shows. */
  | 'too_many_checks'
  /** The session has ended: sign in again, or renew it. */
  | 'sign_in'
  /** The sources do not build. Nothing was saved. */
  | 'build_failed'
  /** This server cannot build now, or not at all. Says nothing about the sources. */
  | 'build_unavailable'
  /** Live artifacts are switched off, or not for this person. */
  | 'live_disabled'
  /** The calls of a live artifact are not written as they should be, or its kind has none. */
  | 'invalid_live'
  /** What a person was asked about has changed since. */
  | 'live_changed'
  | 'too_many_calls'
  /** Artifacts inside artifacts are switched off, or not for this person. */
  | 'embeds_disabled'
  /** One of them does not exist, or is not written as it should be. */
  | 'invalid_embeds'
  | 'too_many_embeds'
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
    /** Set on `live_changed`: what there is to answer now. */
    question?: TLiveQuestion;
    /** Set on `build_failed`, `invalid_live` and `invalid_embeds`. */
    errors?: TArtifactBuildError[];
    /** Set on `invalid_end`: the most days a link may last. */
    maxDays?: number;
  };
};

/** Whether taking an artifact out of the archive lets others open it again through a link or chat. */
export type TArtifactExposure = { waiting: 'yes' | 'no' | 'maybe' };
