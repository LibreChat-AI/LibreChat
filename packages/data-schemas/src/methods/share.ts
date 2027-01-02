import { nanoid } from 'nanoid';
import { Types } from 'mongoose';
import {
  Tools,
  Constants,
  ContentTypes,
  FileSources,
  A2A_STEP_TOOL,
  artifactShownBy,
  hideA2AStepHost,
  isConfiguredSender,
  lockArtifactResult,
  holdsArtifactContent,
  includeArtifactResult,
} from 'librechat-data-provider';
import type { ArtifactVersionRef } from 'librechat-data-provider';
import type { AnyKeys, QueryFilter, Model } from 'mongoose';
import type { SchemaWithMeiliMethods } from '~/models/plugins/mongoMeili';
import type * as t from '~/types';
import {
  sanitizeUIResourceContent,
  stripMessageUIResourceMarkers,
} from '~/utils/stripUIResourceMarkers';
import { applySharedParents, closeSharedGaps } from './shareParents';
import { CLAIM_INDEX, CLAIM_INDEX_OPTIONS } from '~/schema/share';
import { activeExpirationFilter } from '~/utils/retention';
import { duplicateKeyFields } from '~/utils/duplicateKey';
import { hideTrashedMessageFiles } from './messageFiles';
import { isValidObjectIdString } from '~/utils/objectId';
import { CLIENT_MESSAGE_SELECT } from './messageSelect';
import { MEILI_SEARCH_LIMIT } from '~/common/search';
import { buildIndexWithRetry } from '~/utils/retry';
import { holdFiles, holdScope } from './fileHolds';
import { projectChatId } from './projectChatRows';
import logger from '~/config/winston';

class ShareServiceError extends Error {
  code: string;
  constructor(message: string, code: string) {
    super(message);
    this.name = 'ShareServiceError';
    this.code = code;
  }
}

/**
 * A shared read is two queries, and a playground insert can move edges between them. The reload
 * is a bound on an internal race, not a deployment lever: a window lasts milliseconds, so a few
 * attempts settle it, and the bound only stops a livelock (as the `attempt < 2` bound in the
 * playground history read does). Fork and file-backfill reads run without request config, so a
 * configurable value would not reach every caller.
 */
const SHARE_SETTLE_ATTEMPTS = 5;

/** Reloads a share until its version holds across the read of its messages. A writer can fence
 *  a share that was unfenced when loaded, so every share is rechecked. */
async function loadSettledShare<T extends { _id?: Types.ObjectId; __v?: number }>(
  SharedLink: Model<t.ISharedLink>,
  load: () => Promise<T | null>,
): Promise<T | null> {
  for (let attempt = 0; attempt < SHARE_SETTLE_ATTEMPTS; attempt++) {
    const share = await load();
    if (!share) {
      return null;
    }
    const current = await SharedLink.findOne({ _id: share._id }).select('__v').lean();
    if (!current) {
      return null;
    }
    if (current.__v === share.__v) {
      return share;
    }
  }
  throw new ShareServiceError(
    'Shared history is changing. Please retry.',
    'SHARE_REVISION_MISMATCH',
  );
}

const EXPECTED_SHARE_REJECTION_CODES = new Set(['TARGET_MESSAGE_NOT_FOUND', 'NO_MESSAGES']);

type ShareKey = { conversationId: string; user: string; targetMessageId?: string };

/**
 * The active links that hold a create's key: every link in the conversation for a whole-chat
 * key, as the existence check reads it, or the links of the same message.
 */
const keyFilter = (key: ShareKey): QueryFilter<t.ISharedLink> => ({
  conversationId: key.conversationId,
  user: key.user,
  ...activeExpirationFilter<t.ISharedLink>(),
  ...(key.targetMessageId && { targetMessageId: key.targetMessageId }),
});

/** JSON keeps ids that contain a separator from naming another key. */
const claimOf = ({ conversationId, targetMessageId }: ShareKey): string =>
  JSON.stringify([conversationId, targetMessageId ?? null]);

/**
 * How long a create waits for the claim index before it fails instead of holding the request.
 * Not an operator setting: it only bounds the one-time wait for the index to exist, the same
 * 2 s bound the resource lock gives its own index, and a longer one would only hold share
 * requests open while an index builds.
 */
const CLAIM_INDEX_WAIT_MS = 2_000;
/** Listing the indexes of a collection that does not exist yet. */
const NAMESPACE_NOT_FOUND = 26;

/** The claim index is the only unique one a new link can hit, so an unnamed one is it too. */
const isClaimCollision = (error: unknown): boolean => {
  const fields = duplicateKeyFields(error);
  return fields != null && (fields.length === 0 || fields.includes('claim'));
};

type ShareOrder = { _id: Types.ObjectId; createdAt: Date };

/**
 * `createSharedLink` checks for an existing share and inserts in separate round trips, so two
 * concurrent creates can both clear the check. Each create inserts its link holding a claim on
 * its key, which the claim index admits once, so a second create for the key fails its insert.
 * The link keeps the claim for as long as it holds the key. The create then re-reads and
 * retracts when another active link holds the key: any claimed one, published or still deciding
 * (for a whole-chat key, a message link of the chat), and an unclaimed one stamped earlier.
 * Unclaimed links predate the claim, made before the upgrade or by an instance still on the old
 * code, and that code keeps the earlier of two links by `createdAt`, then `_id`; ordering them
 * the same way keeps old and new instances from both retracting during a rolling deploy.
 * Ordering claimed links that way could keep two, since an earlier-stamped insert can land
 * after a later create's re-read.
 */
async function hasActiveRival(
  SharedLink: Model<t.ISharedLink>,
  created: ShareOrder,
  key: ShareKey,
): Promise<boolean> {
  const rival = await SharedLink.exists({
    ...keyFilter(key),
    _id: { $ne: created._id },
    $and: [
      {
        $or: [
          { claim: { $exists: true } },
          { createdAt: null },
          { createdAt: { $lt: created.createdAt } },
          { createdAt: created.createdAt, _id: { $lt: created._id } },
        ],
      },
    ],
  });
  return rival != null;
}

/**
 * Inserts a create's link holding its key's claim. A claim on a link that still holds the key,
 * as an active link or one whose create is deciding, refuses the insert as "already exists". A
 * claim on a link that no longer holds the key, because it expired or moved to another message,
 * is cleared and the insert tried once more.
 */
async function insertClaimed(
  SharedLink: Model<t.ISharedLink>,
  link: AnyKeys<t.ISharedLink>,
  key: ShareKey,
): Promise<ShareOrder> {
  const claim = claimOf(key);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const created = await SharedLink.create({ ...link, claim });
      return { _id: created._id, createdAt: created.createdAt ?? new Date() };
    } catch (error) {
      if (!isClaimCollision(error)) {
        throw error;
      }
    }
    const stale = await SharedLink.updateOne(
      { user: key.user, claim, $nor: [keyFilter(key)] },
      { $unset: { claim: 1 } },
      { timestamps: false },
    );
    if (stale.modifiedCount === 0) {
      break;
    }
  }
  throw new ShareServiceError('Share already exists', 'SHARE_EXISTS');
}

export interface SharedLinkContentSnapshot {
  readonly title: string;
  readonly messages: readonly t.IMessage[];
}

export type SharedLinkContentPreflight = (
  snapshot: SharedLinkContentSnapshot,
) => void | Promise<void>;

export type SharedMessagesPreflight = (
  snapshot: t.SharedMessagesResult,
  context?: {
    readonly canonicalMessages: readonly {
      readonly messageId?: string;
      readonly text?: string;
      readonly isCreatedByUser?: boolean;
      readonly privacyRevision?: string;
      readonly privateTextTokens?: readonly string[];
      readonly providerBlock?: string;
      readonly metadata?: Record<string, unknown>;
    }[];
  },
) => void | Promise<void>;

export interface SharedForkSnapshot {
  share: t.SharedMessagesResult;
  spec?: string;
}

export interface GetSharedMessagesOptions {
  readonly snapshotFiles?: boolean;
  /**
   * Runs against the exact public projection before a legacy file snapshot is
   * persisted. This keeps a policy-rejected read side-effect free.
   */
  readonly preflight?: SharedMessagesPreflight;
  /**
   * Whether the reader can open the artifacts that were shared with the link. Only asked when there
   * are any. Left out, every artifact is locked, as in a copy that is continued from the link.
   */
  readonly showArtifacts?: () => Promise<boolean>;
}

/** Of the versions that a chat shows, the ones that its owner may share with it. */
export type ChooseSharedArtifacts = (shown: ArtifactVersionRef[]) => Promise<ArtifactVersionRef[]>;

/** Not a setting: it bounds the link's record, and a longer chat keeps its newest artifacts. */
const MAX_SHARED_ARTIFACTS = 50;

const artifactKey = ({ artifactId, version }: ArtifactVersionRef): string =>
  `${artifactId}:${version}`;

function memoizedAnonymizeId(prefix: string) {
  const memo = new Map<string, string>();
  return (id: string) => {
    if (!memo.has(id)) {
      memo.set(id, `${prefix}_${nanoid()}`);
    }
    return memo.get(id) as string;
  };
}

/**
 * Storage- and identity-internal fields that must never be exposed through a
 * public shared link. Everything else on a file/attachment — including the
 * `filepath`/`preview` render URLs, dimensions, and tool-call payloads such as
 * `toolCallId` and search results — is render data the shared view needs, so it
 * is preserved. (`storageKey` is the raw object key and is dropped; `filepath`
 * is the URL the share renderer actually loads, so it is kept.)
 */
const SENSITIVE_SHARED_FILE_FIELDS = new Set([
  '_id',
  '__v',
  'user',
  'tenantId',
  'storageRegion',
  'storageKey',
  'temp_file_id',
  'message',
  'source',
  'filterSource',
  'context',
  'embedded',
  'usage',
  'metadata',
]);

/**
 * Strip storage/identity-internal fields from a file or attachment while keeping
 * render-relevant data (including tool-call payloads keyed by tool name).
 */
function sanitizeSharedFile(value: unknown): t.SharedFile | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }

  const result: t.SharedFile = {};
  for (const [key, fieldValue] of Object.entries(value as Record<string, unknown>)) {
    if (!SENSITIVE_SHARED_FILE_FIELDS.has(key)) {
      result[key] = fieldValue;
    }
  }

  return Object.keys(result).length > 0 ? result : null;
}

function sanitizeSharedFiles(files: unknown): t.SharedFile[] | undefined {
  if (!Array.isArray(files)) {
    return undefined;
  }

  const sanitized = files
    .map(sanitizeSharedFile)
    .filter((file): file is t.SharedFile => file != null);

  return sanitized.length > 0 ? sanitized : undefined;
}

function sanitizeSharedAttachments(attachments: unknown): t.SharedFile[] | undefined {
  const sanitized = sanitizeSharedFiles(attachments)?.filter(
    (attachment) => attachment.type !== Tools.ui_resources,
  );
  return sanitized && sanitized.length > 0 ? sanitized : undefined;
}

/**
 * Sources backed by a durable stored object that the share-scoped routes can
 * stream with only `storageKey`/`filepath` + the request. Sources requiring
 * owner-specific credentials (legacy provider files, execute_code, vectordb,
 * OCR/parser pipelines) are skipped — those files degrade to a 404 in the share
 * view. Text-source files are eligible because the share route serves their
 * database-backed extracted text instead of the deleted Multer temp path.
 */
const SNAPSHOT_STREAMABLE_SOURCES = new Set<string>([
  FileSources.local,
  FileSources.s3,
  FileSources.cloudfront,
  FileSources.azure_blob,
  FileSources.firebase,
  FileSources.text,
]);

function isLlmDeliveryPath(
  value: unknown,
): value is NonNullable<t.SharedFileSnapshot['llmDeliveryPath']> {
  return value === 'provider' || value === 'text' || value === 'none';
}

/** Collect `file_id`s from a message's `files`/`attachments` array into `target`. */
function collectFileIds(items: unknown, target: Set<string>): void {
  if (!Array.isArray(items)) {
    return;
  }
  for (const item of items) {
    if (item && typeof item === 'object') {
      const fileId = (item as { file_id?: unknown }).file_id;
      if (typeof fileId === 'string' && fileId) {
        target.add(fileId);
      }
    }
  }
}

type SteerLikePart = { type?: unknown; files?: unknown };

function isSteerPartWithFiles(part: unknown): part is SteerLikePart {
  return (
    part != null &&
    typeof part === 'object' &&
    (part as SteerLikePart).type === ContentTypes.STEER &&
    (part as SteerLikePart).files !== undefined
  );
}

function hasPluginNotes(part: unknown): part is SteerLikePart & { pluginContext: unknown } {
  return part != null && typeof part === 'object' && 'pluginContext' in part;
}

/** Collect `file_id`s carried by steer parts inside a message's content array. */
function collectSteerFileIds(content: unknown, target: Set<string>): void {
  if (!Array.isArray(content)) {
    return;
  }
  for (const part of content) {
    if (isSteerPartWithFiles(part)) {
      collectFileIds(part.files, target);
    }
  }
}

export function sharedFileIds(
  messages: ReadonlyArray<{ files?: unknown; attachments?: unknown; content?: unknown }>,
): Set<string> {
  const fileIds = new Set<string>();
  for (const message of messages) {
    collectFileIds(message.files, fileIds);
    collectFileIds(message.attachments, fileIds);
    collectSteerFileIds(message.content, fileIds);
  }

  return fileIds;
}

/**
 * Build the per-share file snapshot from the messages being shared. Captures only
 * the metadata the share-scoped routes need to stream each file; references the
 * original stored object (no byte copy). The lookup is scoped to the sharing
 * user's own files so a message referencing another user's `file_id` can never
 * widen access to it. Preview text/status is intentionally NOT embedded — it is
 * read live from the file record so snapshots stay small and never go stale.
 */
export async function buildFileSnapshots(
  mongoose: typeof import('mongoose'),
  messages: t.IMessage[],
  ownerId?: string,
): Promise<t.SharedFileSnapshot[]> {
  if (!ownerId) {
    return [];
  }

  return readFileSnapshots(mongoose, sharedFileIds(messages), ownerId);
}

async function readFileSnapshots(
  mongoose: typeof import('mongoose'),
  fileIds: Set<string>,
  ownerId: string,
): Promise<t.SharedFileSnapshot[]> {
  if (fileIds.size === 0) {
    return [];
  }

  const File = mongoose.models.File as Model<t.IMongoFile>;
  const files = await File.find({ file_id: { $in: Array.from(fileIds) }, user: ownerId })
    .select(
      'file_id source storageKey filepath type filename bytes width height model llmDeliveryPath previewRevision metadata.sourceDispatchedAt tenantId',
    )
    .lean();

  const snapshots: t.SharedFileSnapshot[] = [];
  for (const file of files) {
    const source = file.source ?? FileSources.local;
    if (!SNAPSHOT_STREAMABLE_SOURCES.has(source)) {
      continue;
    }
    snapshots.push({
      file_id: file.file_id,
      source,
      storageKey: file.storageKey,
      filepath: file.filepath,
      type: file.type,
      filename: file.filename,
      bytes: file.bytes,
      width: file.width,
      height: file.height,
      model: file.model,
      llmDeliveryPath: isLlmDeliveryPath(file.llmDeliveryPath) ? file.llmDeliveryPath : 'provider',
      previewRevision: file.previewRevision,
      sourceDispatchedAt: file.metadata?.sourceDispatchedAt,
      tenantId: file.tenantId,
    });
  }
  return snapshots;
}

type SharedLinksCursor = { primary: string | null; id: string };

/**
 * The list cursor carries the sort value *and* the `_id` that broke its tie, base64
 * encoded so callers treat it as opaque. Older plain-value cursors decode to null and
 * fall back to the single-field boundary they were issued under.
 */
function decodeSharedLinksCursor(pageParam: Date | string): SharedLinksCursor | null {
  if (typeof pageParam !== 'string') {
    return null;
  }
  try {
    const decoded = JSON.parse(Buffer.from(pageParam, 'base64').toString());
    const hasPrimary = typeof decoded?.primary === 'string' || decoded?.primary === null;
    if (hasPrimary && isValidObjectIdString(decoded?.id)) {
      return decoded as SharedLinksCursor;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Clauses that resume exactly after the boundary row. `title` is optional on a share,
 * and BSON orders null/missing before every string, so a titleless boundary cannot be
 * expressed as a comparison against `''`: ascending would skip the remaining titleless
 * rows and descending would re-admit all of them.
 */
function buildSharedLinksCursorClauses(
  cursor: SharedLinksCursor,
  sortBy: string,
  descending: boolean,
): QueryFilter<t.ISharedLink>[] {
  const op = descending ? '$lt' : '$gt';
  const boundaryId = { [op]: new Types.ObjectId(cursor.id) };

  if (cursor.primary === null) {
    /* Descending puts the titleless rows last, so only their own tail remains;
       ascending puts them first, so every titled row still follows. */
    return descending
      ? [{ [sortBy]: null, _id: boundaryId }]
      : [{ [sortBy]: null, _id: boundaryId }, { [sortBy]: { $ne: null } }];
  }

  const primaryValue = sortBy === 'createdAt' ? new Date(cursor.primary) : cursor.primary;
  const clauses: QueryFilter<t.ISharedLink>[] = [
    { [sortBy]: { [op]: primaryValue } },
    { [sortBy]: primaryValue, _id: boundaryId },
  ];

  /* `$lt`/`$gt` are type-bracketed: compared against a string they never match a
     missing field. Descending sorts those rows after every title, so they need a
     clause of their own or the page after the last title comes back empty. */
  if (descending && typeof primaryValue === 'string') {
    clauses.push({ [sortBy]: null });
  }

  return clauses;
}

function encodeSharedLinksCursor(link: t.ISharedLink, sortBy: string): string {
  const value = link[sortBy as keyof t.ISharedLink];
  let primary: string | null = null;
  if (value instanceof Date) {
    primary = value.toISOString();
  } else if (value != null) {
    primary = String(value);
  }
  const composite: SharedLinksCursor = { primary, id: String(link._id) };
  return Buffer.from(JSON.stringify(composite)).toString('base64');
}

/**
 * Whether this message shows a label rather than a model-derived name.
 *
 * The public header renders each message's stored `sender`, which froze at whatever the
 * sender chain produced when it was written, so the messages — not the conversation's
 * current settings — decide whether a link may reveal a model. A label cleared after the
 * responses were written, or one that lives in config this package never reads, both
 * answer correctly here.
 */
function showsConfiguredSender(message: t.IMessage): boolean {
  return isConfiguredSender({
    sender: message.sender,
    endpoint: message.endpoint,
    model: message.model,
    isCreatedByUser: message.isCreatedByUser,
  });
}

/**
 * Commit a lazy snapshot backfill only while the link still has none. An owner can
 * republish the same shareId while a viewer's first read is in flight, and an
 * unconditional write would restore the snapshot that republish just replaced,
 * re-authorizing the stable URL of a file they removed. The stored snapshot wins any
 * race; `timestamps: false` keeps a migration from looking like a publication, since
 * `updatedAt` is the revision a viewer's fork request is validated against.
 */
async function persistBackfilledSnapshots(
  SharedLink: Model<t.ISharedLink>,
  filter: QueryFilter<t.ISharedLink>,
  version: number | undefined,
  fileSnapshots: t.SharedFileSnapshot[],
): Promise<t.SharedFileSnapshot[]> {
  const result = await SharedLink.updateOne(
    {
      ...filter,
      __v: version ?? { $exists: false },
      fileSnapshots: { $exists: false },
      snapshotFiles: { $ne: false },
    },
    { $set: { fileSnapshots } },
    { timestamps: false },
  );

  if (result.modifiedCount > 0) {
    return fileSnapshots;
  }

  const current = await SharedLink.findOne(filter)
    .select('fileSnapshots snapshotFiles user')
    .lean();
  if (!current || current.snapshotFiles === false) {
    return [];
  }
  return current.fileSnapshots ?? [];
}

function snapshotMatchesCurrentVersion(
  snapshot: t.SharedFileSnapshot,
  current: t.SharedFileSnapshot,
): boolean {
  const revisionChanged = (snapshot.previewRevision ?? null) !== (current.previewRevision ?? null);
  const sourceGenerationChanged =
    snapshot.sourceDispatchedAt != null &&
    snapshot.sourceDispatchedAt !== (current.sourceDispatchedAt ?? null);
  const bytesChanged =
    snapshot.bytes != null && current.bytes != null && snapshot.bytes !== current.bytes;
  return !revisionChanged && !sourceGenerationChanged && !bytesChanged;
}

/**
 * Add the delivery marker introduced after file snapshots shipped without changing
 * what an existing link authorizes. Each marker is copied only when the live file
 * still passes the same revision checks as the public file route. The caller persists
 * after public-projection preflight with the full prior snapshot as a compare-and-set
 * guard. A legacy file with no explicit marker used provider delivery, which remains
 * the compatible fallback.
 */
async function enrichSnapshotDeliveryPaths(
  mongoose: typeof import('mongoose'),
  share: Omit<t.ISharedLink, 'messages'> & { messages: t.IMessage[] },
): Promise<{ snapshots: t.SharedFileSnapshot[]; changed: boolean }> {
  const existing = share.fileSnapshots ?? [];
  const missingIds = new Set(
    existing
      .filter((snapshot) => snapshot.llmDeliveryPath === undefined)
      .map((snapshot) => snapshot.file_id),
  );
  if (missingIds.size === 0 || share._id == null || !share.user) {
    return { snapshots: existing, changed: false };
  }

  const currentById = new Map(
    (await readFileSnapshots(mongoose, missingIds, share.user)).map((snapshot) => [
      snapshot.file_id,
      snapshot,
    ]),
  );
  let changed = false;
  const enriched = existing.map((snapshot) => {
    if (snapshot.llmDeliveryPath !== undefined) {
      return snapshot;
    }
    const current = currentById.get(snapshot.file_id);
    changed = true;
    if (current == null || !snapshotMatchesCurrentVersion(snapshot, current)) {
      return { ...snapshot, llmDeliveryPath: null };
    }
    return { ...snapshot, llmDeliveryPath: current.llmDeliveryPath ?? ('provider' as const) };
  });
  if (!changed) {
    return { snapshots: existing, changed: false };
  }
  return { snapshots: enriched, changed: true };
}

/** Where the files of a shared chat are served from, independent of the owner's ACL. */
const linkRoot = (shareId: string): string => `/api/share/${shareId}`;

/** The same for a chat that is shared with a project. */
export const projectChatRoot = (projectId: string, chatId: string): string =>
  `/api/projects/${projectId}/chats/${chatId}`;

/**
 * Point a snapshotted file's render URLs at the share-scoped route so viewers load
 * it through the authorized share path (and the owner's storage path is not leaked).
 */
function applyShareFileRoute(
  file: t.SharedFile,
  root: string,
  snapshotIds: Set<string>,
  textSourceIds?: Set<string>,
  deliveryPathById?: ReadonlyMap<string, t.SharedFileSnapshot['llmDeliveryPath']>,
): t.SharedFile {
  const fileId = file.file_id;
  if (typeof fileId === 'string' && snapshotIds.has(fileId)) {
    const route = `${root}/files/${encodeURIComponent(fileId)}`;
    const next: t.SharedFile = {
      ...file,
      filepath: route,
      // General storage sources stay private, but `text` is a render semantic:
      // clients must preview the database-backed payload as text, not the original MIME.
      ...(textSourceIds?.has(fileId) && { source: FileSources.text }),
      // A PDF notice follows the message's delivery route, which can differ from the upload.
      ...(file.pdfGaps == null &&
        deliveryPathById?.get(fileId) != null && {
          llmDeliveryPath: deliveryPathById.get(fileId),
        }),
    };
    for (const key of ['preview', 'uri', 'url'] as const) {
      if (file[key] !== undefined) {
        next[key] = route;
      }
    }
    return next;
  }
  // Not snapshotted (e.g. a non-streamable source on an included link): neutralize
  // the render URLs so the owner's original path can't be loaded through the share.
  const next: t.SharedFile = { ...file };
  for (const key of ['filepath', 'preview', 'uri', 'url'] as const) {
    delete next[key];
  }
  return next;
}

/** What a call to an artifact tool keeps: which call it was, how it ended and where it stands. */
const ARTIFACT_CALL_FIELDS = [
  'id',
  'type',
  'name',
  'stepId',
  'agentId',
  'groupId',
  'progress',
  'runStepStatus',
  'runStepDurationMs',
  'cause',
] as const;

function pickFields(source: Record<string, unknown>): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const field of ARTIFACT_CALL_FIELDS) {
    if (source[field] !== undefined) {
      picked[field] = source[field];
    }
  }
  return picked;
}

/**
 * Sharing a chat does not share the artifacts in it: the person may not even be allowed to. So the
 * call is put together anew from the fields above and the artifact's title, kind and version, and a
 * field that is added to it later stays out until it is listed. The empty arguments are there for
 * a copy of the chat, because providers refuse a call without any. A version in `included` was
 * shared with the link: its call also keeps the artifact's id, with which it is opened.
 */
function toPublicArtifactCall(
  part: Record<string, unknown>,
  call: Record<string, unknown>,
  included?: ReadonlySet<string>,
): Record<string, unknown> {
  const shown = included && artifactShownBy(call.name, call.output);
  const output =
    shown && included.has(artifactKey(shown))
      ? includeArtifactResult(shown)
      : lockArtifactResult(call.output);
  return { ...pickFields(part), tool_call: { ...pickFields(call), args: '{}', output } };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/** Adds the artifact versions that these parts show, in order, those of subagents too. */
function collectArtifacts(content: unknown, found: Map<string, ArtifactVersionRef>): void {
  const parts: unknown[] = Array.isArray(content) ? content : [];
  for (const part of parts) {
    const call = isRecord(part) ? part.tool_call : undefined;
    if (!isRecord(call)) {
      continue;
    }
    const shown = artifactShownBy(call.name, call.output);
    if (shown) {
      const { artifactId, version } = shown;
      const key = artifactKey(shown);
      found.delete(key);
      found.set(key, { artifactId, version });
    }
    collectArtifacts(call.subagent_content, found);
  }
}

function shownArtifacts(messages: readonly t.IMessage[]): ArtifactVersionRef[] {
  const found = new Map<string, ArtifactVersionRef>();
  for (const { content } of messages) {
    collectArtifacts(content, found);
  }
  return [...found.values()].slice(-MAX_SHARED_ARTIFACTS);
}

/**
 * Calls as everyone with the link may see them. A skill call's `skillId` names a record in the
 * author's library, which a shared view never opens, so a link (and a copy continued from it)
 * carries only the output the call recorded. The step of a remote agent does not say where that
 * agent runs. The questions a tool asked its author stay with their answers and links in the
 * author's own chat. For artifacts see `toPublicArtifactCall`.
 * Subagent transcripts nest calls of their own. Returns the same array when nothing changes.
 */
function toPublicCalls(content: unknown[], included?: ReadonlySet<string>): unknown[] {
  let result: unknown[] | null = null;
  for (let i = 0; i < content.length; i++) {
    const part = content[i] as Record<string, unknown> | null | undefined;
    const call = part != null && typeof part === 'object' ? part.tool_call : undefined;
    if (part == null || call == null || typeof call !== 'object') {
      continue;
    }
    const {
      skillId,
      skillLearning,
      subagent_content: transcript,
      rating,
      inputs,
      ...rest
    } = call as Record<string, unknown>;
    if (holdsArtifactContent(rest.name)) {
      result ??= [...content];
      result[i] = toPublicArtifactCall(part, rest, included);
      continue;
    }
    if (rest.name === A2A_STEP_TOOL) {
      result ??= [...content];
      result[i] = { ...part, tool_call: { ...rest, args: hideA2AStepHost(rest.args) } };
      continue;
    }
    const nested = Array.isArray(transcript) ? toPublicCalls(transcript, included) : transcript;
    if (
      skillId === undefined &&
      skillLearning === undefined &&
      rating === undefined &&
      inputs === undefined &&
      nested === transcript
    ) {
      continue;
    }
    result ??= [...content];
    result[i] = {
      ...part,
      tool_call: transcript === undefined ? rest : { ...rest, subagent_content: nested },
    };
  }
  return result ?? content;
}

/**
 * Steer parts persisted inline in `message.content` carry the same user file
 * refs as a message's top-level `files`, so they follow the identical share
 * policy: dropped entirely when files are excluded from the link, sanitized and
 * rewritten to the share-scoped route (with anonymized ids) when included.
 * Skill calls lose their `skillId` and artifacts are locked (see `toPublicCalls`). Returns
 * the original array untouched when nothing changed.
 */
export function anonymizeSharedContent(
  content: unknown[] | undefined,
  params: {
    newConvoId: string;
    newMessageId: string;
    /** The route below which the files are served. */
    root: string;
    snapshotIds: Set<string>;
    textSourceIds?: Set<string>;
    deliveryPathById?: ReadonlyMap<string, t.SharedFileSnapshot['llmDeliveryPath']>;
    includeFiles: boolean;
    sanitizeUIResourceMarkers?: boolean;
    includedArtifacts?: ReadonlySet<string>;
  },
): unknown[] | undefined {
  if (!Array.isArray(content)) {
    return content;
  }

  let result: unknown[] | null = null;
  const sanitized = toPublicCalls(
    sanitizeUIResourceContent(content, params.sanitizeUIResourceMarkers === true) as unknown[],
    params.includedArtifacts,
  );
  if (sanitized !== content) {
    result = sanitized;
  }

  for (let i = 0; i < content.length; i++) {
    let part = result?.[i] ?? content[i];
    if (hasPluginNotes(part)) {
      /** For the model and the owner of the chat, as on a message itself. */
      const { pluginContext: _notes, ...shown } = part;
      part = shown;
      result ??= [...content];
      result[i] = shown;
    }
    if (!isSteerPartWithFiles(part)) {
      continue;
    }
    const { files: rawFiles, ...rest } = part as Record<string, unknown>;
    const files = params.includeFiles
      ? sanitizeSharedFiles(rawFiles)?.map((file) =>
          applyShareFileRoute(
            {
              ...file,
              ...(file.conversationId !== undefined && { conversationId: params.newConvoId }),
              ...(file.messageId !== undefined && { messageId: params.newMessageId }),
            },
            params.root,
            params.snapshotIds,
            params.textSourceIds,
            params.deliveryPathById,
          ),
        )
      : undefined;
    result ??= [...content];
    result[i] = files ? { ...rest, files } : rest;
  }
  return result ?? content;
}

/**
 * Anonymize historical provider assistant ids;
 * otherwise omit it so the underlying provider/model is not disclosed.
 */
function anonymizeSharedModel(
  model: string | undefined,
  anonymizeAssistantId: (id: string) => string,
): string | undefined {
  if (!model?.startsWith('asst_')) {
    return undefined;
  }
  return anonymizeAssistantId(model);
}

/**
 * Build the public, anonymized view of shared messages. An allowlist of
 * render-relevant fields keeps internal message fields (endpoint,
 * conversationSignature, clientId, plugin(s), metadata, etc.) out of the
 * payload, while user files and tool-call attachments are sanitized field by
 * field so render data (uploaded files, `toolCallId`, search results, generated
 * outputs) is preserved without leaking storage internals.
 */
function anonymizeMessages(
  messages: t.IMessage[],
  newConvoId: string,
  root: string,
  snapshotIds: Set<string>,
  textSourceIds: Set<string>,
  deliveryPathById: ReadonlyMap<string, t.SharedFileSnapshot['llmDeliveryPath']>,
  includeFiles: boolean,
  anonymizeMessageId: (id: string) => string,
  anonymizeAssistantId: (id: string) => string,
  includedArtifacts?: ReadonlySet<string>,
): { messages: t.SharedMessage[]; hasConfiguredSender: boolean } {
  if (!Array.isArray(messages)) {
    return { messages: [], hasConfiguredSender: false };
  }

  /** Collected in this pass rather than a second one over the same array: shared
   *  transcripts can be long and this is their visible loading path. */
  let hasConfiguredSender = false;
  const idMap = new Map<string, string>();
  const shared = messages.map((message) => {
    hasConfiguredSender = hasConfiguredSender || showsConfiguredSender(message);
    const newMessageId = anonymizeMessageId(message.messageId);
    idMap.set(message.messageId, newMessageId);

    // When files are not shared for this link, omit files/attachments entirely so
    // viewers can't load them through the owner's original (e.g. static) paths.
    const attachments = includeFiles
      ? sanitizeSharedAttachments(message.attachments)?.map((attachment) =>
          applyShareFileRoute(
            {
              ...attachment,
              messageId: newMessageId,
              conversationId: newConvoId,
            },
            root,
            snapshotIds,
            textSourceIds,
            deliveryPathById,
          ),
        )
      : undefined;
    // Persisted file records can carry the original conversation/message ids;
    // rewrite them to the anonymized ids so shared files don't expose them.
    const files = includeFiles
      ? sanitizeSharedFiles(message.files)?.map((file) =>
          applyShareFileRoute(
            {
              ...file,
              ...(file.conversationId !== undefined && { conversationId: newConvoId }),
              ...(file.messageId !== undefined && { messageId: newMessageId }),
            },
            root,
            snapshotIds,
            textSourceIds,
            deliveryPathById,
          ),
        )
      : undefined;
    const model = anonymizeSharedModel(message.model, anonymizeAssistantId);

    return {
      messageId: newMessageId,
      parentMessageId:
        idMap.get(message.parentMessageId || '') ||
        anonymizeMessageId(message.parentMessageId || ''),
      conversationId: newConvoId,
      sender: message.sender,
      ...(message.playgroundOrigin === true && { playgroundOrigin: true }),
      text:
        message.isCreatedByUser === false
          ? stripMessageUIResourceMarkers(message.text, message.error)
          : message.text,
      content: anonymizeSharedContent(message.content, {
        newConvoId,
        newMessageId,
        root,
        snapshotIds,
        textSourceIds,
        deliveryPathById,
        includeFiles,
        sanitizeUIResourceMarkers: message.isCreatedByUser !== true,
        includedArtifacts,
      }),
      ...(message.iconURL && { iconURL: message.iconURL }),
      ...(model && { model }),
      isCreatedByUser: message.isCreatedByUser,
      ...(typeof message.isUserSubmitted === 'boolean' && {
        isUserSubmitted: message.isUserSubmitted,
      }),
      ...(Array.isArray(message.userSubmittedPaths) && {
        userSubmittedPaths: message.userSubmittedPaths,
      }),
      ...(Array.isArray(message.userSubmittedMessageFieldPaths) && {
        userSubmittedMessageFieldPaths: message.userSubmittedMessageFieldPaths,
      }),
      createdAt: message.createdAt,
      updatedAt: message.updatedAt,
      tokenCount: message.tokenCount,
      unfinished: message.unfinished,
      error: message.error,
      finish_reason: message.finish_reason,
      ...(message.manualSkills && { manualSkills: message.manualSkills }),
      ...(message.alwaysAppliedSkills && { alwaysAppliedSkills: message.alwaysAppliedSkills }),
      ...(message.quotes && { quotes: message.quotes }),
      ...(message.reasoningOverride && { reasoningOverride: message.reasoningOverride }),
      ...(files && { files }),
      ...(attachments && { attachments }),
    };
  });

  return { messages: shared, hasConfiguredSender };
}

/**
 * An update omits the target when the share dialog cannot resolve the conversation's own
 * branch tail, which is every update started from the conversation list rather than the
 * open pane. The stored target is the tail as of the last publish, so reusing it verbatim
 * would republish the identical snapshot and silently drop the turns added since.
 *
 * Walking forward to the newest descendant is the same move an update from the open pane
 * already makes by sending the live tail, so both entry points now publish the newer turns.
 * Note `getMessagesUpToTarget` bounds the snapshot by the target's *level*, not by a single
 * path, so this widens the shared depth; it stays bounded by the branch's own tail rather
 * than clearing the target, which would drop the bound entirely.
 *
 * A regeneration or edit replaces the target with a *sibling* rather than a child, so the
 * turns that follow hang off the replacement. Descendants alone would leave the walk parked
 * on the obsolete branch and publish none of them, so a childless target hops once to the
 * newest sibling that the conversation actually continued under.
 */
export function advanceTargetToBranchTail(messages: t.IMessage[], targetMessageId: string): string {
  const messagesById = new Map<string, t.IMessage>();
  const childrenByParent = new Map<string, t.IMessage[]>();
  for (const message of messages) {
    messagesById.set(message.messageId, message);
    const parentMessageId = message.parentMessageId;
    if (!parentMessageId) {
      continue;
    }
    const siblings = childrenByParent.get(parentMessageId);
    if (siblings) {
      siblings.push(message);
      continue;
    }
    childrenByParent.set(parentMessageId, [message]);
  }

  const newestOf = (candidates: t.IMessage[]): t.IMessage | undefined => {
    let newest: t.IMessage | undefined;
    for (const candidate of candidates) {
      const candidateTime = candidate.createdAt?.getTime() ?? 0;
      const newestTime = newest?.createdAt?.getTime() ?? 0;
      if (!newest || candidateTime > newestTime) {
        newest = candidate;
      }
    }
    return newest;
  };

  const replacementFor = (messageId: string): t.IMessage | undefined => {
    const node = messagesById.get(messageId);
    const parentMessageId = node?.parentMessageId;
    if (!parentMessageId) {
      return undefined;
    }
    /* Only a sibling created after this one can be its replacement. An older sibling
       that happens to have follow-ups is the branch this one was regenerated away
       from, and resuming there would publish turns the target deliberately excluded. */
    const nodeTime = node?.createdAt?.getTime() ?? 0;
    const continued = (childrenByParent.get(parentMessageId) ?? []).filter(
      (sibling) =>
        sibling.messageId !== messageId &&
        childrenByParent.has(sibling.messageId) &&
        (sibling.createdAt?.getTime() ?? 0) > nodeTime,
    );
    return newestOf(continued);
  };

  /** The regenerated message is not always the stored target: regenerating an answer
   * further up leaves the whole stored branch childless while the conversation carries
   * on under the replacement. Climb until a level offers one, so the walk resumes at
   * the closest point where the branch actually diverged. */
  const findBranchReplacement = (): t.IMessage | undefined => {
    const climbed = new Set<string>();
    let node: string | undefined = targetMessageId;
    while (node && !climbed.has(node)) {
      climbed.add(node);
      const replacement = replacementFor(node);
      if (replacement) {
        return replacement;
      }
      node = messagesById.get(node)?.parentMessageId ?? undefined;
    }
    return undefined;
  };

  let current = targetMessageId;
  const visited = new Set([current]);
  for (;;) {
    const children = childrenByParent.get(current);
    let next: t.IMessage | undefined;
    if (children?.length) {
      next = newestOf(children);
    } else if (current === targetMessageId) {
      next = findBranchReplacement();
    }

    if (!next?.messageId || visited.has(next.messageId)) {
      return current;
    }
    visited.add(next.messageId);
    current = next.messageId;
  }
}

/**
 * Filter messages up to and including the target message (branch-specific)
 * Similar to getMessagesUpToTargetLevel from fork utilities
 */
export function getMessagesUpToTarget<
  T extends { messageId: string; parentMessageId?: string | null },
>(messages: T[], targetMessageId: string): T[] {
  if (!messages || messages.length === 0) {
    return [];
  }

  // If only one message and it's the target, return it
  if (messages.length === 1 && messages[0]?.messageId === targetMessageId) {
    return messages;
  }

  // Create a map of parentMessageId to children messages
  const parentToChildrenMap = new Map<string, T[]>();
  for (const message of messages) {
    const parentId = message.parentMessageId || Constants.NO_PARENT;
    if (!parentToChildrenMap.has(parentId)) {
      parentToChildrenMap.set(parentId, []);
    }
    parentToChildrenMap.get(parentId)?.push(message);
  }

  // Find the target message
  const targetMessage = messages.find((msg) => msg.messageId === targetMessageId);
  if (!targetMessage) {
    // Fail closed: a stale or malformed target must never widen the share from a
    // selected branch/level to the entire conversation.
    return [];
  }

  const visited = new Set<string>();
  const rootMessages = parentToChildrenMap.get(Constants.NO_PARENT) || [];
  let currentLevel = rootMessages.length > 0 ? [...rootMessages] : [targetMessage];
  const results = new Set<T>(currentLevel);
  let targetFound = currentLevel.some((msg) => msg.messageId === targetMessageId);

  // Check if the target message is at the root level
  if (
    currentLevel.some((msg) => msg.messageId === targetMessageId) &&
    targetMessage.parentMessageId === Constants.NO_PARENT
  ) {
    return Array.from(results);
  }

  // Iterate level by level until the target is found
  while (!targetFound && currentLevel.length > 0) {
    const nextLevel: T[] = [];
    for (const node of currentLevel) {
      if (visited.has(node.messageId)) {
        continue;
      }
      visited.add(node.messageId);
      const children = parentToChildrenMap.get(node.messageId) || [];
      for (const child of children) {
        if (visited.has(child.messageId)) {
          continue;
        }
        nextLevel.push(child);
        results.add(child);
        if (child.messageId === targetMessageId) {
          targetFound = true;
        }
      }
    }
    currentLevel = nextLevel;
  }

  // Fail closed: an orphaned target (an import or a partial delete broke its parent
  // chain) is never reached from the roots, and returning the levels accumulated on
  // the way would publish the whole conversation instead of the selected branch.
  if (!targetFound) {
    return [];
  }

  return Array.from(results);
}

export interface SharedLinkAccessRecord {
  _id: string;
  conversationId: string;
  user?: string;
  shareId?: string;
  tenantId?: string;
  isPublic?: boolean;
  expiredAt?: Date;
  /** The artifact versions that were shared with the link, where the lookup reads them. */
  artifacts?: ArtifactVersionRef[];
}

/** Factory function that takes mongoose instance and returns the methods */
export function createShareMethods(mongoose: typeof import('mongoose')): {
  findShareConversationRetention: (
    user: string,
    conversationId: string,
  ) => Promise<{ isTemporary?: boolean; expiredAt?: Date } | null>;
  findActiveSharedLink: (shareId: string) => Promise<SharedLinkAccessRecord | null>;
  findSharedLinkById: (resourceId: string) => Promise<SharedLinkAccessRecord | null>;
  findExistingSharedLinkIds: (resourceIds: string[]) => Promise<string[]>;
  findOwnedSharedLink: (user: string, shareId: string) => Promise<SharedLinkAccessRecord | null>;
  clearSharedLinkLegacyVisibility: (resourceId: string) => Promise<void>;
  deleteSharedLinkById: (resourceId: string) => Promise<void>;
  getSharedLink: (user: string, conversationId: string) => Promise<t.GetShareLinkResult>;
  getSharedLinks: (
    user: string,
    pageParam?: Date | string,
    pageSize?: number,
    sortBy?: string,
    sortDirection?: string,
    search?: string,
  ) => Promise<t.SharedLinksResult>;
  createSharedLink: (
    user: string,
    conversationId: string,
    targetMessageId?: string,
    expiredAt?: Date,
    snapshotFiles?: boolean,
    preflight?: SharedLinkContentPreflight,
    chooseArtifacts?: ChooseSharedArtifacts,
  ) => Promise<t.CreateShareResult>;
  updateSharedLink: (
    user: string,
    shareId: string,
    targetMessageId?: string,
    expiredAt?: Date | null,
    snapshotFiles?: boolean,
    preflight?: SharedLinkContentPreflight,
    beforePublish?: () => void | Promise<void>,
    chooseArtifacts?: ChooseSharedArtifacts,
  ) => Promise<t.UpdateShareResult>;
  /** The artifact versions that a person's own chat shows, up to a message of it. */
  getShownArtifacts: (
    user: string,
    conversationId: string,
    targetMessageId?: string,
  ) => Promise<ArtifactVersionRef[]>;
  deleteSharedLink: (user: string, shareId: string) => Promise<t.DeleteShareResult | null>;
  getSharedMessages: (
    shareId: string,
    shareObjectId?: string,
    options?: GetSharedMessagesOptions,
  ) => Promise<t.SharedMessagesResult | null>;
  getSharedForkSnapshot: (
    shareId: string,
    shareObjectId?: string,
    options?: GetSharedMessagesOptions,
  ) => Promise<SharedForkSnapshot | null>;
  getProjectChatSnapshot: (
    projectId: string,
    chatId: string,
    options?: GetSharedMessagesOptions,
  ) => Promise<SharedForkSnapshot | null>;
  getSharedLinkFile: (
    shareId: string,
    fileId: string,
  ) => Promise<{
    file: t.SharedFileSnapshot | null;
    hasSnapshots: boolean;
    optedOut: boolean;
    owner: string | null;
  }>;
  backfillSharedLinkFiles: (
    shareId: string,
    fileId?: string,
  ) => Promise<t.SharedFileSnapshot | t.SharedFileSnapshot[] | null>;
  deleteAllSharedLinks: (
    user: string,
    beforeDelete?: (resourceIds: string[]) => Promise<void>,
  ) => Promise<t.DeleteAllSharesResult & { deletedIds: string[] }>;
  deleteConvoSharedLink: (
    user: string,
    conversationId: string,
  ) => Promise<t.DeleteAllSharesResult & { deletedIds: string[] }>;
} {
  let claimIndex: Promise<void> | undefined;

  /**
   * Whether the collection already holds the claim index. MongoDB checks the `createIndex`
   * privilege even for an index that exists, so an index provisioned apart from the
   * application's credentials is found here rather than rebuilt. A collection that does not
   * exist yet has none.
   */
  async function hasClaimIndex(SharedLink: Model<t.ISharedLink>): Promise<boolean> {
    const indexes = (await SharedLink.listIndexes().catch((error: unknown) => {
      if ((error as { code?: unknown } | null)?.code === NAMESPACE_NOT_FOUND) {
        return [];
      }
      throw error;
    })) as {
      key?: Record<string, unknown>;
      unique?: boolean;
      partialFilterExpression?: Record<string, unknown>;
    }[];
    const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
    return indexes.some(
      (index) =>
        index.unique === true &&
        same(index.key, CLAIM_INDEX) &&
        same(index.partialFilterExpression, CLAIM_INDEX_OPTIONS.partialFilterExpression),
    );
  }

  /**
   * The claim index is what keeps a second create for a key from deciding beside the first, and
   * no ordering of the re-reads alone keeps exactly one link, so every create requires it.
   * `MONGO_AUTO_INDEX=false` skips schema indexes, so it is built before the first create when
   * missing. A failed build is tried again by the next create; one still running past the wait
   * fails the create instead of holding the request, as the resource lock's index does.
   */
  async function requireClaimIndex(SharedLink: Model<t.ISharedLink>): Promise<void> {
    claimIndex ??= (async () => {
      if (await hasClaimIndex(SharedLink)) {
        return;
      }
      await buildIndexWithRetry(
        /** Only this index: building every share index would override `MONGO_AUTO_INDEX=false`. */
        // eslint-disable-next-line no-restricted-syntax -- Index DDL; tenant isolation scopes reads and writes, not index builds.
        () => SharedLink.collection.createIndex(CLAIM_INDEX, CLAIM_INDEX_OPTIONS),
        'createIndex(sharedlinks.user_1_claim_1)',
      );
    })().catch((error: unknown) => {
      claimIndex = undefined;
      throw error;
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        claimIndex,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Claim index not ready within ${CLAIM_INDEX_WAIT_MS}ms`)),
            CLAIM_INDEX_WAIT_MS,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  function accessRecord(share: t.ISharedLink | null): SharedLinkAccessRecord | null {
    if (!share?._id) {
      return null;
    }
    return {
      _id: share._id.toString(),
      conversationId: share.conversationId,
      user: share.user?.toString(),
      shareId: share.shareId,
      tenantId: share.tenantId,
      expiredAt: share.expiredAt,
      ...(share.artifacts && { artifacts: share.artifacts }),
      ...('isPublic' in share
        ? { isPublic: (share as t.ISharedLink & { isPublic?: boolean }).isPublic }
        : {}),
    };
  }

  async function findShareConversationRetention(
    user: string,
    conversationId: string,
  ): Promise<{ isTemporary?: boolean; expiredAt?: Date } | null> {
    const Conversation = mongoose.models.Conversation as Model<t.IConversation>;
    return Conversation.findOne({ conversationId, user })
      .select('isTemporary expiredAt -_id')
      .lean();
  }

  async function findActiveSharedLink(shareId: string): Promise<SharedLinkAccessRecord | null> {
    const SharedLink = mongoose.models.SharedLink as Model<t.ISharedLink>;
    return accessRecord(
      await SharedLink.findOne({
        shareId,
        projectId: null,
        ...activeExpirationFilter<t.ISharedLink>(),
      })
        .select('_id conversationId user shareId tenantId expiredAt isPublic artifacts')
        .lean(),
    );
  }

  async function findSharedLinkById(resourceId: string): Promise<SharedLinkAccessRecord | null> {
    const SharedLink = mongoose.models.SharedLink as Model<t.ISharedLink>;
    return accessRecord(
      await SharedLink.findOne({ _id: resourceId, projectId: null })
        .select('_id conversationId user shareId tenantId expiredAt isPublic')
        .lean(),
    );
  }

  /** The ids among `resourceIds` whose shared link rows still exist. */
  async function findExistingSharedLinkIds(resourceIds: string[]): Promise<string[]> {
    if (resourceIds.length === 0) {
      return [];
    }
    const SharedLink = mongoose.models.SharedLink as Model<t.ISharedLink>;
    const links = await SharedLink.find({ _id: { $in: resourceIds } })
      .select('_id')
      .lean();
    return links.map((link) => link._id.toString());
  }

  async function findOwnedSharedLink(
    user: string,
    shareId: string,
  ): Promise<SharedLinkAccessRecord | null> {
    const SharedLink = mongoose.models.SharedLink as Model<t.ISharedLink>;
    return accessRecord(
      await SharedLink.findOne({ user, shareId })
        .select('_id conversationId user tenantId expiredAt')
        .lean(),
    );
  }

  async function clearSharedLinkLegacyVisibility(resourceId: string): Promise<void> {
    await mongoose.connection
      .db!.collection('sharedlinks')
      .updateOne({ _id: new Types.ObjectId(resourceId) }, { $unset: { isPublic: 1 } });
  }

  async function deleteSharedLinkById(resourceId: string): Promise<void> {
    await mongoose.models.SharedLink.deleteOne({ _id: resourceId });
  }

  async function getSharedMessages(
    shareId: string,
    shareObjectId?: string,
    options?: GetSharedMessagesOptions,
  ): Promise<t.SharedMessagesResult | null> {
    const snapshot = await readSharedSnapshot(shareId, shareObjectId, options, false);
    return snapshot?.share ?? null;
  }

  /** Internal read for authorized forks. Keep the spec separate from the public projection. */
  function getSharedForkSnapshot(
    shareId: string,
    shareObjectId?: string,
    options?: GetSharedMessagesOptions,
  ): Promise<SharedForkSnapshot | null> {
    return readSharedSnapshot(shareId, shareObjectId, options, true);
  }

  /** The caller has checked that the reader may open the project and that the chat is shared. */
  function getProjectChatSnapshot(
    projectId: string,
    chatId: string,
    options?: GetSharedMessagesOptions,
  ): Promise<SharedForkSnapshot | null> {
    return readSharedSnapshot(chatId, chatId, options, true, projectId);
  }

  async function readSharedSnapshot(
    shareId: string,
    shareObjectId: string | undefined,
    options: GetSharedMessagesOptions | undefined,
    includeSpec: boolean,
    projectId?: string,
  ): Promise<SharedForkSnapshot | null> {
    let preflightFailed = false;
    try {
      const SharedLink = mongoose.models.SharedLink as Model<t.ISharedLink>;
      const query = shareObjectId
        ? SharedLink.findOne({
            _id: shareObjectId,
            projectId: projectId ?? null,
            ...activeExpirationFilter<t.ISharedLink>(),
          })
        : SharedLink.findOne({
            shareId,
            projectId: projectId ?? null,
            ...activeExpirationFilter<t.ISharedLink>(),
          });

      const share = await loadSettledShare(SharedLink, () =>
        query
          .clone()
          .populate({
            path: 'messages',
            select: `${CLIENT_MESSAGE_SELECT.replace(' -privateTextTokens', '')} +privateTextTokens +providerBlock`,
          })
          .select(includeSpec ? '+spec' : '')
          .lean<Omit<t.ISharedLink, 'messages'> & { messages: t.IMessage[] }>(),
      );

      if (!share?.conversationId) {
        return null;
      }

      /** Filtered messages based on targetMessageId if present (branch-specific sharing) */
      let messagesToShare: t.IMessage[] = applySharedParents(share.messages, share.publicParents);
      if (share.targetMessageId && !share.fixedMessageSet) {
        messagesToShare = getMessagesUpToTarget(messagesToShare, share.targetMessageId);
      }
      if (projectId) {
        messagesToShare = closeSharedGaps(messagesToShare, share.publicParents);
      }
      const owner = projectId ? share.author : share.user;

      // Keep anonymous ids consistent within a response without retaining a
      // process-global map. Global maps let viewers correlate the same private
      // conversation/assistant across distinct links and grow without bounds.
      const anonymizeConvoId = memoizedAnonymizeId('convo');
      const anonymizeAssistantId = memoizedAnonymizeId('a');
      const memoizedMessageId = memoizedAnonymizeId('msg');
      const anonymizeMessageId = (id: string) =>
        !id || id === Constants.NO_PARENT ? Constants.NO_PARENT : memoizedMessageId(id);
      const newConvoId = anonymizeConvoId(share.conversationId);
      const resolvedShareId = projectId ? shareId : share.shareId || shareId;

      /**
       * Files are included only when the admin feature is enabled (options) AND the
       * link's own choice wasn't opted out (`snapshotFiles === false`). When
       * excluded, files/attachments are stripped from the payload so nothing leaks
       * through the owner's original paths. Legacy links (no per-link choice and no
       * snapshot yet) are backfilled here so their first view rewrites correctly.
       */
      const adminEnabled = options?.snapshotFiles !== false;
      const perLinkEnabled = share.snapshotFiles !== false;
      const includeFiles = adminEnabled && perLinkEnabled;
      let fileSnapshots = share.fileSnapshots;
      const originalFileSnapshots = share.fileSnapshots;
      let shouldPersistEnrichedDeliveryPaths = false;
      const shouldPersistFileSnapshots =
        includeFiles && fileSnapshots === undefined && share._id != null;
      if (shouldPersistFileSnapshots) {
        fileSnapshots = await buildFileSnapshots(mongoose, messagesToShare, owner);
      } else if (includeFiles && fileSnapshots !== undefined) {
        const enriched = await enrichSnapshotDeliveryPaths(mongoose, share);
        fileSnapshots = enriched.snapshots;
        shouldPersistEnrichedDeliveryPaths = enriched.changed;
      }

      if (includeFiles) await hideTrashedMessageFiles(mongoose, messagesToShare, owner?.toString());
      const snapshotIds = includeFiles
        ? new Set<string>((fileSnapshots ?? []).map((snapshot) => snapshot.file_id))
        : new Set<string>();
      const textSourceIds = includeFiles
        ? new Set<string>(
            (fileSnapshots ?? [])
              .filter((snapshot) => snapshot.source === FileSources.text)
              .map((snapshot) => snapshot.file_id),
          )
        : new Set<string>();
      const deliveryPathById = includeFiles
        ? new Map(
            (fileSnapshots ?? []).flatMap((snapshot) =>
              snapshot.llmDeliveryPath == null
                ? []
                : [[snapshot.file_id, snapshot.llmDeliveryPath] as const],
            ),
          )
        : new Map<string, t.SharedFileSnapshot['llmDeliveryPath']>();
      const isShowing = share.artifacts?.length ? await options?.showArtifacts?.() : false;
      /** The share view has no conversation in scope, so whether this link may reveal a
       *  model travels in the payload — read off the very messages being returned. */
      const { messages, hasConfiguredSender } = anonymizeMessages(
        messagesToShare,
        newConvoId,
        projectId ? projectChatRoot(projectId, shareId) : linkRoot(resolvedShareId),
        snapshotIds,
        textSourceIds,
        deliveryPathById,
        includeFiles,
        anonymizeMessageId,
        anonymizeAssistantId,
        isShowing && share.artifacts ? new Set(share.artifacts.map(artifactKey)) : undefined,
      );
      const result: t.SharedMessagesResult = {
        shareId: resolvedShareId,
        title: share.title,
        ...(hasConfiguredSender ? { hasConfiguredSender: true } : {}),
        createdAt: share.createdAt,
        updatedAt: share.updatedAt,
        conversationId: newConvoId,
        messages,
      };

      try {
        await options?.preflight?.(result, { canonicalMessages: messagesToShare });
      } catch (error) {
        preflightFailed = true;
        throw error;
      }

      if (shouldPersistFileSnapshots) {
        await persistBackfilledSnapshots(
          SharedLink,
          { _id: share._id },
          share.__v,
          fileSnapshots ?? [],
        );
      } else if (
        shouldPersistEnrichedDeliveryPaths &&
        share._id != null &&
        originalFileSnapshots !== undefined
      ) {
        await SharedLink.updateOne(
          {
            _id: share._id,
            fileSnapshots: originalFileSnapshots,
            snapshotFiles: { $ne: false },
          },
          { $set: { fileSnapshots } },
          { timestamps: false },
        );
      }

      return { share: result, spec: share.spec };
    } catch (error) {
      if (preflightFailed) {
        throw error;
      }
      logger.error('[getSharedMessages] Error getting share link', {
        error: error instanceof Error ? error.message : 'Unknown error',
        shareId,
      });
      throw new ShareServiceError('Error getting share link', 'SHARE_FETCH_ERROR');
    }
  }

  /**
   * Get shared links for a specific user with pagination and search
   */
  async function getSharedLinks(
    user: string,
    pageParam?: Date | string,
    pageSize: number = 10,
    sortBy: string = 'createdAt',
    sortDirection: string = 'desc',
    search?: string,
  ): Promise<t.SharedLinksResult> {
    try {
      const SharedLink = mongoose.models.SharedLink as Model<t.ISharedLink>;
      const Conversation = mongoose.models.Conversation as SchemaWithMeiliMethods;
      const query: QueryFilter<t.ISharedLink> = {
        user,
        ...activeExpirationFilter<t.ISharedLink>(),
      };

      if (pageParam) {
        const op = sortDirection === 'desc' ? '$lt' : '$gt';
        const cursor = decodeSharedLinksCursor(pageParam);
        if (cursor) {
          /* Titles repeat and createdAt can collide, so a single-field boundary drops
             every row that ties with the last one on the previous page. `_id` breaks
             the tie. Nested under `$and` because the expiration filter owns `$or`. */
          query.$and = [
            {
              $or: buildSharedLinksCursorClauses(cursor, sortBy, sortDirection === 'desc'),
            },
          ];
        } else {
          query[sortBy] = { [op]: pageParam };
        }
      }

      if (search && search.trim()) {
        try {
          const searchResults = await Conversation.meiliSearch(search, {
            filter: `user = "${user}"`,
            limit: MEILI_SEARCH_LIMIT,
            attributesToRetrieve: ['conversationId'],
          });

          if (!searchResults?.hits?.length) {
            return {
              links: [],
              nextCursor: undefined,
              hasNextPage: false,
            };
          }

          const conversationIds = searchResults.hits.flatMap(({ conversationId }) =>
            typeof conversationId === 'string' ? [conversationId] : [],
          );
          query['conversationId'] = { $in: conversationIds };
        } catch (searchError) {
          logger.error('[getSharedLinks] Meilisearch error', {
            error: searchError instanceof Error ? searchError.message : 'Unknown error',
            user,
          });
          return {
            links: [],
            nextCursor: undefined,
            hasNextPage: false,
          };
        }
      }

      const sort: Record<string, 1 | -1> = {};
      sort[sortBy] = sortDirection === 'desc' ? -1 : 1;
      sort._id = sort[sortBy];

      const sharedLinks = await SharedLink.find(query)
        .sort(sort)
        .limit(pageSize + 1)
        .select('-__v -user')
        .lean();

      const hasNextPage = sharedLinks.length > pageSize;
      const links = sharedLinks.slice(0, pageSize);

      const nextCursor = hasNextPage
        ? encodeSharedLinksCursor(links[links.length - 1], sortBy)
        : undefined;

      return {
        links: links.map((link) => ({
          shareId: link.shareId || '',
          title: link?.title || 'Untitled',
          createdAt: link.createdAt || new Date(),
          conversationId: link.conversationId,
        })),
        nextCursor,
        hasNextPage,
      };
    } catch (error) {
      logger.error('[getSharedLinks] Error getting shares', {
        error: error instanceof Error ? error.message : 'Unknown error',
        user,
      });
      throw new ShareServiceError('Error getting shares', 'SHARES_FETCH_ERROR');
    }
  }

  /**
   * Delete all shared links for a user
   */
  async function deleteAllSharedLinks(
    user: string,
    beforeDelete?: (resourceIds: string[]) => Promise<void>,
  ): Promise<t.DeleteAllSharesResult & { deletedIds: string[] }> {
    let cleanupFailed = false;
    try {
      const SharedLink = mongoose.models.SharedLink as Model<t.ISharedLink>;
      const links = await SharedLink.find({ user }).select('_id').lean();
      const ids = links.map((l) => l._id.toString());
      try {
        await beforeDelete?.(ids);
      } catch (error) {
        cleanupFailed = true;
        throw error;
      }
      const result = await SharedLink.deleteMany({ user });
      /** Chats shared with projects, which are no links and have no grants. */
      await SharedLink.deleteMany({ author: user });
      return {
        message: 'All shared links deleted successfully',
        deletedCount: result.deletedCount,
        deletedIds: ids,
      };
    } catch (error) {
      if (cleanupFailed) {
        throw error;
      }
      logger.error('[deleteAllSharedLinks] Error deleting shared links', {
        error: error instanceof Error ? error.message : 'Unknown error',
        user,
      });
      throw new ShareServiceError('Error deleting shared links', 'BULK_DELETE_ERROR');
    }
  }

  /**
   * Delete shared links by conversation ID
   */
  async function deleteConvoSharedLink(
    user: string,
    conversationId: string,
  ): Promise<t.DeleteAllSharesResult & { deletedIds: string[] }> {
    if (!user || !conversationId) {
      throw new ShareServiceError('Missing required parameters', 'INVALID_PARAMS');
    }

    try {
      const SharedLink = mongoose.models.SharedLink as Model<t.ISharedLink>;
      await SharedLink.deleteOne({ _id: projectChatId(user, conversationId) });
      const links = await SharedLink.find({ user, conversationId }).select('_id').lean();
      const ids = links.map((l) => l._id.toString());
      const result = await SharedLink.deleteMany({ user, conversationId });
      return {
        message: 'Shared links deleted successfully',
        deletedCount: result.deletedCount,
        deletedIds: ids,
      };
    } catch (error) {
      logger.error('[deleteConvoSharedLink] Error deleting shared links', {
        error: error instanceof Error ? error.message : 'Unknown error',
        user,
        conversationId,
      });
      throw new ShareServiceError('Error deleting shared links', 'SHARE_DELETE_ERROR');
    }
  }

  /**
   * Create a new shared link for a conversation
   */
  async function createSharedLink(
    user: string,
    conversationId: string,
    targetMessageId?: string,
    expiredAt?: Date,
    snapshotFiles: boolean = true,
    preflight?: SharedLinkContentPreflight,
    chooseArtifacts?: ChooseSharedArtifacts,
  ): Promise<t.CreateShareResult> {
    if (!user || !conversationId) {
      throw new ShareServiceError('Missing required parameters', 'INVALID_PARAMS');
    }
    let preflightFailed = false;
    try {
      const Message = mongoose.models.Message as SchemaWithMeiliMethods;
      const SharedLink = mongoose.models.SharedLink as Model<t.ISharedLink>;
      const Conversation = mongoose.models.Conversation as Model<t.IConversation>;

      const [existingShare, conversation] = await Promise.all([
        SharedLink.findOne({
          conversationId,
          user,
          ...activeExpirationFilter<t.ISharedLink>(),
          ...(targetMessageId && { targetMessageId }),
        })
          .select('-_id -__v -user')
          .lean() as Promise<t.ISharedLink | null>,
        Conversation.findOne({ conversationId, user })
          .select(
            'title spec messageHistoryRevision +messageDeletionInProgress +playgroundPublication +playgroundSequence -_id',
          )
          .lean(),
      ]);

      if (existingShare) {
        logger.error('[createSharedLink] Share already exists', {
          user,
          conversationId,
          targetMessageId,
        });
        throw new ShareServiceError('Share already exists', 'SHARE_EXISTS');
      }

      // Check if user owns the conversation
      if (!conversation) {
        throw new ShareServiceError(
          'Conversation not found or access denied',
          'CONVERSATION_NOT_FOUND',
        );
      }

      if (conversation.messageDeletionInProgress || conversation.playgroundPublication) {
        throw new ShareServiceError(
          'Shared history is changing. Please retry.',
          'SHARE_REVISION_MISMATCH',
        );
      }
      const conversationMessages = await Message.find({ conversationId, user })
        .select('+privateTextTokens')
        .sort({ createdAt: 1 })
        .lean();

      // Check if there are any messages to share
      if (!conversationMessages || conversationMessages.length === 0) {
        throw new ShareServiceError('No messages to share', 'NO_MESSAGES');
      }

      if (
        targetMessageId &&
        !conversationMessages.some((message) => message.messageId === targetMessageId)
      ) {
        throw new ShareServiceError('Target message not found', 'TARGET_MESSAGE_NOT_FOUND');
      }

      const title = conversation.title || 'Untitled';

      const messagesForSnapshot = conversationMessages as unknown as t.IMessage[];
      const messagesToShare = targetMessageId
        ? getMessagesUpToTarget(messagesForSnapshot, targetMessageId)
        : messagesForSnapshot;
      try {
        await preflight?.({ title, messages: messagesToShare });
      } catch (error) {
        preflightFailed = true;
        throw error;
      }
      const fileSnapshots = snapshotFiles
        ? await buildFileSnapshots(mongoose, messagesToShare, user)
        : [];
      /** The share serves these files for as long as it lives, so they are made safe before it exists. */
      await holdFiles(
        mongoose,
        fileSnapshots.map((snapshot) => snapshot.file_id),
        holdScope(user),
        { expiredAt },
      );
      const artifacts = await chooseArtifacts?.(shownArtifacts(messagesToShare));

      const key = { conversationId, user, targetMessageId };
      await requireClaimIndex(SharedLink);
      const shareId = nanoid();
      const created = await insertClaimed(
        SharedLink,
        {
          shareId,
          conversationId,
          messages: conversationMessages,
          ...(conversation.playgroundSequence && {
            playgroundFence: conversation.playgroundSequence,
          }),
          title,
          spec: conversation.spec || undefined,
          user,
          snapshotFiles,
          ...(targetMessageId && { targetMessageId }),
          ...(expiredAt && { expiredAt }),
          ...(snapshotFiles && { fileSnapshots }),
          ...(artifacts && { artifacts }),
        },
        key,
      );

      const stable = await Conversation.exists({
        user,
        conversationId,
        messageHistoryRevision: conversation.messageHistoryRevision ?? null,
        playgroundSequence: conversation.playgroundSequence ?? null,
        messageDeletionInProgress: null,
        playgroundPublication: null,
      });
      if (!stable) {
        await SharedLink.deleteOne({ _id: created._id, shareId });
        throw new ShareServiceError(
          'Shared history is changing. Please retry.',
          'SHARE_REVISION_MISMATCH',
        );
      }

      if (await hasActiveRival(SharedLink, created, key)) {
        await SharedLink.deleteOne({ _id: created._id });
        logger.warn('[createSharedLink] Concurrent create lost to an existing share', {
          user,
          conversationId,
          targetMessageId,
        });
        throw new ShareServiceError('Share already exists', 'SHARE_EXISTS');
      }

      return { _id: created._id.toString(), shareId, conversationId, targetMessageId };
    } catch (error) {
      if (preflightFailed) {
        throw error;
      }
      if (error instanceof ShareServiceError) {
        throw error;
      }
      logger.error('[createSharedLink] Error creating shared link', {
        error: error instanceof Error ? error.message : 'Unknown error',
        user,
        conversationId,
        targetMessageId,
      });
      throw new ShareServiceError('Error creating shared link', 'SHARE_CREATE_ERROR');
    }
  }

  /**
   * Get a shared link for a conversation
   */
  async function getSharedLink(
    user: string,
    conversationId: string,
  ): Promise<t.GetShareLinkResult> {
    if (!user || !conversationId) {
      throw new ShareServiceError('Missing required parameters', 'INVALID_PARAMS');
    }

    try {
      const SharedLink = mongoose.models.SharedLink as Model<t.ISharedLink>;
      const share = (await SharedLink.findOne({
        conversationId,
        user,
        ...activeExpirationFilter<t.ISharedLink>(),
      })
        .select('shareId targetMessageId snapshotFiles artifacts _id')
        .sort({ updatedAt: -1 })
        .lean()) as {
        shareId?: string;
        targetMessageId?: string;
        snapshotFiles?: boolean;
        artifacts?: ArtifactVersionRef[];
        _id?: import('mongoose').Types.ObjectId;
      } | null;

      if (!share) {
        return { shareId: null, success: false };
      }

      return {
        _id: share._id?.toString(),
        shareId: share.shareId || null,
        targetMessageId: share.targetMessageId,
        snapshotFiles: share.snapshotFiles,
        includeArtifacts: share.artifacts !== undefined,
        success: true,
      };
    } catch (error) {
      logger.error('[getSharedLink] Error getting shared link', {
        error: error instanceof Error ? error.message : 'Unknown error',
        user,
        conversationId,
      });
      throw new ShareServiceError('Error getting shared link', 'SHARE_FETCH_ERROR');
    }
  }

  /**
   * Update a shared link with new messages
   */
  async function updateSharedLink(
    user: string,
    shareId: string,
    targetMessageId?: string,
    expiredAt?: Date | null,
    snapshotFiles: boolean = true,
    preflight?: SharedLinkContentPreflight,
    beforePublish?: () => void | Promise<void>,
    chooseArtifacts?: ChooseSharedArtifacts,
  ): Promise<t.UpdateShareResult> {
    if (!user || !shareId) {
      throw new ShareServiceError('Missing required parameters', 'INVALID_PARAMS');
    }

    let preflightFailed = false;
    try {
      const SharedLink = mongoose.models.SharedLink as Model<t.ISharedLink>;
      const Message = mongoose.models.Message as SchemaWithMeiliMethods;
      const share = (await SharedLink.findOne({ shareId, user })
        .select('-user')
        .lean()) as t.ISharedLink | null;

      if (!share) {
        throw new ShareServiceError('Share not found', 'SHARE_NOT_FOUND');
      }

      const Conversation = mongoose.models.Conversation as Model<t.IConversation>;
      const key = { conversationId: share.conversationId, user };
      const conversation = await Conversation.findOne(key)
        .select('spec +messageDeletionInProgress +playgroundPublication -_id')
        .lean();
      if (conversation?.messageDeletionInProgress || conversation?.playgroundPublication) {
        throw new ShareServiceError(
          'Shared history is changing. Please retry.',
          'SHARE_REVISION_MISMATCH',
        );
      }
      const updatedMessages = await Message.find(key)
        .select('+privateTextTokens')
        .sort({ createdAt: 1 })
        .lean();
      const spec = conversation?.spec;

      if (updatedMessages.length === 0) {
        throw new ShareServiceError('No messages to share', 'NO_MESSAGES');
      }

      const hasNewExpiration = expiredAt instanceof Date;
      const storedTargetMessageId = targetMessageId ?? share.targetMessageId;
      if (
        storedTargetMessageId &&
        !updatedMessages.some((message) => message.messageId === storedTargetMessageId)
      ) {
        throw new ShareServiceError('Target message not found', 'TARGET_MESSAGE_NOT_FOUND');
      }
      const resolvedTargetMessageId =
        targetMessageId ??
        (storedTargetMessageId
          ? advanceTargetToBranchTail(
              updatedMessages as unknown as t.IMessage[],
              storedTargetMessageId,
            )
          : undefined);
      const messagesForSnapshot = updatedMessages as unknown as t.IMessage[];
      const messagesToShare = resolvedTargetMessageId
        ? getMessagesUpToTarget(messagesForSnapshot, resolvedTargetMessageId)
        : messagesForSnapshot;
      try {
        await preflight?.({
          title: share.title || 'Untitled',
          messages: messagesToShare,
        });
      } catch (error) {
        preflightFailed = true;
        throw error;
      }
      const fileSnapshots = snapshotFiles
        ? await buildFileSnapshots(mongoose, messagesToShare, user)
        : [];
      await holdFiles(
        mongoose,
        fileSnapshots.map((snapshot) => snapshot.file_id),
        holdScope(user),
        { expiredAt: expiredAt === undefined ? share.expiredAt : expiredAt },
      );
      const artifacts = await chooseArtifacts?.(shownArtifacts(messagesToShare));
      // Clear any prior snapshot when snapshotting is off so a disabled-feature
      // update can't keep serving stale file ids that the update dropped.
      const unset = {
        fixedMessageSet: 1,
        publicParents: 1,
        playgroundSnapshot: 1,
        ...(expiredAt === null ? { expiredAt: 1 } : {}),
        ...(snapshotFiles ? {} : { fileSnapshots: 1 }),
        ...(artifacts ? {} : { artifacts: 1 }),
        ...(spec ? {} : { spec: 1 }),
      };
      const update = {
        $inc: { __v: 1 },
        $set: {
          messages: updatedMessages,
          user,
          snapshotFiles,
          ...(spec && { spec }),
          ...(resolvedTargetMessageId && { targetMessageId: resolvedTargetMessageId }),
          ...(hasNewExpiration && { expiredAt }),
          ...(snapshotFiles && { fileSnapshots }),
          ...(artifacts && { artifacts }),
        },
        ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}),
      };

      try {
        await beforePublish?.();
      } catch (error) {
        if (
          typeof error === 'object' &&
          error &&
          'code' in error &&
          error.code === 'RESOURCE_PERMISSIONS_BUSY'
        ) {
          throw new ShareServiceError(
            'Share publication is busy. Please retry.',
            'RESOURCE_PERMISSIONS_BUSY',
          );
        }
        throw error;
      }

      const updatedShare = (await SharedLink.findOneAndUpdate(
        { _id: share._id, shareId, user, __v: share.__v ?? { $exists: false } },
        update,
        {
          returnDocument: 'after',
          upsert: false,
          runValidators: true,
        },
      ).lean()) as t.ISharedLink | null;

      if (!updatedShare) {
        throw new ShareServiceError(
          'Shared history changed. Please retry.',
          'SHARE_REVISION_MISMATCH',
        );
      }

      return {
        _id: updatedShare._id?.toString(),
        shareId,
        conversationId: updatedShare.conversationId,
        targetMessageId: updatedShare.targetMessageId,
      };
    } catch (error) {
      if (preflightFailed) {
        throw error;
      }
      if (!(error instanceof ShareServiceError && EXPECTED_SHARE_REJECTION_CODES.has(error.code))) {
        logger.error('[updateSharedLink] Error updating shared link', {
          error: error instanceof Error ? error.message : 'Unknown error',
          user,
          shareId,
        });
      }
      throw new ShareServiceError(
        error instanceof ShareServiceError ? error.message : 'Error updating shared link',
        error instanceof ShareServiceError ? error.code : 'SHARE_UPDATE_ERROR',
      );
    }
  }

  async function getShownArtifacts(
    user: string,
    conversationId: string,
    targetMessageId?: string,
  ): Promise<ArtifactVersionRef[]> {
    const Message = mongoose.models.Message as Model<t.IMessage>;
    const messages = await Message.find({ conversationId, user })
      .select('messageId parentMessageId content.tool_call createdAt')
      .sort({ createdAt: 1 })
      .lean<t.IMessage[]>();
    return shownArtifacts(
      targetMessageId ? getMessagesUpToTarget(messages, targetMessageId) : messages,
    );
  }

  /**
   * Delete a shared link
   */
  async function deleteSharedLink(
    user: string,
    shareId: string,
  ): Promise<t.DeleteShareResult | null> {
    if (!user || !shareId) {
      throw new ShareServiceError('Missing required parameters', 'INVALID_PARAMS');
    }

    try {
      const SharedLink = mongoose.models.SharedLink as Model<t.ISharedLink>;
      const result = await SharedLink.findOneAndDelete({ shareId, user }).lean();

      if (!result) {
        return null;
      }

      return {
        _id: result._id?.toString(),
        success: true,
        shareId,
        message: 'Share deleted successfully',
      };
    } catch (error) {
      logger.error('[deleteSharedLink] Error deleting shared link', {
        error: error instanceof Error ? error.message : 'Unknown error',
        user,
        shareId,
      });
      throw new ShareServiceError('Error deleting shared link', 'SHARE_DELETE_ERROR');
    }
  }

  /**
   * Resolve a single file snapshot entry for a shared link, used by the
   * share-scoped file routes to authorize a file without the owner's ACL.
   * `hasSnapshots` distinguishes a legacy share (field absent → caller may
   * backfill) from an ordinary miss (field present but file not in it → 404,
   * no rebuild). `optedOut` is the per-link "share files" choice — when true the
   * route must 404 and never backfill, so an opted-out link can't expose files.
   */
  async function getSharedLinkFile(
    shareId: string,
    fileId: string,
  ): Promise<{
    file: t.SharedFileSnapshot | null;
    hasSnapshots: boolean;
    optedOut: boolean;
    owner: string | null;
  }> {
    const SharedLink = mongoose.models.SharedLink as Model<t.ISharedLink>;
    const share = (await SharedLink.findOne({
      shareId,
      projectId: null,
      ...activeExpirationFilter<t.ISharedLink>(),
    })
      .select('fileSnapshots snapshotFiles user')
      .lean()) as Pick<t.ISharedLink, 'fileSnapshots' | 'snapshotFiles' | 'user'> | null;

    if (!share) {
      return { file: null, hasSnapshots: false, optedOut: false, owner: null };
    }

    const hasSnapshots = share.fileSnapshots !== undefined;
    const optedOut = share.snapshotFiles === false;
    const file = share.fileSnapshots?.find((snapshot) => snapshot.file_id === fileId) ?? null;
    return { file, hasSnapshots, optedOut, owner: share.user?.toString() ?? null };
  }

  /**
   * Lazily build and persist the file snapshot for a legacy shared link that
   * predates the feature. Mirrors the lazy migration done for legacy ACL grants.
   * Returns the requested entry (or the full snapshot when no fileId is given).
   */
  async function backfillSharedLinkFiles(
    shareId: string,
    fileId?: string,
  ): Promise<t.SharedFileSnapshot | t.SharedFileSnapshot[] | null> {
    try {
      const SharedLink = mongoose.models.SharedLink as Model<t.ISharedLink>;
      const share = await loadSettledShare(SharedLink, () =>
        SharedLink.findOne({
          shareId,
          projectId: null,
          ...activeExpirationFilter<t.ISharedLink>(),
        })
          .populate({ path: 'messages', select: '-_id -__v -user' })
          .lean<Omit<t.ISharedLink, 'messages'> & { messages: t.IMessage[] }>(),
      );

      if (!share) {
        return null;
      }

      let messages: t.IMessage[] = applySharedParents(share.messages ?? [], share.publicParents);
      if (share.targetMessageId && !share.fixedMessageSet) {
        messages = getMessagesUpToTarget(messages, share.targetMessageId);
      }

      const fileSnapshots = await persistBackfilledSnapshots(
        SharedLink,
        { shareId },
        share.__v,
        await buildFileSnapshots(mongoose, messages, share.user),
      );

      if (fileId) {
        return fileSnapshots.find((snapshot) => snapshot.file_id === fileId) ?? null;
      }
      return fileSnapshots;
    } catch (error) {
      logger.error('[backfillSharedLinkFiles] Error backfilling file snapshots', {
        error: error instanceof Error ? error.message : 'Unknown error',
        shareId,
      });
      return null;
    }
  }

  // Return all methods
  return {
    findShareConversationRetention,
    findActiveSharedLink,
    findSharedLinkById,
    findExistingSharedLinkIds,
    findOwnedSharedLink,
    clearSharedLinkLegacyVisibility,
    deleteSharedLinkById,
    getSharedLink,
    getSharedLinks,
    createSharedLink,
    updateSharedLink,
    getShownArtifacts,
    deleteSharedLink,
    getSharedMessages,
    getSharedForkSnapshot,
    getProjectChatSnapshot,
    getSharedLinkFile,
    backfillSharedLinkFiles,
    deleteAllSharedLinks,
    deleteConvoSharedLink,
  };
}

export type ShareMethods = ReturnType<typeof createShareMethods>;
