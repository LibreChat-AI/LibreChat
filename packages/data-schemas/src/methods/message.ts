import {
  Constants,
  ContentTypes,
  A2A_STEP_TOOL,
  RetentionMode,
  isFailurePart,
  isRetiredEndpoint,
  isFailedToolOutput,
  PRIVATE_TEXT_MARKER,
  coveredByCompaction,
  backgroundResultMetadata,
  HITL_MESSAGE_FILTER_FIELDS,
  isForcedTemporaryRetention,
} from 'librechat-data-provider';
import type {
  ClientSession,
  DeleteResult,
  QueryFilter,
  QueryOptions,
  Model,
  Types,
  UpdateQuery,
} from 'mongoose';
import type {
  PluginNote,
  ToolRating,
  UserSubmittedMessageFieldPath,
} from 'librechat-data-provider';
import type { SearchParams } from 'meilisearch';
import type {
  PlaygroundHistory,
  PublicationRead,
  PublicationView,
  RowWitness,
} from './playgroundHistory';
import type { AppConfig, FilePlace, IContextEntry, IConversation, IMessage } from '~/types';
import type { SchemaWithMeiliMethods } from '~/models/plugins/mongoMeili';
import type { ISubagentContentChunk } from '~/models/subagentContent';
import type { CheckpointReservation } from './checkpointPublication';
import type { FixedScheduleWrites } from './fixedSchedule';
import type { GenerationTarget } from './generationFence';
import type { FileReferences } from './fileReferences';
import {
  splitProviderItems,
  deleteProviderItemsFields,
  mergeProviderItemsWithinBudget,
} from '~/utils/providerItems';
import {
  getGenerationWrites,
  clearGenerationFences,
  createGenerationFenceStorage,
} from './generationFence';
import { createChatExpirationDate, createTempChatExpirationDate } from '~/utils/tempChatRetention';
import { MEILI_INTERNAL_FIELDS, withoutMeiliIndexing } from '~/models/plugins/mongoMeili';
import { activeExpirationFilter, createFallbackRetentionDate } from '~/utils/retention';
import { FixedScheduleConflict, noFixedScheduleHold } from './fixedSchedule';
import { fitBoundAppSnapshots, hasBoundAppSnapshots } from './appSnapshots';
import { clearDeletionJournal, deletionJournal } from './deletionJournal';
import { applySharedParents, retainSharedParents } from './shareParents';
import { prepareSubagentContentDeletion } from './subagentContent';
import { SERVER_AUTHORED_MESSAGE_FILTER } from '~/utils/authored';
import { createCheckpointWriter } from './checkpointPublication';
import { sharedFileIds, getMessagesUpToTarget } from './share';
import { keepMarkup, mentionedMarkup } from './exhibit/markup';
import { tenantSafeBulkWrite } from '~/utils/tenantBulkWrite';
import { holdFiles, holdRows, holdScope } from './fileHolds';
import { shortenStoredErrors } from '~/utils/requestErrors';
import { storedAttachmentKey } from '~/utils/attachments';
import { createConversationRetention } from './retention';
import { hideTrashedMessageFiles } from './messageFiles';
import { CLIENT_MESSAGE_SELECT } from './messageSelect';
import { tenantStorage } from '~/config/tenantContext';
import { dropSharedMessage } from './projectChatRows';
import { fixedScheduleClaim } from './fixedSchedule';
import { referencedFileIds } from './fileReferences';
import { missingDefaults } from '~/utils/defaults';
import { createAclEntryMethods } from './aclEntry';
import { durableWrite } from '~/utils/durability';
import { historyLeaseKey } from '~/utils/lease';
import { readNamedFiles } from './namedFiles';
import logger from '~/config/winston';

/** Simple UUID v4 regex to replace zod validation */
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const wholeMarker = new RegExp(`^${PRIVATE_TEXT_MARKER}$`);
const HISTORY_BATCH_SIZE = 10_000;
const MAX_STORED_USER_SUBMITTED_PATHS = 256;
const MAX_NORMALIZED_USER_SUBMITTED_PATHS = MAX_STORED_USER_SUBMITTED_PATHS + 1;
const MAX_STORED_USER_SUBMITTED_FIELD_PATHS = MAX_NORMALIZED_USER_SUBMITTED_PATHS;
const MAX_USER_SUBMITTED_PATH_LENGTH = 2048;
const MAX_PROVENANCE_CAS_ATTEMPTS = 8;
const MAX_SUBAGENT_CONTROL_RECEIPTS = 64;
const MAX_SUBAGENT_CONTROL_MESSAGE_LENGTH = 4 * 1024;
/** One owner admits at most 64 terminal control invocations. The optimistic
 * writer therefore has enough rounds for every admitted receipt to converge. */
const MAX_SUBAGENT_CONTROL_RECEIPT_CAS_ATTEMPTS = 64;
const HITL_MESSAGE_FILTER_FIELD_SET = new Set<string>(HITL_MESSAGE_FILTER_FIELDS);

const CONTEXT_PRIVATE_FIELDS = ['contextUpdates', 'contextAnchor'] as const;

/** Written only through `saveMessage` metadata and `setMessageContextAnchor`, never from input. */
function stripContextFields(record: Record<string, unknown>): void {
  for (const key of Object.keys(record)) {
    if (CONTEXT_PRIVATE_FIELDS.some((field) => key === field || key.startsWith(`${field}.`))) {
      delete record[key];
    }
  }
}

function normalizeUserSubmittedPaths(paths: unknown): string[] {
  if (!Array.isArray(paths)) {
    return [];
  }
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const path of paths) {
    if (
      typeof path !== 'string' ||
      !path.startsWith('/') ||
      path.length > MAX_USER_SUBMITTED_PATH_LENGTH ||
      seen.has(path)
    ) {
      continue;
    }
    seen.add(path);
    normalized.push(path);
    if (normalized.length >= MAX_NORMALIZED_USER_SUBMITTED_PATHS) {
      break;
    }
  }
  return normalized;
}

function normalizeUserSubmittedMessageFieldPaths(values: unknown): UserSubmittedMessageFieldPath[] {
  if (!Array.isArray(values)) {
    return [];
  }
  const normalized: UserSubmittedMessageFieldPath[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (value == null || typeof value !== 'object') {
      continue;
    }
    const { path, field } = value as { path?: unknown; field?: unknown };
    if (
      typeof path !== 'string' ||
      !path.startsWith('/') ||
      path.length > MAX_USER_SUBMITTED_PATH_LENGTH ||
      typeof field !== 'string' ||
      !HITL_MESSAGE_FILTER_FIELD_SET.has(field)
    ) {
      continue;
    }
    const key = `${field}:${path}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    normalized.push({ path, field: field as UserSubmittedMessageFieldPath['field'] });
    if (normalized.length >= MAX_NORMALIZED_USER_SUBMITTED_PATHS) {
      break;
    }
  }
  return normalized;
}

function capNormalizedProvenance(
  userSubmittedPaths: readonly string[],
  userSubmittedMessageFieldPaths: readonly UserSubmittedMessageFieldPath[],
): {
  userSubmittedPaths: string[];
  userSubmittedMessageFieldPaths: UserSubmittedMessageFieldPath[];
  promoteWholeMessage: boolean;
} {
  return {
    userSubmittedPaths: userSubmittedPaths.slice(0, MAX_STORED_USER_SUBMITTED_PATHS),
    userSubmittedMessageFieldPaths: userSubmittedMessageFieldPaths.slice(
      0,
      MAX_STORED_USER_SUBMITTED_FIELD_PATHS,
    ),
    promoteWholeMessage: userSubmittedPaths.length > MAX_STORED_USER_SUBMITTED_PATHS,
  };
}

type StoredSubagentControlReceipt = NonNullable<
  NonNullable<IMessage['subagentTask']>['controlReceipts']
>[number];

const terminalControlReceipt = (receipt: StoredSubagentControlReceipt): boolean =>
  receipt.status === 'applied' || receipt.status === 'rejected' || receipt.status === 'failed';

function retainSubagentControlReceipts(
  current: StoredSubagentControlReceipt[],
  receipt: StoredSubagentControlReceipt,
): {
  status: 'updated' | 'unchanged' | 'conflict' | 'capacity';
  receipts: StoredSubagentControlReceipt[];
} {
  const existingIndex = current.findIndex(
    (candidate) => candidate.invocationId === receipt.invocationId,
  );
  let merged: StoredSubagentControlReceipt[];
  if (existingIndex < 0) {
    merged = [...current, receipt];
  } else {
    const existing = current[existingIndex];
    if (existing.fingerprint !== receipt.fingerprint) {
      return { status: 'conflict', receipts: current };
    }
    if (
      terminalControlReceipt(existing) ||
      existing.status === receipt.status ||
      (existing.status === 'accepted' && receipt.status === 'reserved')
    ) {
      return { status: 'unchanged', receipts: current };
    }
    merged = current.map((candidate, index) => (index === existingIndex ? receipt : candidate));
  }
  const accepted = merged.filter(
    (candidate) => candidate.status === 'reserved' || candidate.status === 'accepted',
  );
  /** Reserved and accepted receipts are idempotency fences for commands that can
   * still take effect. Never evict one to admit another receipt: report capacity
   * so the caller refuses the command before mutating the live task. */
  if (accepted.length > MAX_SUBAGENT_CONTROL_RECEIPTS) {
    return { status: 'capacity', receipts: current };
  }
  const terminalAllowance = Math.max(0, MAX_SUBAGENT_CONTROL_RECEIPTS - accepted.length);
  let terminal =
    terminalAllowance === 0
      ? []
      : merged
          .filter((candidate) => candidate.status !== 'reserved' && candidate.status !== 'accepted')
          .sort(
            (left, right) =>
              left.createdAt.getTime() - right.createdAt.getTime() ||
              left.invocationId.localeCompare(right.invocationId),
          )
          .slice(-terminalAllowance);
  const advancesActiveFence =
    existingIndex >= 0 &&
    !terminalControlReceipt(current[existingIndex]) &&
    terminalControlReceipt(receipt);
  if (
    advancesActiveFence &&
    !terminal.some((candidate) => candidate.invocationId === receipt.invocationId)
  ) {
    /** A terminal transition for an active fence must outrank unrelated terminal
     * history even though it retains the command's older occurrence timestamp. */
    const otherAllowance = Math.max(0, terminalAllowance - 1);
    terminal = [
      ...(otherAllowance === 0
        ? []
        : terminal
            .filter((candidate) => candidate.invocationId !== receipt.invocationId)
            .slice(-otherAllowance)),
      receipt,
    ].sort(
      (left, right) =>
        left.createdAt.getTime() - right.createdAt.getTime() ||
        left.invocationId.localeCompare(right.invocationId),
    );
  }
  const receipts = [...accepted, ...terminal];
  if (!receipts.some((candidate) => candidate.invocationId === receipt.invocationId)) {
    return { status: 'capacity', receipts: current };
  }
  return { status: 'updated', receipts };
}

type MessageProvenance = Pick<
  IMessage,
  'isUserSubmitted' | 'userSubmittedPaths' | 'userSubmittedMessageFieldPaths'
>;

function mergeMessageProvenance(
  current: MessageProvenance | null,
  userSubmittedPaths: readonly string[],
  userSubmittedMessageFieldPaths: readonly UserSubmittedMessageFieldPath[],
  stampModelOutputOnInsert = false,
  explicitIsUserSubmitted?: boolean,
  preserveStoredIsUserSubmitted = true,
): MessageProvenance {
  const provenance = capNormalizedProvenance(
    normalizeUserSubmittedPaths([...(current?.userSubmittedPaths ?? []), ...userSubmittedPaths]),
    normalizeUserSubmittedMessageFieldPaths([
      ...(current?.userSubmittedMessageFieldPaths ?? []),
      ...userSubmittedMessageFieldPaths,
    ]),
  );

  let isUserSubmitted = preserveStoredIsUserSubmitted ? current?.isUserSubmitted : undefined;
  if (typeof explicitIsUserSubmitted === 'boolean') {
    isUserSubmitted = explicitIsUserSubmitted;
  } else if (stampModelOutputOnInsert && isUserSubmitted == null) {
    isUserSubmitted = false;
  }
  if (provenance.promoteWholeMessage) {
    isUserSubmitted = true;
  }

  return {
    userSubmittedPaths: provenance.userSubmittedPaths,
    userSubmittedMessageFieldPaths: provenance.userSubmittedMessageFieldPaths,
    ...(typeof isUserSubmitted === 'boolean' && { isUserSubmitted }),
  };
}

function getProvenanceSnapshotFilter(current: MessageProvenance): Record<string, unknown> {
  return {
    userSubmittedPaths: !Object.prototype.hasOwnProperty.call(current, 'userSubmittedPaths')
      ? { $exists: false }
      : current.userSubmittedPaths,
    userSubmittedMessageFieldPaths: !Object.prototype.hasOwnProperty.call(
      current,
      'userSubmittedMessageFieldPaths',
    )
      ? { $exists: false }
      : current.userSubmittedMessageFieldPaths,
    isUserSubmitted: !Object.prototype.hasOwnProperty.call(current, 'isUserSubmitted')
      ? { $exists: false }
      : current.isUserSubmitted,
  };
}

function getMissingProvenanceFilter(): Record<string, unknown> {
  return {
    userSubmittedPaths: { $exists: false },
    userSubmittedMessageFieldPaths: { $exists: false },
    isUserSubmitted: { $exists: false },
  };
}

function stripChatReceipt(update: Record<string, unknown>) {
  for (const key of Object.keys(update)) {
    if (key === 'chatCompletionReceipt' || key.startsWith('chatCompletionReceipt.'))
      delete update[key];
  }
}

function isDuplicateKeyError(err: unknown): boolean {
  return (err as { code?: number }).code === 11000;
}

function inspectContent(content: IMessage['content']) {
  const paths: string[] = [];
  let failed = false;
  if (!Array.isArray(content)) {
    return { paths, failed };
  }
  for (let index = 0; index < content.length; index++) {
    const part = content[index] as {
      type?: string;
      tool_call?: {
        name?: string;
        output?: unknown;
        runStepStatus?: string;
        inputValidationError?: boolean;
      };
    } | null;
    if (part?.type === 'steer') {
      paths.push(`/content/${index}`);
    } else if (isFailurePart(part)) {
      failed = true;
    } else if (part?.type === ContentTypes.TOOL_CALL && index === content.length - 1) {
      // A tool failure followed by a recovery is not a failed turn.
      const call = part.tool_call;
      failed ||=
        call?.runStepStatus === 'failed' ||
        call?.inputValidationError === true ||
        /** What a remote agent reports of its own steps is its text, and no verdict on the turn. */
        (call?.name !== A2A_STEP_TOOL &&
          typeof call?.output === 'string' &&
          isFailedToolOutput(call.output));
    }
  }
  return { paths, failed };
}

/** The stored attachments plus each added one they do not hold. */
function addAttachments(stored: unknown[] | null | undefined, added: unknown[]): unknown[] {
  const held = new Set((stored ?? []).map(storedAttachmentKey));
  return [
    ...(stored ?? []),
    ...added.filter((attachment) => !held.has(storedAttachmentKey(attachment))),
  ];
}

/** Mongoose omits undefined $set values. Strip identity/version inputs before any sizing callback. */
function sanitizeMessageUpdate(update: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(update).filter(
      ([key, value]) =>
        value !== undefined &&
        ![
          '_id',
          'tenantId',
          '__v',
          'attachmentReplay',
          'checkpointReservation',
          'generationWriteEpoch',
          'playgroundEdge',
          'playgroundSequence',
          'playgroundTurn',
          'playgroundOrigin',
          ...MEILI_INTERNAL_FIELDS,
        ].includes(key),
    ),
  );
}

/** Conservatively admit any server-bound resource to the slow path, including legacy MIME forms. */
const NO_BOUND_APPS = { 'attachments.ui_resources.serverBinding': { $exists: false } };

/**
 * A terminal save that must drop a stored `contextMeta` unsets it in the same
 * update that persists the response, so no failure between two writes can
 * leave a completed row carrying a disconnect snapshot's state.
 */
function buildMessageSaveUpdate(
  update: Record<string, unknown>,
  options: {
    stampModelOutputOnInsert: boolean;
    unsetContextMeta: boolean;
    unsetPrivateText?: boolean;
    unsetExpiry?: boolean;
    retentionOnInsert?: { expiredAt: Date; isTemporary: false };
    createdAtOnInsert?: Date;
  },
): UpdateQuery<IMessage> {
  return {
    $set: update,
    $inc: { __v: 1 },
    ...((options.stampModelOutputOnInsert ||
      options.retentionOnInsert != null ||
      options.createdAtOnInsert != null) && {
      $setOnInsert: {
        ...(options.stampModelOutputOnInsert && { isUserSubmitted: false }),
        ...options.retentionOnInsert,
        ...(options.createdAtOnInsert != null && { createdAt: options.createdAtOnInsert }),
      },
    }),
    ...((options.unsetContextMeta || options.unsetPrivateText || options.unsetExpiry) && {
      $unset: {
        ...(options.unsetExpiry && { expiredAt: 1 }),
        ...(options.unsetContextMeta && { contextMeta: 1 }),
        ...(options.unsetPrivateText && {
          privateText: 1,
          privacyRevision: 1,
          ...(update.privateTextTokens === undefined && { privateTextTokens: 1 }),
        }),
      },
    }),
  };
}

/**
 * A legacy temporary message stores only its deadline; hydration then fills
 * `isTemporary` with the schema default `false`, which must not read as permanent.
 */
function isTemporaryMessage(message: IMessage): boolean {
  if (message.isTemporary === true) {
    return true;
  }
  const implicit = message.isTemporary == null || message.$isDefault?.('isTemporary') === true;
  return implicit && message.expiredAt != null;
}

/** An insert-time `createdAt` replaces Mongoose's stamp; `updatedAt` stays automatic. */
function getSaveTimestamps(
  timestamps: boolean | undefined,
  createdAtOnInsert: Date | undefined,
): boolean | { createdAt: false } | undefined {
  return createdAtOnInsert != null && timestamps !== false ? { createdAt: false } : timestamps;
}

async function findOneAndMergeMessageProvenance(
  Message: Model<IMessage>,
  identity: QueryFilter<IMessage>,
  update: Record<string, unknown>,
  userSubmittedPaths: readonly string[],
  userSubmittedMessageFieldPaths: readonly UserSubmittedMessageFieldPath[],
  options: {
    session?: ClientSession;
    upsert: boolean;
    stampModelOutputOnInsert?: boolean;
    unsetContextMeta?: boolean;
    unsetPrivateText?: boolean;
    unsetExpiry?: boolean;
    durable?: ReturnType<typeof durableWrite>;
    retentionOnInsert?: { expiredAt: Date; isTemporary: false };
    createdAtOnInsert?: Date;
    prepareAppUpdate?: (
      current: Record<string, unknown> | null,
      update: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;
    timestamps?: boolean;
    materializing?: boolean;
    privateMessagePaths?: string;
    incomingProviderItems?: Record<string, unknown>;
    unsetProviderItems?: boolean;
    appended?: unknown[];
    onWrite?: (inserted: boolean, id: unknown) => void;
    claimWrite?: () => Promise<void>;
  },
) {
  const safeUpdate = sanitizeMessageUpdate(update);
  const preservesStoredIsUserSubmitted = !Object.prototype.hasOwnProperty.call(
    safeUpdate,
    'isUserSubmitted',
  );
  const hasIncomingProviderItems = options.incomingProviderItems != null;

  /** A small optimistic loop keeps the merge atomic while using only classic update operators. */
  for (let attempt = 0; attempt < MAX_PROVENANCE_CAS_ATTEMPTS; attempt += 1) {
    const current = await Message.findOne(identity)
      .session(options.session ?? null)
      .select(
        options.prepareAppUpdate
          ? (options.privateMessagePaths ?? '')
          : {
              isUserSubmitted: 1,
              userSubmittedPaths: 1,
              userSubmittedMessageFieldPaths: 1,
              ...(hasIncomingProviderItems && { providerItems: 1, __v: 1 }),
              _id: 0,
            },
      )
      .lean<
        | (MessageProvenance & {
            _id?: Types.ObjectId;
            attachments?: unknown[];
            content?: unknown[];
            providerItems?: Record<string, unknown>;
            __v?: number;
          })
        | null
      >();
    if (current == null && !options.upsert) {
      return null;
    }

    const provenance = mergeMessageProvenance(
      current,
      userSubmittedPaths,
      userSubmittedMessageFieldPaths,
      options.stampModelOutputOnInsert,
      typeof safeUpdate.isUserSubmitted === 'boolean' ? safeUpdate.isUserSubmitted : undefined,
      preservesStoredIsUserSubmitted,
    );
    const mergedProviderItems = hasIncomingProviderItems
      ? mergeProviderItemsWithinBudget(current?.providerItems, options.incomingProviderItems!)
      : undefined;
    const unsetProviderItems =
      options.unsetProviderItems === true ||
      (hasIncomingProviderItems && mergedProviderItems == null);
    const filter = {
      ...identity,
      ...(current == null ? getMissingProvenanceFilter() : getProvenanceSnapshotFilter(current)),
      ...(hasIncomingProviderItems && current != null && { __v: current.__v ?? null }),
      ...(options.prepareAppUpdate &&
        (current != null
          ? {
              _id: current._id,
              __v: current.__v ?? null,
            }
          : { _id: new Message.base.Types.ObjectId() })),
    };
    const nextUpdate = {
      ...safeUpdate,
      ...provenance,
      ...(mergedProviderItems != null && { providerItems: mergedProviderItems }),
      ...(options.appended && {
        attachments: addAttachments(current?.attachments, options.appended),
      }),
    };
    const admittedUpdate = options.prepareAppUpdate
      ? await options.prepareAppUpdate(current, nextUpdate)
      : nextUpdate;

    try {
      if (options.claimWrite) await options.claimWrite();
      const message = await Message.findOneAndUpdate(
        filter,
        {
          $set: admittedUpdate,
          $inc: { __v: 1 },
          ...(current == null &&
            (options.retentionOnInsert != null || options.createdAtOnInsert != null) && {
              $setOnInsert: {
                ...options.retentionOnInsert,
                ...(options.createdAtOnInsert != null && { createdAt: options.createdAtOnInsert }),
              },
            }),
          ...((options.unsetContextMeta ||
            options.unsetPrivateText ||
            options.unsetExpiry ||
            unsetProviderItems) && {
            $unset: {
              ...(options.unsetExpiry && { expiredAt: 1 }),
              ...(options.unsetContextMeta && { contextMeta: 1 }),
              ...(unsetProviderItems && { providerItems: 1 }),
              ...(options.unsetPrivateText && {
                privateText: 1,
                privacyRevision: 1,
                ...(update.privateTextTokens === undefined && { privateTextTokens: 1 }),
              }),
            },
          }),
        },
        {
          upsert: options.upsert && current == null,
          returnDocument: 'after',
          timestamps: options.materializing
            ? { createdAt: false }
            : getSaveTimestamps(options.timestamps, options.createdAtOnInsert),
          overwriteImmutable: options.materializing,
          session: options.session,
          ...(options.durable && { writeConcern: options.durable }),
        },
      );
      if (message != null) {
        options.onWrite?.(current == null, message._id);
        return message;
      }
    } catch (err) {
      if (options.session || !isDuplicateKeyError(err) || !options.upsert) {
        throw err;
      }
    }
  }

  throw new Error('Message provenance write contention exceeded its retry bound.');
}

/**
 * Maximum private transcript JSON that may cross the MongoDB projection seam
 * for the bounded public subagent-activity view. This gives the sanitizer
 * enough source headroom while preventing multi-megabyte transcripts from
 * being materialized merely to produce a 64 KiB public activity response.
 */
export const SUBAGENT_TRANSCRIPT_SOURCE_BYTE_LIMIT: number = 256 * 1024;
const SUBAGENT_ACTIVITY_PROJECTION_SOURCE_BYTE_LIMIT = 64 * 1024;

/**
 * Maximum activity sources materialized for one child-view poll. New writers
 * supply at most four 64 KiB public projections; legacy rows fall back to at
 * most four 256 KiB private transcripts during a rolling deployment.
 */
export const SUBAGENT_TRANSCRIPT_PAGE_LIMIT: number = 4;
const SUBAGENT_ACTIVITY_SOURCE_CANDIDATE_LIMIT = SUBAGENT_TRANSCRIPT_PAGE_LIMIT * 2;

/**
 * Ordinary persisted message content is the authoritative refresh source when
 * an execution did not write a private subagent transcript. Project only the
 * visible activity vocabulary and bound it before MongoDB returns the row.
 */
/**
 * Per-item bounds mirror `SUBAGENT_ACTIVITY_LIMITS` in `packages/api`
 * (`src/agents/activity.ts`) at worst-case 4-byte UTF-8, so activity projected
 * from ordinary message content is clipped no harder than activity projected
 * from a private transcript. The whole view stays bounded downstream by the
 * 64KB serialized-activity budget and the 256KB response trim.
 */
export const SUBAGENT_MESSAGE_ACTIVITY_ITEM_LIMIT: number = 100;
const SUBAGENT_MESSAGE_ACTIVITY_TEXT_CODE_POINT_LIMIT = 8192;
const SUBAGENT_MESSAGE_ACTIVITY_TOOL_INPUT_CODE_POINT_LIMIT = 2048;
const SUBAGENT_MESSAGE_ACTIVITY_TOOL_OUTPUT_CODE_POINT_LIMIT = 4096;
const SUBAGENT_MESSAGE_ACTIVITY_ID_CODE_POINT_LIMIT = 128;
const SUBAGENT_MESSAGE_ACTIVITY_LABEL_CODE_POINT_LIMIT = 512;
const SUBAGENT_MESSAGE_ACTIVITY_LABEL_IDS_LIMIT = 8;
const SUBAGENT_MESSAGE_ACTIVITY_TOTAL_BYTE_LIMIT = 64 * 1024;
const SUBAGENT_VIEW_CONTROL_RECEIPT_LIMIT = 32;
const SUBAGENT_VIEW_CONTROL_STRING_CODE_POINT_LIMIT = 128;

/**
 * Exclusion projection for message reads that feed the chat client (the
 * conversation GET and shared-link reads). Every excluded field is either
 * server-internal (ids, replay signatures, legacy summarization state) or a
 * web_search SERP vertical no citation marker or UI can address: markers
 * resolve `search|image|news|video|ref|file` through organic/images/
 * topStories/videos/references (all kept — `news` markers read topStories,
 * never the `news` collection). The JSON export mirrors this cache, so
 * fields removed here also leave user exports.
 */
/**
 * A response the server generated and sampled into a trace. Its trace fields are
 * an ownership claim, so rows a client authored (the message-create route and
 * imports stamp `isUserSubmitted: true`) never count, even if one was persisted
 * with forged fields before those writes stripped them.
 */
/** A response's position in trace order: its creation time, then its `_id`. */
function traceOrderKey(createdAt: Date, id: Types.ObjectId): string {
  return `${createdAt.getTime().toString(36)}.${id.toString()}`;
}

function parseTraceOrderKey(key: string): { createdAt: Date; id: string } | undefined {
  const [time, hex] = key.split('.');
  const createdAt = new Date(Number.parseInt(time ?? '', 36));
  if (Number.isNaN(createdAt.getTime()) || hex == null || !/^[0-9a-f]{24}$/.test(hex)) {
    return undefined;
  }
  return { createdAt, id: hex };
}

/** An explicit tenant scope, so a read without request tenant context still cannot span tenants. */
const traceTenantScope = (tenantId?: string) =>
  tenantId == null ? { tenantId: { $exists: false } } : { tenantId };

const SERVER_AUTHORED_SAMPLED_RESPONSE = {
  langfuseSampled: true,
  ...SERVER_AUTHORED_MESSAGE_FILTER,
} as const;

export { CLIENT_MESSAGE_SELECT } from './messageSelect';

const privateMarkers = ['playgroundEdge', 'playgroundTurn', 'playgroundSequence'] as const;

function markerProjection(select: string | undefined, witness?: RowWitness) {
  if (!witness) return select;
  const tokens = (select ?? '').split(/\s+/).filter(Boolean);
  const kept = tokens.filter(
    (token) =>
      !privateMarkers.some((key) => token === key || token === '+' + key || token === '-' + key),
  );
  /** In Mongoose, `_id` plus `+field` un-hide tokens is not an inclusive
   * projection and compiles to `{ _id: 1 }` plus `: 0` for every other
   * `select: false` path — a mixed shape Amazon DocumentDB rejects and MongoDB
   * executes as an exclusion returning full documents. Bare marker names keep
   * an `_id`-only read a pure inclusion while still selecting the hidden
   * markers for `observe`. */
  const idOnly =
    kept.includes('_id') && kept.every((token) => token === '_id' || token.startsWith('+'));
  const prefix = idOnly ? '' : '+';
  return [...kept, ...privateMarkers.map((key) => prefix + key)].join(' ');
}

function observe(row: Partial<IMessage>, witness: RowWitness) {
  witness.observed = true;
  witness.pending ||= !!(row.playgroundEdge || row.playgroundTurn);
  witness.sequence = Math.max(witness.sequence, row.playgroundSequence ?? 0);
  for (const key of privateMarkers) delete row[key];
}

interface MessageQueryOptions extends PublicationRead {
  limit?: number;
  sort?: Record<string, 1 | -1> | false;
}

export type SubagentTaskResultClaim =
  | { status: 'not_found' }
  | { status: 'claimed'; message: IMessage }
  | { status: 'acquired'; message: IMessage };

export interface BackgroundToolResultRecord {
  taskId: string;
  toolCallId: string;
  toolName: string;
  status: 'completed' | 'error' | 'cancelled';
  output: string;
  agentId?: string;
  /** When the task reached this terminal status. Absent on rows written before
   * the stamp existed, so a consumer must treat it as optional. */
  settledAt?: Date;
}

export type BackgroundToolResultClaim =
  | { status: 'not_found' | 'not_ready' }
  | { status: 'settling'; until: Date }
  | { status: 'outcome_unknown'; toolName: string }
  | {
      status: 'claimed';
      claim?: {
        kind: 'manual' | 'wakeup';
        claimId: string;
        generationId?: string;
        batchId?: string;
        receiptReconciled?: true;
      };
      messageId?: string;
    }
  | { status: 'acquired'; results: BackgroundToolResultRecord[]; messageId?: string };

export type BranchLinkRow = Pick<
  IMessage,
  'messageId' | 'parentMessageId' | 'isCreatedByUser' | 'reasoningOverride'
>;

export type SubagentThreadViewMessageRecord = Pick<
  IMessage,
  | 'messageId'
  | 'parentMessageId'
  | 'isCreatedByUser'
  | 'text'
  | 'createdAt'
  | 'error'
  | 'unfinished'
  | 'subagentTranscript'
  | 'subagentTriggerProjection'
> & {
  textProjectionTruncated?: boolean;
  contentRecoveryAvailable?: boolean;
  subagentTranscriptProjectionTruncated?: boolean;
  /** Storage-bounded visible content; validated into the public activity type by the API. */
  subagentActivity?: unknown[];
  subagentActivityProjectionJson?: string;
  subagentActivityProjectionTruncated?: boolean;
  /** Storage-bounded task state; private replay and execution fields never cross this seam. */
  subagentTask?: {
    status?: NonNullable<IMessage['subagentTask']>['status'];
    controlReceipts?: Array<
      Omit<StoredSubagentControlReceipt, 'fingerprint'> & { fingerprint?: never }
    >;
    controlReceiptsProjectionTruncated?: boolean;
  };
};

/** Amazon DocumentDB does not support `$$REMOVE`, so the bounded thread-view
 * projections emit `null` where they mean "omit this key". This is the shape as
 * it leaves the aggregation, before those sentinels are pruned back to absent. */
/** Widens the given keys to admit the projection's `null` sentinel. */
type WithNullSentinels<T, K extends keyof T> = Omit<T, K> & {
  [P in K]?: NonNullable<T[P]> | null;
};

type ThreadViewRecord = SubagentThreadViewMessageRecord;
export type ProjectedSubagentThreadViewMessage = WithNullSentinels<
  Omit<ThreadViewRecord, 'subagentTask' | 'subagentTriggerProjection'>,
  'subagentTranscriptProjectionTruncated'
> & {
  subagentTriggerProjection?: WithNullSentinels<
    NonNullable<ThreadViewRecord['subagentTriggerProjection']>,
    'expectedActionToolName'
  > | null;
  subagentTask?:
    | (Omit<NonNullable<ThreadViewRecord['subagentTask']>, 'controlReceipts'> & {
        controlReceipts?: Array<
          WithNullSentinels<
            NonNullable<NonNullable<ThreadViewRecord['subagentTask']>['controlReceipts']>[number],
            'controlId' | 'reason' | 'message'
          >
        >;
      })
    | null;
};

/** Restores the absent-vs-present contract by dropping the `null` sentinels the
 * projection emitted. Bounded by the projection's own row, receipt, and byte
 * limits, and folded into the pass that already materializes each record. */
function pruneProjectedThreadViewMessage(
  message: ProjectedSubagentThreadViewMessage,
): SubagentThreadViewMessageRecord {
  if (message.subagentTranscriptProjectionTruncated === null) {
    delete message.subagentTranscriptProjectionTruncated;
  }
  if (message.subagentTriggerProjection === null) {
    delete message.subagentTriggerProjection;
  } else if (message.subagentTriggerProjection?.expectedActionToolName === null) {
    delete message.subagentTriggerProjection.expectedActionToolName;
  }
  if (message.subagentTask === null) {
    delete message.subagentTask;
  } else {
    for (const receipt of message.subagentTask?.controlReceipts ?? []) {
      if (receipt.controlId === null) delete receipt.controlId;
      if (receipt.reason === null) delete receipt.reason;
      if (receipt.message === null) delete receipt.message;
    }
  }
  return message as SubagentThreadViewMessageRecord;
}

export type ParentSubagentTaskRecord = {
  conversationId: string;
  /** The shared bounded source window filled, so this child's history may be incomplete. */
  sourceTruncated?: boolean;
  tasks: Array<
    Pick<IMessage, 'messageId' | 'createdAt'> & {
      /**
       * When the task was dispatched: the time of its brief's row. `createdAt` is the time of
       * the task's newest row, which is its reply once it has one, so the two together say how
       * long the task ran. Absent when the brief was not among the rows read.
       */
      startedAt?: Date;
      status: NonNullable<IMessage['subagentTask']>['status'];
      /** True when status was inferred from an ordinary event-turn row. */
      statusDerived?: boolean;
      /** Private ordering token used only while merging bounded storage reads. */
      occurrenceId?: Types.ObjectId;
    }
  >;
};

/** A response message whose run was sampled into a trace. */
export interface SampledTraceMessage {
  messageId: string;
  createdAt?: Date;
  /** Opaque ids of the tracing destinations eligible to hold the trace, when recorded. */
  langfuseDestinationIds?: string[];
  /** The run whose trace this response reports, when it is not the message's own id. */
  langfuseRunId?: string;
  /** Opaque position in the conversation's response order, which a later read can resume from. */
  orderKey?: string;
}

export interface ConversationTraceRefs {
  /** Creation time of the user's earliest message in the conversation. */
  firstMessageAt?: Date;
  /** Sampled response messages, oldest first. */
  sampledMessages: SampledTraceMessage[];
}

/**
 * Reads a stored terminal stamp defensively: rows written before the stamp existed
 * omit it, and a document can reach here from a raw read where the date is still a
 * string, so an unusable value is reported as absent rather than as `Invalid Date`.
 */
function toSettledAt(value: unknown): Date | undefined {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value;
  }
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed;
  }
  return undefined;
}

export interface PrivateTextWrite {
  readonly envelope: string;
  readonly revision: string;
}

export interface PrivateTextRead {
  readonly _id?: unknown;
  readonly messageId: string;
  readonly text: string;
  readonly privacyRevision: string;
  readonly privateText: string;
}

interface MessageSaveMetadata {
  responseFileReplay?: string;
  /** Stored files that a message of an API request names. Those that its sender owns are saved as
   *  the `files` of the message. */
  namedFiles?: readonly FilePlace[];
  chatCompletionReceipt?: Record<string, unknown>;
  chatPublicationRow?: string;
  /** A filled `chatPublicationRow` gets no `expiredAt` field unless retention sets one. */
  omitEmptyExpiry?: boolean;
  artifactEdit?: { index: number; revision: number; version: number | null };
  context?: string;
  privateText?: PrivateTextWrite;
  insertOnly?: boolean;
  /** Inserts only if absent, refreshes an exact owned revision, or promotes an
   * unfinished compaction. A lost write returns null. */
  snapshot?: 'insert' | 'promote' | { id: string; version: number };
  snapshotOwner?: { streamId: string; createdAt: number };
  requireParent?: boolean;
  /** Creation time to store when this save inserts the row; an existing row keeps its own. */
  createdAtOnInsert?: Date;
  /** Context changes announced with this user message; the only way to write them. */
  contextUpdates?: IContextEntry[];
  /** `params.attachments` are added to the stored ones instead of replacing them, for a caller
   *  that could not read what is stored. */
  appendAttachments?: boolean;
}

export interface MessageMethods {
  settleCompactionSnapshot(
    job: {
      streamId: string;
      createdAt: number;
      userId: string;
      tenantId?: string;
      conversationId: string;
      messageId?: string;
    },
    finalize: (content: unknown[]) => unknown[],
  ): Promise<boolean>;
  getPersistedPrivateTextId(
    input: Parameters<MessageMethods['hasPersistedPrivateText']>[0],
  ): Promise<string | null>;
  hasPersistedPrivateText(input: {
    userId: string;
    tenantId?: string;
    conversationId: string;
    messageId: string;
    privacyRevision: string;
    text: string;
  }): Promise<boolean>;
  getPrivateMessageTexts(input: {
    userId: string;
    tenantId?: string;
    conversationId: string;
    messageIds: readonly string[];
  }): Promise<PrivateTextRead[]>;
  setMessageFileExcluded(input: {
    userId: string;
    conversationId: string;
    messageId: string;
    fileId: string;
    excluded: boolean;
    replayAfterMessageId?: string;
  }): Promise<{
    messageId: string;
    fileId: string;
    excluded: boolean;
    replayAfterMessageId?: string;
    attachmentReplay: NonNullable<IMessage['attachmentReplay']>;
  } | null>;
  saveMessage(
    ctx: {
      userId: string;
      messageHistoryRevision?: string;
      isTemporary?: boolean;
      expiredAt?: Date;
      interfaceConfig?: AppConfig['interfaceConfig'];
    },
    params: Omit<Partial<IMessage>, 'contextMeta'> & {
      newMessageId?: string;
      contextMeta?: IMessage['contextMeta'] | null;
    },
    metadata?: MessageSaveMetadata,
  ): Promise<(IMessage & { __v?: number }) | null | undefined>;
  /**
   * Reads the references a trace viewer needs for one of the user's
   * conversations: when it began and which responses were sampled into traces.
   */
  getConversationTraceRefs(input: {
    user: string;
    conversationId: string;
    tenantId?: string;
    /** Only this response, when it is a sampled one. */
    messageId?: string;
    /** The newest response to include, by the `orderKey` a previous read returned for it. */
    through?: { messageId: string; orderKey: string };
    /** The most responses to return, newest first from `through`; all of them when absent. */
    limit?: number;
  }): Promise<ConversationTraceRefs>;
  /**
   * Whether any of the user's responses in the conversation was sampled into a
   * trace that one of `destinationIds` can hold. A response with no recorded
   * destinations predates the record and counts for every destination.
   */
  hasSampledTraceMessage(input: {
    user: string;
    conversationId: string;
    tenantId?: string;
    destinationIds: string[];
  }): Promise<boolean>;
  recordSubagentTaskControlReceipt(input: {
    userId: string;
    conversationId: string;
    taskId: string;
    tenantId?: string;
    receipt: NonNullable<NonNullable<IMessage['subagentTask']>['controlReceipts']>[number];
  }): Promise<boolean | 'unchanged' | 'conflict'>;
  getSubagentTaskControlReceipt(input: {
    userId: string;
    conversationId: string;
    taskId: string;
    invocationId: string;
    tenantId?: string;
    activeOnly?: boolean;
  }): Promise<NonNullable<NonNullable<IMessage['subagentTask']>['controlReceipts']>[number] | null>;
  getSubagentTaskControlReplay(input: {
    userId: string;
    parentConversationId: string;
    taskId: string;
    invocationId: string;
    tenantId?: string;
  }): Promise<{
    receipt: NonNullable<NonNullable<IMessage['subagentTask']>['controlReceipts']>[number];
    task: {
      taskId: string;
      threadId: string;
      subagentType: string;
      status: NonNullable<IMessage['subagentTask']>['status'];
      resultAvailable: boolean;
      resultClaimed: boolean;
      pendingControls: number;
      createdAt: Date;
      updatedAt: Date;
    };
  } | null>;
  bulkSaveMessages(
    messages: Array<Partial<IMessage>>,
    overrideTimestamp?: boolean,
    provenance?: { privateTextTokens: ReadonlyMap<string, readonly string[]> },
  ): Promise<unknown>;
  /**
   * Stores the anchor of the context segment a summary opens, on the user's message carrying it.
   * A stored anchor is never replaced: concurrent turns cannot move one in use.
   * @returns whether the message now holds an anchor
   */
  setMessageContextAnchor(input: {
    user: string;
    messageId: string;
    anchor: IContextEntry[];
  }): Promise<boolean>;
  /**
   * Appends one error part to a paused reply whose run ended with no one left to record why.
   * A no-op for a reply finished or rewritten after `endedAt`, or already ending with the reason.
   * @returns whether this call added it
   */
  appendPausedMessageError(input: {
    user: string;
    conversationId: string;
    messageId: string;
    error: string;
    endedAt: Date;
  }): Promise<boolean>;
  /**
   * Adds a rating that came after its message was stored. A call keeps the first one it got.
   * @returns whether the user's message holds such a call without a rating
   */
  addToolRating(input: {
    userId: string;
    conversationId: string;
    messageId: string;
    toolCallId: string;
    stepId?: string;
    rating: ToolRating;
  }): Promise<boolean>;
  /**
   * Keeps with a rated tool call that its reader finds the result fine.
   * @returns whether the user's message holds such a call
   */
  acceptToolRating(input: {
    userId: string;
    conversationId: string;
    messageId: string;
    toolCallId: string;
    stepId?: string;
  }): Promise<boolean>;
  updateToolCallResult(params: {
    userId: string;
    messageId: string;
    conversationId: string;
    toolCallId: string;
    stepId?: string;
    agentId?: string;
    output?: string;
    attachments?: unknown[];
    markBackgrounded?: boolean;
    backgroundTask?: {
      taskId: string;
      toolName: string;
      status: 'completed' | 'error';
      cancelled?: true;
      settledAt: Date;
      completionWakeup?: true;
      completionReceipt?: true;
      resultClaim?: {
        kind: 'manual' | 'wakeup';
        claimId: string;
        claimedAt: Date;
        generationId?: string;
        receiptReconciled?: true;
      };
    };
  }): Promise<{ matched: boolean; unfinished: boolean }>;
  claimBackgroundToolResults(params: {
    userId: string;
    conversationId: string;
    /** Optional on recovery polls after the process-local task registry was lost. */
    messageId?: string;
    taskId: string;
    agentId?: string;
    kind: 'manual' | 'wakeup';
    claimId: string;
    /** Physical receipt-batch identity, independent of its logical request. */
    batchId?: string;
    /** Response generation that owns this manual result delivery. */
    generationId?: string;
    /** Manual owner-process takeover after automatic delivery was retired. */
    allowUnfinished?: boolean;
    limit?: number;
    /** Includes JSON escaping, delimiters, and empty result fields. */
    maxMetadataChars?: number;
    settle?: { now: number; until: number; parentCompletedAt?: number };
  }): Promise<BackgroundToolResultClaim>;
  confirmBackgroundToolResultClaim(params: {
    userId: string;
    conversationId: string;
    messageId: string;
    taskId: string;
    claimId: string;
  }): Promise<boolean>;
  releaseBackgroundToolResultClaims(params: {
    userId: string;
    conversationId: string;
    messageId: string;
    /** Omit to release every sibling owned by this exact batch claim. */
    taskIds?: string[];
    /** Receipt-backed results can precede the message projection. */
    allowMissingMessage?: true;
    /** Manual rollback must not erase a committed receipt handoff. */
    onlyIfUnreconciled?: true;
    batchId?: string;
    kind: 'manual' | 'wakeup';
    claimId: string;
  }): Promise<boolean>;
  /** Adds text of plugins to a stored message of a person. False where there is no such message. */
  addPluginNotes(params: {
    user: string;
    conversationId: string;
    messageId: string;
    notes: readonly PluginNote[];
  }): Promise<boolean>;
  /** What plugins said as the chat started. */
  findStartNotes(user: string, conversationId: string): Promise<PluginNote[]>;
  updateMessage(
    userId: string,
    message: Partial<IMessage> & { newMessageId?: string },
    metadata?: { context?: string; editPublishedTurn?: boolean },
  ): Promise<Partial<IMessage>>;
  claimSubagentTaskResult(params: {
    userId: string;
    conversationId: string;
    taskId: string;
    kind: 'manual' | 'wakeup';
    claimId: string;
  }): Promise<SubagentTaskResultClaim>;
  releaseSubagentTaskResultClaim(params: {
    userId: string;
    conversationId: string;
    taskId: string;
    kind: 'manual' | 'wakeup';
    claimId: string;
  }): Promise<boolean>;
  getMessages(
    filter: QueryFilter<IMessage>,
    select?: string,
    options?: MessageQueryOptions,
  ): Promise<IMessage[]>;
  getMessagesForSubagentThreadView(input: {
    user: string;
    conversationId: string;
    tenantId?: string;
    selectedTaskId?: string;
    beforeMessageId?: string;
    limit: number;
    textCodePointLimit: number;
  }): Promise<SubagentThreadViewMessageRecord[]>;
  listSubagentTasksForThreads(input: {
    user: string;
    conversationIds: string[];
    tenantId?: string;
    limitPerThread: number;
  }): Promise<ParentSubagentTaskRecord[]>;
  getMessage(params: { user: string; messageId: string }): Promise<IMessage | null>;
  /**
   * The latest message the agent wrote in an owner's conversation, within a span when one is
   * given: what a triggered run answered. Its text and content only; `null` when there is none.
   */
  getRunAnswer(params: {
    user: string;
    conversationId: string;
    from?: Date;
    to?: Date;
  }): Promise<Pick<IMessage, 'text' | 'content'> | null>;
  /**
   * An answer that an API key received: the one with this message id, or the key's latest in the
   * conversation with this id. `null` when the key received none there.
   */
  findKeyAnswer(params: {
    user: string;
    keyId: string;
    id: string;
  }): Promise<Pick<IMessage, 'messageId' | 'conversationId'> | null>;
  getBranchLinks(
    params: { user: string; conversationId: string },
    options?: PublicationRead,
  ): Promise<BranchLinkRow[]>;
  getMessagesByCursor(
    filter: QueryFilter<IMessage>,
    options?: {
      ownership?: Promise<PublicationView | null>;
      sortField?: string;
      sortOrder?: 1 | -1;
      limit?: number;
      cursor?: string | null;
      select?: string;
      maxBytes?: number;
    },
  ): Promise<{ messages: IMessage[]; nextCursor: string | null }>;
  searchMessages(
    query: string,
    searchOptions: SearchParams,
    hydrate?: boolean,
  ): Promise<Awaited<ReturnType<SchemaWithMeiliMethods['meiliSearch']>>>;
  deleteMessages(filter: QueryFilter<IMessage>): Promise<DeleteResult>;
  deleteMessage(
    input: {
      user: string;
      conversationId: string;
      messageId: string;
    },
    fence?: () => Promise<void>,
  ): Promise<
    | 'agent_history_locked'
    | 'assistants_history_locked'
    | 'compaction_history_locked'
    | 'conversation_busy'
    | undefined
  >;
}

const DATE_SORT_FIELDS = new Set(['createdAt', 'updatedAt']);
/** Cursor marker for a null or missing sort value, which MongoDB orders before every string, '' included. */
const NULL_SORT_VALUE = '\u0000';
const OBJECT_ID_PATTERN = /^[0-9a-f]{24}$/i;

/** Encodes the last row of a page as `<sortValue>|<_id>`; dates use ISO strings so milliseconds survive. */
function formatMessageCursor(value: unknown, id: unknown): string {
  if (value == null) {
    return id == null ? NULL_SORT_VALUE : `${NULL_SORT_VALUE}|${String(id)}`;
  }
  const sortValue = value instanceof Date ? value.toISOString() : String(value);
  return id == null ? sortValue : `${sortValue}|${String(id)}`;
}

/** Accepts both the compound cursor and the legacy bare sort value from older clients. */
function parseMessageCursor(cursor: string): { value: string; id?: string } {
  const split = cursor.lastIndexOf('|');
  if (split >= 0 && OBJECT_ID_PATTERN.test(cursor.slice(split + 1))) {
    return { value: cursor.slice(0, split), id: cursor.slice(split + 1) };
  }
  return { value: cursor };
}

/** The rows after a cursor, following MongoDB's order: null/missing, then '' (strings only), then values. */
function buildCursorFilter(
  sortField: string,
  op: '$gt' | '$lt',
  value: string | Date,
  position: { value: string; id?: Types.ObjectId },
): QueryFilter<IMessage> {
  if (position.id == null) {
    return { [sortField]: { [op]: value } };
  }
  const tieId = { _id: { [op]: position.id } };
  const ascending = op === '$gt';
  if (position.value === NULL_SORT_VALUE) {
    return {
      $or: [
        { [sortField]: null, ...tieId },
        ...(ascending ? [{ [sortField]: { $ne: null } }] : []),
      ],
    };
  }
  return {
    $or: [
      { [sortField]: { [op]: value } },
      { [sortField]: value, ...tieId },
      ...(ascending ? [] : [{ [sortField]: null }]),
    ],
  };
}

/** The agent-ownership rule shared by background-tool settling and claiming:
 * `agentId` on the part wins, then `tool_call.agentId`, and a part without
 * agent identity belongs to any caller (single-agent runs). `field: null`
 * matches both a missing field and a stored null. The settle and claim paths
 * MUST apply the identical rule, or a settled part becomes unclaimable. */
function agentOwnershipFilter(prefix: string, agentId: string): Record<string, unknown> {
  return {
    $or: [
      { [`${prefix}agentId`]: agentId },
      { [`${prefix}agentId`]: null, [`${prefix}tool_call.agentId`]: agentId },
      { [`${prefix}agentId`]: null, [`${prefix}tool_call.agentId`]: null },
    ],
  };
}

type UpdateToolCallResultInput = {
  userId: string;
  messageId: string;
  conversationId: string;
  toolCallId: string;
  stepId?: string;
  /** Scopes the part match when provider tool-call ids repeat across
   *  agents in one response message (e.g. `call_0` per response); a part
   *  without agent identity matches any caller (single-agent runs). */
  agentId?: string;
  output?: string;
  attachments?: unknown[];
  /**
   * Stamps `backgrounded: true` onto the patched tool call. Replacing the
   * dispatch-handle output with the settled task's stdout destroys the only
   * signal renderers had that this call ran detached (the handle JSON and
   * the live status-marker attachment are both transient), so the patch
   * that erases it must persist a durable one alongside.
   */
  markBackgrounded?: boolean;
  backgroundTask?: {
    taskId: string;
    toolName: string;
    status: 'completed' | 'error';
    cancelled?: true;
    settledAt: Date;
    completionWakeup?: true;
    completionReceipt?: true;
    resultClaim?: {
      kind: 'manual' | 'wakeup';
      claimId: string;
      claimedAt: Date;
      generationId?: string;
    };
  };
};

type SteplessToolCallFallback = {
  content: NonNullable<IMessage['content']>;
  hasResultClaim: boolean;
};

export interface MessageDependencies extends FixedScheduleWrites {
  readPlaygroundHistory?: PlaygroundHistory['read'];
  readPlaygroundMessage?: PlaygroundHistory['readMessage'];
  /**
   * The transactional finisher of earlier releases, kept so the mixed-version spec can play it;
   * no production caller.
   */
  saveSession?: ClientSession;
  /** Acknowledge message writes only once they survive a failover. */
  durable?: boolean;
  /** Read from deployment config, never from a message/request or a principal override. */
  getMCPAppMessageBudget?: () => Promise<number | undefined>;
}

export function createMessageMethods(
  mongoose: typeof import('mongoose'),
  deps: MessageDependencies = {},
): MessageMethods {
  /** The API constructs method adapters before it necessarily registers every model. */
  function privateMessagePaths(): string {
    const Message = mongoose.models.Message as Model<IMessage>;
    return Object.entries(Message.schema.paths)
      .filter(([, path]) => path.options.select === false)
      .map(([name]) => `+${name}`)
      .join(' ');
  }

  const { stampForcedRetention } = createConversationRetention(mongoose, deps.saveSession, deps);

  async function prepareAppUpdate(
    update: Record<string, unknown>,
    current: Record<string, unknown> | null,
    unsetContextMeta = false,
    retentionOnInsert?: { expiredAt: Date; isTemporary: false },
  ): Promise<Record<string, unknown>> {
    const Message = mongoose.models.Message as Model<IMessage>;
    const safeUpdate = sanitizeMessageUpdate(update);
    // Omission retains the attachments of THIS fenced row; null/[] explicitly clears them.
    const attachments = Object.prototype.hasOwnProperty.call(safeUpdate, 'attachments')
      ? safeUpdate.attachments
      : current?.attachments;
    if (!hasBoundAppSnapshots(attachments)) return safeUpdate;
    const maxBytes = await deps.getMCPAppMessageBudget?.();
    const admitted = fitBoundAppSnapshots(
      attachments as unknown[],
      (candidateAttachments) => {
        const fields = {
          ...current,
          ...(current == null ? retentionOnInsert : {}),
          ...safeUpdate,
          attachments: candidateAttachments,
          ...(unsetContextMeta ? { contextMeta: undefined } : {}),
          createdAt: current?.createdAt ?? safeUpdate.createdAt ?? new Date(),
          updatedAt: new Date(),
          __v: (Number(current?.__v) || 0) + 1,
        };
        const next = new Message(fields).toObject({ depopulate: true, minimize: false });
        // Keep unknown fields already stored by a newer producer, even if this schema drops them.
        const candidate = { ...current, ...next };
        if (unsetContextMeta) delete candidate.contextMeta;
        return mongoose.mongo.BSON.calculateObjectSize(candidate);
      },
      maxBytes,
    );
    if (admitted !== attachments) {
      logger.warn('[saveMessage] Optional MCP App documents exceeded the message BSON budget');
    }
    return admitted === attachments ? safeUpdate : { ...safeUpdate, attachments: admitted };
  }

  /** One admission owner for save, edit, record and import. No size heuristics or stale closures. */
  async function writeMessage(
    identity: QueryFilter<IMessage>,
    input: Record<string, unknown>,
    options: {
      upsert: boolean;
      stampModelOutputOnInsert?: boolean;
      unsetContextMeta?: boolean;
      retentionOnInsert?: { expiredAt: Date; isTemporary: false };
      createdAtOnInsert?: Date;
      unsetPrivateText?: boolean;
      unsetExpiry?: boolean;
      incomingProviderItems?: Record<string, unknown>;
      unsetProviderItems?: boolean;
      timestamps?: boolean;
      materializing?: boolean;
      appended?: unknown[];
      onWrite?: (inserted: boolean, id: unknown) => void;
      claimWrite?: () => Promise<void>;
    },
  ): Promise<IMessage | null> {
    const Message = mongoose.models.Message as Model<IMessage>;
    const update = sanitizeMessageUpdate(input);
    const paths = normalizeUserSubmittedPaths(update.userSubmittedPaths);
    const fields = normalizeUserSubmittedMessageFieldPaths(update.userSubmittedMessageFieldPaths);
    delete update.userSubmittedPaths;
    delete update.userSubmittedMessageFieldPaths;
    // A duplicate-key fallback cannot continue an aborted transaction. Inspect the
    // same snapshot first so existing App rows enter the canonical budgeted writer directly.
    const existingApps = deps.saveSession
      ? await Message.findOne(identity).session(deps.saveSession).select('attachments').lean()
      : null;
    if (
      options.appended == null &&
      !hasBoundAppSnapshots(update.attachments) &&
      !hasBoundAppSnapshots(existingApps?.attachments) &&
      options.incomingProviderItems == null &&
      options.unsetProviderItems !== true &&
      paths.length === 0 &&
      fields.length === 0
    ) {
      try {
        // Preserve the single-write common path. If an App row is excluded, its existing
        // unique (messageId, user, tenantId) index rejects the upsert; budget that row below.
        if (options.claimWrite) await options.claimWrite();
        const fast = await Message.findOneAndUpdate(
          { ...identity, ...NO_BOUND_APPS },
          buildMessageSaveUpdate(update, {
            stampModelOutputOnInsert: options.stampModelOutputOnInsert ?? false,
            unsetContextMeta: options.unsetContextMeta ?? false,
            retentionOnInsert: options.retentionOnInsert,
            createdAtOnInsert: options.createdAtOnInsert,
            unsetPrivateText: options.unsetPrivateText,
            unsetExpiry: options.unsetExpiry,
          }),
          {
            upsert: options.upsert,
            returnDocument: 'after',
            timestamps: options.materializing
              ? { createdAt: false }
              : getSaveTimestamps(options.timestamps, options.createdAtOnInsert),
            overwriteImmutable: options.materializing,
            includeResultMetadata: true,
            session: deps.saveSession,
            ...(deps.durable && { writeConcern: durableWrite(mongoose) }),
          },
        );
        if (fast.value) {
          options.onWrite?.(fast.lastErrorObject?.updatedExisting === false, fast.value._id);
          return fast.value;
        }
      } catch (error) {
        if (deps.saveSession || !isDuplicateKeyError(error)) throw error;
      }
    }
    return findOneAndMergeMessageProvenance(Message, identity, update, paths, fields, {
      ...options,
      session: deps.saveSession,
      durable: deps.durable ? durableWrite(mongoose) : undefined,
      privateMessagePaths: privateMessagePaths(),
      prepareAppUpdate: (current, sanitized) =>
        prepareAppUpdate(sanitized, current, options.unsetContextMeta, options.retentionOnInsert),
    });
  }

  /** A late writer may have already chosen a parent while the provider was generating. */
  async function reconcileSaved(message: IMessage | null | undefined, epoch?: number) {
    if (!message) return message;
    const { user, conversationId, messageId } = message;
    const journal = deletionJournal(mongoose, { user, conversationId });
    const Message = mongoose.models.Message as Model<IMessage>;
    const scope = {
      _id: message._id,
      user,
      conversationId,
      messageId,
      ...(epoch != null && { generationWriteEpoch: epoch }),
    };
    let current: IMessage | null = message;
    while (current) {
      const parentMessageId = current.parentMessageId;
      const edge = await journal.resolve(messageId, parentMessageId, deps.saveSession);
      if (edge.deleted) {
        await Message.deleteMany(scope, { session: deps.saveSession });
        return null;
      }
      if (edge.parent === parentMessageId) return current.toObject();
      const result = await Message.updateOne(
        { ...scope, parentMessageId },
        { $set: { parentMessageId: edge.parent } },
        { timestamps: false, session: deps.saveSession },
      );
      if (result.matchedCount) current.parentMessageId = edge.parent;
      else current = await Message.findOne(scope).session(deps.saveSession ?? null);
    }
    return null;
  }

  /**
   * Saves a message in the database.
   */
  async function saveMessage(
    {
      userId,
      isTemporary,
      expiredAt,
      interfaceConfig,
    }: {
      userId: string;
      isTemporary?: boolean;
      expiredAt?: Date;
      interfaceConfig?: AppConfig['interfaceConfig'];
    },
    params: Omit<Partial<IMessage>, 'contextMeta'> & {
      newMessageId?: string;
      /** `null` unsets a previously stored value; omission leaves it in place. */
      contextMeta?: IMessage['contextMeta'] | null;
    },
    metadata?: MessageSaveMetadata,
    reservation?: CheckpointReservation,
  ) {
    const claim = fixedScheduleClaim(deps);
    if (!userId) {
      throw new Error('User not authenticated');
    }

    const conversationId = params.conversationId as string | undefined;
    if (!conversationId || !UUID_REGEX.test(conversationId)) {
      logger.warn(
        `Invalid conversation ID: ${conversationId} (context: ${metadata?.context ?? 'n/a'})`,
      );
      return;
    }

    if (
      metadata?.requireParent &&
      (metadata.insertOnly ||
        !params.parentMessageId ||
        params.parentMessageId === (params.newMessageId ?? params.messageId))
    ) {
      return null;
    }

    const fence = getGenerationWrites();
    const messageId = params.newMessageId ?? params.messageId;
    let reserved: GenerationTarget | undefined;
    if (fence && fence.user === userId && fence.conversationId === conversationId) {
      if (!messageId) throw new Error('Missing fenced generation message identity');
      reserved =
        (await createGenerationFenceStorage(mongoose).reserveMessage(
          fence,
          fence.epoch,
          messageId,
        )) ?? undefined;
      if (reserved == null || (reservation && reservation.id.toHexString() !== reserved.id))
        return null;
    }
    if (metadata?.chatPublicationRow) {
      if (!metadata.insertOnly || reservation || reserved) return null;
      reservation = {
        id: new mongoose.Types.ObjectId(metadata.chatPublicationRow),
        token: '',
        fresh: true,
      };
    }
    const target = reserved?.id;
    try {
      const Message = mongoose.models.Message as Model<IMessage>;
      const update: Record<string, unknown> = {
        ...params,
        user: userId,
        messageId: params.newMessageId || params.messageId,
      };
      /** Written only from the provider items `saveMessage` splits off a response's content. */
      deleteProviderItemsFields(update);
      delete update.trashAware;
      delete update.artifactRevisions;
      delete update.checkpointReservation;
      delete update.playgroundEdge;
      delete update.playgroundSequence;
      delete update.playgroundTurn;
      delete update.playgroundOrigin;
      delete update.snapshotOwner;
      // Only the Responses storage owner may attach a sealed replay envelope.
      delete update.responseFileReplay;
      if (params.isUserSubmitted && metadata?.responseFileReplay) {
        update.responseFileReplay = metadata.responseFileReplay;
      }
      stripChatReceipt(update);
      if (
        metadata?.chatCompletionReceipt &&
        params.isCreatedByUser === false &&
        params.isUserSubmitted === false
      )
        update.chatCompletionReceipt = metadata.chatCompletionReceipt;
      delete update.privateText;
      delete update.privacyRevision;
      delete update.privateTextTokens;
      stripContextFields(update);
      if (metadata?.contextUpdates != null && params.isCreatedByUser === true) {
        update.contextUpdates = metadata.contextUpdates;
      }
      if (metadata?.privateText != null) {
        if (params.isCreatedByUser !== true || typeof params.text !== 'string') {
          throw new Error('Private text requires a user message.');
        }
        update.privateText = metadata.privateText.envelope;
        update.privacyRevision = metadata.privateText.revision;
      }
      delete update.isTemporary;
      delete update.expiredAt;
      let incomingProviderItems: Record<string, unknown> | undefined;
      let unsetProviderItems = false;
      const split = splitProviderItems(update.content);
      if (split != null) {
        update.content = split.content;
        if (params.isCreatedByUser !== true && params.isUserSubmitted !== true) {
          if (split.providerItems != null) {
            incomingProviderItems = split.providerItems;
          } else if (split.overflowed === true) {
            unsetProviderItems = true;
          }
        }
      }
      let retentionOnInsert: { expiredAt: Date; isTemporary: false } | undefined;

      const forcedTemporary = isForcedTemporaryRetention(interfaceConfig?.retentionMode);
      if (expiredAt instanceof Date && !Number.isNaN(expiredAt.getTime())) {
        if (forcedTemporary) {
          update.isTemporary = true;
        } else if (typeof isTemporary === 'boolean') {
          update.isTemporary = isTemporary;
        }
        update.expiredAt = expiredAt;
      } else if (forcedTemporary) {
        update.isTemporary = true;
        try {
          update.expiredAt = createTempChatExpirationDate(interfaceConfig);
        } catch (err) {
          logger.error('Error creating temporary chat expiration date:', err);
          logger.info(`---\`saveMessage\` context: ${metadata?.context}`);
          update.expiredAt = createFallbackRetentionDate();
        }
      } else if (interfaceConfig?.retentionMode === RetentionMode.ALL) {
        if (typeof isTemporary === 'boolean') {
          update.isTemporary = isTemporary;
        }
        if (
          typeof isTemporary === 'boolean' ||
          interfaceConfig.generalChatRetention === undefined
        ) {
          try {
            update.expiredAt = createChatExpirationDate(interfaceConfig, isTemporary);
          } catch (err) {
            logger.error('Error creating chat expiration date:', err);
            logger.info(`---\`saveMessage\` context: ${metadata?.context}`);
            update.expiredAt = createFallbackRetentionDate();
          }
        } else {
          try {
            retentionOnInsert = {
              expiredAt: createChatExpirationDate(interfaceConfig, false),
              isTemporary: false,
            };
          } catch (err) {
            logger.error('Error creating chat expiration date:', err);
            logger.info(`---\`saveMessage\` context: ${metadata?.context}`);
            retentionOnInsert = {
              expiredAt: createFallbackRetentionDate(),
              isTemporary: false,
            };
          }
        }
      } else if (isTemporary === true) {
        update.isTemporary = true;
        try {
          update.expiredAt = createTempChatExpirationDate(interfaceConfig);
        } catch (err) {
          logger.error('Error creating temporary chat expiration date:', err);
          logger.info(`---\`saveMessage\` context: ${metadata?.context}`);
          update.expiredAt = createFallbackRetentionDate();
        }
      } else if (isTemporary === false) {
        update.isTemporary = false;
        update.expiredAt = null;
      }

      if (metadata?.namedFiles?.length && params.isCreatedByUser === true) {
        const files = await readNamedFiles(mongoose, metadata.namedFiles, holdScope(userId));
        if (files.length) update.files = files;
      }

      /** Uploads this message references are made safe before it is saved, so a file sweep that
       *  already read one cannot delete it afterwards. A save that names no deadline writes a row
       *  that never ends, or leaves a stored one in place, and is held as one that never ends. */
      await holdFiles(mongoose, referencedFileIds(update as FileReferences), holdScope(userId), {
        expiredAt:
          update.expiredAt instanceof Date ? update.expiredAt : retentionOnInsert?.expiredAt,
      });

      const { text, content, expiredAt: ends } = update;
      const ids = mentionedMarkup({ text, content });
      await keepMarkup(mongoose, [{ user: userId, conversationId, expiredAt: ends, ids }]);

      /** A response that ends with nothing to carry must drop what an earlier
       * partial save (a disconnect snapshot) stored, or the next turn would seed
       * from stale state; omission never unsets, and the unset rides the same
       * update as the response. */
      const unsetContextMeta = update.contextMeta === null;
      if (unsetContextMeta) {
        delete update.contextMeta;
      }
      if (update.tokenCount != null && isNaN(update.tokenCount as number)) {
        logger.warn(
          `Resetting invalid \`tokenCount\` for message \`${params.messageId}\`: ${update.tokenCount}`,
        );
        logger.info(`---\`saveMessage\` context: ${metadata?.context}`);
        update.tokenCount = 0;
      }
      const { paths, failed } = inspectContent(params.content);
      // A replacement may recover from an earlier failure. Metadata patches leave the flag alone.
      if (
        params.isCreatedByUser === false &&
        params.error == null &&
        Array.isArray(params.content)
      ) {
        update.error = !params.unfinished && failed;
      }
      const userSubmittedPaths = normalizeUserSubmittedPaths([
        ...(Array.isArray(params.userSubmittedPaths) ? params.userSubmittedPaths : []),
        ...paths,
      ]);
      const userSubmittedMessageFieldPaths = normalizeUserSubmittedMessageFieldPaths(
        params.userSubmittedMessageFieldPaths,
      );
      delete update.userSubmittedPaths;
      delete update.userSubmittedMessageFieldPaths;
      delete update.__v;
      const stampModelOutputOnInsert =
        params.isCreatedByUser === false && params.isUserSubmitted === undefined;
      const createdAtOnInsert =
        metadata?.createdAtOnInsert instanceof Date &&
        !Number.isNaN(metadata.createdAtOnInsert.getTime())
          ? metadata.createdAtOnInsert
          : undefined;
      if (createdAtOnInsert != null) {
        /** With Mongoose's own stamp off, a caller-supplied value would rewrite stored rows. */
        delete update.createdAt;
      }
      const snapshot = metadata?.snapshot;
      const owner = metadata?.snapshotOwner;
      if (owner && params.unfinished && (snapshot === 'insert' || typeof snapshot === 'object')) {
        const version = snapshot === 'insert' ? 0 : snapshot.version + 1;
        update.snapshotOwner = { streamId: owner.streamId, createdAt: owner.createdAt, version };
      }
      let identity: QueryFilter<IMessage>;
      if (target && fence) {
        identity = {
          _id: target,
          generationWriteEpoch: fence.epoch,
          ...(reservation && {
            'checkpointReservation.token': reservation.token,
            'checkpointReservation.until': { $gt: new Date() },
          }),
        };
      } else if (metadata?.chatPublicationRow && reservation) {
        identity = {
          _id: reservation.id,
          messageId: metadata.chatPublicationRow,
          user: { $exists: false },
        };
      } else if (reservation) {
        identity = {
          _id: reservation.id,
          'checkpointReservation.token': reservation.token,
          'checkpointReservation.until': { $gt: new Date() },
        };
      } else {
        identity = { messageId: params.messageId, user: userId, ...(claim && { conversationId }) };
      }
      if (metadata?.artifactEdit) identity.playgroundTurn = null;
      else identity.playgroundOrigin = { $ne: true };
      const unsetExpiry =
        metadata?.omitEmptyExpiry === true &&
        !Object.prototype.hasOwnProperty.call(update, 'expiredAt') &&
        retentionOnInsert == null;
      if (reservation?.fresh) {
        if (!unsetExpiry) update.expiredAt ??= retentionOnInsert?.expiredAt ?? null;
        if (retentionOnInsert) update.isTemporary = false;
        if (stampModelOutputOnInsert) update.isUserSubmitted = false;
        if (typeof snapshot === 'object') return null;
      }
      const artifact = metadata?.artifactEdit;
      if (artifact) {
        const path = `artifactRevisions.${artifact.index}`;
        identity.__v = artifact.version;
        identity[path] = artifact.revision === 0 ? { $in: [null, 0] } : artifact.revision;
        update[path] = artifact.revision + 1;
      }
      const scope = { user: userId, conversationId };
      const retention =
        update.expiredAt instanceof Date ||
        retentionOnInsert != null ||
        interfaceConfig?.retentionMode === RetentionMode.ALL;
      const claimWrite = claim && (() => claim(scope, { retention, session: deps.saveSession }));
      if (target && (metadata?.insertOnly || snapshot === 'insert' || snapshot === 'promote')) {
        const placeholder = `generation-reservation:${target}`;
        if (snapshot === 'promote') {
          identity.$or = [{ messageId: placeholder }, { unfinished: true }];
        } else {
          identity.messageId = placeholder;
        }
      } else if (
        !reservation?.fresh &&
        (metadata?.insertOnly || snapshot === 'insert' || snapshot === 'promote')
      ) {
        if (metadata?.privateText != null) {
          throw new Error('A private message cannot use the ordinary insert-only writer.');
        }
        const now = new Date();
        if (claimWrite) await claimWrite();
        const existingOrInserted = await Message.findOneAndUpdate(
          identity,
          {
            $setOnInsert: {
              ...update,
              ...(incomingProviderItems != null && { providerItems: incomingProviderItems }),
              ...(snapshot && stampModelOutputOnInsert && { isUserSubmitted: false }),
              ...(userSubmittedPaths.length > 0 && { userSubmittedPaths }),
              ...(userSubmittedMessageFieldPaths.length > 0 && { userSubmittedMessageFieldPaths }),
              ...retentionOnInsert,
              createdAt: createdAtOnInsert ?? now,
              updatedAt: now,
            },
          },
          {
            upsert: !reservation,
            returnDocument: 'after',
            timestamps: false,
            includeResultMetadata: true,
            session: deps.saveSession,
          },
        );
        if (!existingOrInserted.value) return null;
        if (!snapshot || existingOrInserted.lastErrorObject?.updatedExisting === false) {
          return await reconcileSaved(existingOrInserted.value);
        }
        if (snapshot !== 'promote' || existingOrInserted.value?.unfinished !== true) {
          return null;
        }
        identity._id = existingOrInserted.value._id;
        identity.__v = existingOrInserted.value.__v ?? null;
        identity.unfinished = true;
      } else if (typeof snapshot === 'object') {
        identity._id = snapshot.id;
        identity.__v = snapshot.version;
        identity.unfinished = true;
      }
      const fencedTarget = target && fence ? { generationWriteEpoch: fence.epoch } : {};
      let appended: unknown[] | undefined;
      if (metadata?.appendAttachments && Array.isArray(update.attachments)) {
        appended = update.attachments;
        delete update.attachments;
      }
      const write = (filter: QueryFilter<IMessage>, fresh = false) =>
        writeMessage(
          filter,
          {
            ...(fresh && {
              ...(target && missingDefaults(Message, { $set: update })),
              createdAt: createdAtOnInsert ?? new Date(),
              // The placeholder's own expiry must not outlive it into the stored message.
              ...(!unsetExpiry && { expiredAt: null }),
              ...(stampModelOutputOnInsert && { isUserSubmitted: false }),
              ...retentionOnInsert,
            }),
            ...update,
            userSubmittedPaths,
            userSubmittedMessageFieldPaths,
          },
          {
            upsert: target == null && !reservation && !snapshot && !artifact,
            materializing: fresh,
            unsetExpiry: fresh && unsetExpiry,
            claimWrite,
            appended,
            stampModelOutputOnInsert: !target && !reservation && stampModelOutputOnInsert,
            unsetContextMeta,
            retentionOnInsert: target || reservation ? undefined : retentionOnInsert,
            // Fresh placeholders receive createdAt in $set above.
            createdAtOnInsert: target || fresh ? undefined : createdAtOnInsert,
            incomingProviderItems,
            unsetProviderItems,
            unsetPrivateText:
              metadata?.privateText == null && Object.prototype.hasOwnProperty.call(update, 'text'),
          },
        );

      let message: IMessage | null = null;
      if (target && typeof snapshot !== 'object' && !artifact) {
        const { $or: _snapshotAlternatives, ...freshIdentity } = identity;
        // A row this generation already stored is no longer a placeholder.
        if (reserved?.fresh !== false) {
          message = await write(
            { ...freshIdentity, messageId: `generation-reservation:${target}` },
            true,
          );
        }
        if (message == null && metadata?.insertOnly && !snapshot) {
          message = await Message.findOne({ ...identity, messageId, user: userId });
        } else if (message == null && !identity.messageId) {
          message = await write({ ...identity, messageId, user: userId });
        }
      } else {
        message = await write(identity, Boolean(metadata?.chatPublicationRow));
      }
      if (message == null) return message;
      if (reserved) reserved.fresh = false;

      const fenceFilter = fencedTarget;
      if (metadata?.requireParent) {
        const scope = { user: userId, conversationId };
        let verified = false;
        try {
          verified = !!(await Message.exists({ ...scope, messageId: params.parentMessageId })
            .read('primary')
            .session(deps.saveSession ?? null));
        } finally {
          if (!verified) {
            // A retry or concurrent edit may already own a newer revision of this row.
            await Message.deleteOne(
              {
                ...scope,
                _id: message._id,
                ...fenceFilter,
                __v: message.get('__v'),
                updatedAt: message.updatedAt,
              },
              { session: deps.saveSession },
            );
          }
        }
        if (!verified) {
          if (reserved) reserved.fresh = true;
          return null;
        }
      }

      if (forcedTemporary) {
        const deadline = await stampForcedRetention(
          { userId, interfaceConfig },
          { conversationId, messageIds: [message.messageId] },
          message.expiredAt ?? undefined,
        );
        if (deadline) message.expiredAt = deadline;
      }

      /** Reuse the saved row's chat type when callers omit it, preserving existing deadlines. */
      if (
        interfaceConfig?.retentionMode === RetentionMode.ALL &&
        interfaceConfig.generalChatRetention !== undefined &&
        typeof isTemporary !== 'boolean' &&
        message.expiredAt == null
      ) {
        const deadline = createChatExpirationDate(interfaceConfig, message.isTemporary === true);
        if (claimWrite) await claimWrite();
        const result = await Message.updateOne(
          {
            _id: message._id,
            ...fenceFilter,
            expiredAt: null,
            isTemporary: message.isTemporary === true ? true : { $ne: true },
          },
          { $set: { expiredAt: deadline } },
          { timestamps: false, session: deps.saveSession },
        );
        if (result.modifiedCount > 0) {
          message.expiredAt = deadline;
        }
      }

      if (
        interfaceConfig?.retentionMode === RetentionMode.ALL &&
        typeof isTemporary !== 'boolean' &&
        (message.isTemporary == null ||
          (message.isTemporary === false && message.$isDefault('isTemporary')))
      ) {
        await Message.updateOne(
          { _id: message._id, ...fenceFilter, isTemporary: { $ne: false } },
          { $set: { isTemporary: false } },
          { session: deps.saveSession },
        );
        message.isTemporary = false;
      }

      const saved = await reconcileSaved(message, fencedTarget.generationWriteEpoch);
      if (saved == null && reserved) reserved.fresh = true;
      return saved;
    } catch (err: unknown) {
      if (err instanceof FixedScheduleConflict) throw err;
      if ((reservation || target) && isDuplicateKeyError(err)) return null;
      if (reservation) throw err;
      if (metadata?.snapshot && isDuplicateKeyError(err) && !deps.saveSession) return null;
      if (
        deps.saveSession ||
        metadata?.requireParent ||
        metadata?.snapshot ||
        metadata?.artifactEdit
      )
        throw err;
      logger.error('Error saving message:', err);
      logger.info(`---\`saveMessage\` context: ${metadata?.context}`);

      const mongoErr = err as { code?: number; message?: string };
      if (mongoErr.code === 11000 && mongoErr.message?.includes('duplicate key error')) {
        logger.warn(`Duplicate messageId detected: ${params.messageId}. Continuing execution.`);

        try {
          const Message = mongoose.models.Message as Model<IMessage>;
          const existingMessage = await Message.findOne({
            messageId: params.messageId,
            user: userId,
          });

          if (existingMessage && (!claim || existingMessage.conversationId === conversationId)) {
            if (claim) await claim({ user: userId, conversationId }, { session: deps.saveSession });
            return await reconcileSaved(existingMessage);
          }

          return undefined;
        } catch (findError) {
          if (findError instanceof FixedScheduleConflict) throw findError;
          logger.warn(
            `Could not retrieve existing message with ID ${params.messageId}: ${(findError as Error).message}`,
          );
          return undefined;
        }
      }

      throw err;
    }
  }

  /**
   * Saves multiple messages in bulk.
   */
  async function bulkSaveMessages(
    messages: Array<Record<string, unknown>>,
    overrideTimestamp = false,
    provenance?: { privateTextTokens: ReadonlyMap<string, readonly string[]> },
  ) {
    const claim = fixedScheduleClaim(deps);
    try {
      const Message = mongoose.models.Message as Model<IMessage>;
      const scopes = claim
        ? new Map<string, { user: string; conversationId: string; retention: boolean }>()
        : undefined;
      const bulkOps = messages.map((message, index) => {
        const { user, conversationId } = message;
        if (scopes) {
          if (
            typeof user !== 'string' ||
            !user ||
            typeof conversationId !== 'string' ||
            !conversationId
          )
            throw new FixedScheduleConflict();
          const key = JSON.stringify([user, conversationId]);
          const scope = scopes.get(key);
          const retention = message.expiredAt != null || message.isTemporary === true;
          if (scope) scope.retention ||= retention;
          else scopes.set(key, { user, conversationId, retention });
        }
        const normalizedMessage = sanitizeMessageUpdate(message);
        delete normalizedMessage.trashAware;
        delete normalizedMessage.playgroundOrigin;
        deleteProviderItemsFields(normalizedMessage);
        const splitBulkContent = splitProviderItems(normalizedMessage.content);
        if (splitBulkContent != null) {
          normalizedMessage.content = splitBulkContent.content;
        }
        delete normalizedMessage.snapshotOwner;
        delete normalizedMessage.responseFileReplay;
        stripChatReceipt(normalizedMessage);
        delete normalizedMessage.privateText;
        delete normalizedMessage.privacyRevision;
        delete normalizedMessage.privateTextTokens;
        stripContextFields(normalizedMessage);
        const tokens = provenance?.privateTextTokens.get(String(message.messageId));
        const text = message.text;
        if (
          tokens?.length &&
          tokens.length <= 4096 &&
          message.isCreatedByUser === true &&
          typeof text === 'string'
        ) {
          normalizedMessage.privateTextTokens = tokens.filter(
            (token) => wholeMarker.test(token) && text.includes(token),
          );
        }
        const submittedProvenance = capNormalizedProvenance(
          normalizeUserSubmittedPaths(message.userSubmittedPaths),
          normalizeUserSubmittedMessageFieldPaths(message.userSubmittedMessageFieldPaths),
        );
        if (submittedProvenance.userSubmittedPaths.length > 0) {
          normalizedMessage.userSubmittedPaths = submittedProvenance.userSubmittedPaths;
        } else {
          delete normalizedMessage.userSubmittedPaths;
        }
        if (submittedProvenance.userSubmittedMessageFieldPaths.length > 0) {
          normalizedMessage.userSubmittedMessageFieldPaths =
            submittedProvenance.userSubmittedMessageFieldPaths;
        } else {
          delete normalizedMessage.userSubmittedMessageFieldPaths;
        }
        if (submittedProvenance.promoteWholeMessage) {
          normalizedMessage.isUserSubmitted = true;
        }
        return {
          index,
          updateOne: {
            filter: {
              messageId: message.messageId,
              playgroundOrigin: { $ne: true },
              ...(user != null ? { user } : {}),
              ...(claim && { conversationId }),
            },
            update: {
              $set: normalizedMessage,
              $inc: { __v: 1 },
              $unset: {
                privateText: 1,
                privacyRevision: 1,
                ...(normalizedMessage.privateTextTokens == null && { privateTextTokens: 1 }),
              },
            },
            timestamps: !overrideTimestamp,
            upsert: true,
          },
        };
      });
      if (claim && scopes) {
        // Admit the whole batch before any child write. One claim per destination, not per row.
        for (const { user, conversationId, retention } of scopes.values()) {
          await claim({ user, conversationId }, { retention });
        }
      }
      await holdRows(
        mongoose,
        messages.map((message) => ({
          user: message.user,
          expiredAt: message.expiredAt,
          ids: referencedFileIds(message as FileReferences),
        })),
      );
      await keepMarkup(
        mongoose,
        messages.map(({ user, conversationId, expiredAt, text, content }) => ({
          user,
          conversationId,
          expiredAt,
          ids: mentionedMarkup({ text, content }),
        })),
      );
      // Keep no-App imports batched. The atomic predicate makes a race with App attachment
      // creation collide on the unique key, at which point only that row uses guarded admission.
      const guarded: typeof bulkOps = [];
      const ordinary = bulkOps.filter((op) => {
        if (hasBoundAppSnapshots(op.updateOne.update.$set.attachments)) {
          guarded.push(op);
          return false;
        }
        return true;
      });
      let result:
        | {
            matchedCount: number;
            modifiedCount: number;
            upsertedCount: number;
            upsertedIds: Record<number, unknown>;
          }
        | undefined;
      const repaired = {
        matchedCount: 0,
        modifiedCount: 0,
        upsertedCount: 0,
        upsertedIds: {} as Record<number, unknown>,
      };
      const meiliModel = Message as Model<IMessage> &
        Partial<Pick<SchemaWithMeiliMethods, 'prepareBulkMeiliWrite' | 'enqueueBulkMeiliSync'>>;
      const meiliStamp = ordinary.length > 0 ? meiliModel.prepareBulkMeiliWrite?.() : null;
      const failedOrdinary = new Set<number>();
      if (ordinary.length) {
        try {
          result = await tenantSafeBulkWrite(
            Message,
            ordinary.map((op) => ({
              updateOne: {
                ...op.updateOne,
                filter: { ...op.updateOne.filter, ...NO_BOUND_APPS },
                update: meiliStamp
                  ? {
                      ...op.updateOne.update,
                      $set: { ...op.updateOne.update.$set, ...meiliStamp },
                    }
                  : op.updateOne.update,
              },
            })),
            { ordered: false },
          );
        } catch (error) {
          const failure = error as {
            writeErrors?: Array<{ code: number; index: number }>;
            result?: typeof result;
          };
          if (
            !failure.writeErrors?.length ||
            failure.writeErrors.some((item) => item.code !== 11000)
          )
            throw error;
          result = failure.result;
          for (const { index } of failure.writeErrors) {
            failedOrdinary.add(index);
            guarded.push(ordinary[index]);
          }
        }
        if (meiliStamp) {
          const messageIds = ordinary
            .filter((_, index) => !failedOrdinary.has(index))
            .map((op) => op.updateOne.filter.messageId)
            .filter((id): id is string => typeof id === 'string' && id.length > 0);
          if (messageIds.length > 0) {
            meiliModel.enqueueBulkMeiliSync?.(meiliStamp._meiliIndexVersion, messageIds);
          }
        }
      }
      // Ordinary imports stay batched; exceptional App rows are admitted one at a time.
      for (const op of guarded) {
        const { filter, update } = op.updateOne;
        const { user, conversationId } = filter;
        await writeMessage(filter as QueryFilter<IMessage>, update.$set, {
          claimWrite:
            claim && typeof user === 'string' && typeof conversationId === 'string'
              ? () =>
                  claim(
                    { user, conversationId },
                    {
                      retention: update.$set.expiredAt != null || update.$set.isTemporary === true,
                    },
                  )
              : undefined,
          upsert: true,
          unsetPrivateText: true,
          timestamps: !overrideTimestamp,
          onWrite: (inserted, id) => {
            if (inserted) {
              repaired.upsertedCount++;
              repaired.upsertedIds[op.index] = id;
            } else {
              repaired.matchedCount++;
              repaired.modifiedCount++;
            }
          },
        });
      }
      if (!guarded.length) return result;
      const upsertedIds: Record<number, unknown> = { ...repaired.upsertedIds };
      for (const [index, id] of Object.entries(result?.upsertedIds ?? {})) {
        upsertedIds[ordinary[Number(index)]?.index ?? -1] = id;
      }
      return {
        insertedCount: 0,
        deletedCount: 0,
        insertedIds: {},
        upsertedIds,
        matchedCount: (result?.matchedCount ?? 0) + repaired.matchedCount,
        modifiedCount: (result?.modifiedCount ?? 0) + repaired.modifiedCount,
        upsertedCount: (result?.upsertedCount ?? 0) + repaired.upsertedCount,
      };
    } catch (err) {
      logger.error('Error saving messages in bulk:', err);
      throw err;
    }
  }

  /**
   * Patches a persisted tool_call content part in place and appends attachments,
   * for results that settle after the turn's message was finalized (background
   * tool calls). Atomic single update so two tasks completing concurrently on
   * the same message cannot lose each other's attachments, and IDEMPOTENT
   * (attachments dedupe by `file_id ?? filepath`, scoped to this tool call so
   * sibling calls sharing a filename keep their own entries) so it can be
   * re-applied to heal a later full-row save that reverted the patch.
   *
   * Returns `matched: false` when the message row does not exist yet (the
   * dispatch turn has not finalized) and surfaces `unfinished` when the
   * matched row is a mid-turn partial save (client disconnect) — the eventual
   * finalize will overwrite the patch with in-memory content, so callers
   * should keep re-applying until a finalized row is patched.
   */
  async function updateToolCallResult(
    input: UpdateToolCallResultInput,
  ): Promise<{ matched: boolean; unfinished: boolean }> {
    const exact = await settleToolCallResult(input, input.stepId);
    if (exact.matched || input.stepId == null) {
      return exact;
    }
    /** A turn resumed after an approval pause persists the tool calls it made
     * before the pause without their step ids, so an exact step match can never
     * land and the settled result would be given up. On a finished row, fall back
     * to the one part with this call id (and agent scope) that has no stored step.
     * An unfinished row may not hold the real part yet, and more than one
     * candidate means a repeated provider id: both stay unmatched rather than
     * patching the wrong part. */
    const fallback = await getSteplessToolCallFallback(input);
    if (fallback == null) {
      return exact;
    }
    return settleToolCallResult(input, null, fallback);
  }

  async function getSteplessToolCallFallback({
    userId,
    messageId,
    conversationId,
    toolCallId,
    stepId,
    agentId,
  }: UpdateToolCallResultInput): Promise<SteplessToolCallFallback | undefined> {
    const Message = mongoose.models.Message as Model<IMessage>;
    const row = await Message.findOne({ messageId, user: userId, conversationId })
      .select({ content: 1, unfinished: 1 })
      .lean<Pick<IMessage, 'content' | 'unfinished'> | null>();
    if (row == null || row.unfinished === true) {
      return;
    }
    let candidates = 0;
    let hasResultClaim = false;
    const content = row.content ?? [];
    for (const part of content) {
      const entry = part as {
        type?: unknown;
        agentId?: unknown;
        tool_call?: {
          id?: unknown;
          stepId?: unknown;
          agentId?: unknown;
          backgroundTask?: { resultClaim?: unknown };
        };
      } | null;
      if (entry?.type !== 'tool_call' || entry.tool_call?.id !== toolCallId) {
        continue;
      }
      const owner = entry.agentId ?? entry.tool_call.agentId;
      if (agentId != null && owner != null && owner !== agentId) {
        continue;
      }
      /** An unmatched write can mean attachment contention, not a missing
       * identity. Never substitute a sibling for an existing exact part. */
      if (entry.tool_call.stepId === stepId) {
        return;
      }
      if (entry.tool_call.stepId != null) {
        continue;
      }
      candidates += 1;
      if (candidates > 1) {
        return;
      }
      hasResultClaim = entry.tool_call.backgroundTask?.resultClaim != null;
    }
    return candidates === 1 ? { content, hasResultClaim } : undefined;
  }

  async function addToolRating({
    userId,
    conversationId,
    messageId,
    toolCallId,
    stepId,
    rating,
  }: Parameters<MessageMethods['addToolRating']>[0]): Promise<boolean> {
    const Message = mongoose.models.Message as Model<IMessage>;
    const call = (prefix: string): Record<string, unknown> => ({
      [`${prefix}type`]: 'tool_call',
      [`${prefix}tool_call.id`]: toolCallId,
      [`${prefix}tool_call.stepId`]: stepId ?? null,
      [`${prefix}tool_call.rating`]: null,
    });
    const { matchedCount } = await Message.updateOne(
      { messageId, conversationId, user: userId, content: { $elemMatch: call('') } },
      { $inc: { __v: 1 }, $set: { 'content.$[part].tool_call.rating': rating } },
      /** A rating does not rewrite the reply, so the date of its last write stays. */
      { arrayFilters: [call('part.')], timestamps: false },
    );
    return matchedCount > 0;
  }

  async function acceptToolRating({
    userId,
    conversationId,
    messageId,
    toolCallId,
    stepId,
  }: Parameters<MessageMethods['acceptToolRating']>[0]): Promise<boolean> {
    const Message = mongoose.models.Message as Model<IMessage>;
    /** `null` matches a call that has no step. */
    const call = (prefix: string): Record<string, unknown> => ({
      [`${prefix}type`]: 'tool_call',
      [`${prefix}tool_call.id`]: toolCallId,
      [`${prefix}tool_call.stepId`]: stepId ?? null,
      [`${prefix}tool_call.rating`]: { $ne: null },
    });
    const { matchedCount } = await Message.updateOne(
      { messageId, conversationId, user: userId, content: { $elemMatch: call('') } },
      { $inc: { __v: 1 }, $set: { 'content.$[part].tool_call.rating.accepted': true } },
      { arrayFilters: [call('part.')], timestamps: false },
    );
    return matchedCount > 0;
  }

  async function settleToolCallResult(
    {
      userId,
      messageId,
      conversationId,
      toolCallId,
      stepId,
      agentId,
      output,
      attachments,
      markBackgrounded,
      backgroundTask,
    }: UpdateToolCallResultInput,
    /** A step id to match exactly, `null` to match a part with no stored step,
     * or `undefined` to ignore steps. */
    stepMatch: string | null | undefined,
    fallback?: SteplessToolCallFallback,
  ): Promise<{ matched: boolean; unfinished: boolean }> {
    const claim = fixedScheduleClaim(deps);
    /** One source of truth for which content part this settle may touch:
     * `prefix: ''` yields the `$elemMatch` document filter, `prefix: 'part.'`
     * the arrayFilters element filter — the same predicate in one dialect,
     * where the old code kept an aggregation `$expr` twin of it. `field: null`
     * matches both a missing field and a stored null, mirroring the previous
     * `$ifNull` chains. */
    const partScope = (prefix: string): Record<string, unknown> => ({
      [`${prefix}type`]: 'tool_call',
      [`${prefix}tool_call.id`]: toolCallId,
      ...(stepMatch !== undefined ? { [`${prefix}tool_call.stepId`]: stepMatch } : {}),
      ...(agentId != null ? agentOwnershipFilter(prefix, agentId) : {}),
    });
    const messageFilter = {
      messageId,
      user: userId,
      conversationId,
      ...(fallback == null
        ? { content: { $elemMatch: partScope('') } }
        : { content: fallback.content, unfinished: { $ne: true } }),
    };
    const partIdentityFilter = partScope('part.');
    /** Amazon DocumentDB rejects aggregation-pipeline updates, so the part
     * patch addresses the matching tool-call parts with the filtered positional
     * operator and plain `$set`/`$unset`. Setting `backgroundTask` subfields
     * individually preserves an existing `resultClaim` without the per-part
     * branching the old pipeline needed, and clearing `completionWakeup` keeps
     * the old whole-object replacement's disarm semantics. */
    const partPatch: Record<string, string | number | boolean | Date> = {};
    let disarmWakeup = false;
    if (output !== undefined || backgroundTask != null) {
      if (output !== undefined) {
        partPatch['content.$[part].tool_call.output'] = output;
      }
      if (markBackgrounded === true) {
        partPatch['content.$[part].tool_call.backgrounded'] = true;
      }
      if (backgroundTask != null) {
        partPatch['content.$[part].tool_call.backgroundTask.version'] = 1;
        partPatch['content.$[part].tool_call.backgroundTask.taskId'] = backgroundTask.taskId;
        partPatch['content.$[part].tool_call.backgroundTask.toolName'] = backgroundTask.toolName;
        partPatch['content.$[part].tool_call.backgroundTask.status'] = backgroundTask.status;
        partPatch['content.$[part].tool_call.backgroundTask.cancelled'] =
          backgroundTask.cancelled === true;
        partPatch['content.$[part].tool_call.backgroundTask.settledAt'] = backgroundTask.settledAt;
        if (backgroundTask.completionReceipt === true) {
          partPatch['content.$[part].tool_call.backgroundTask.completionReceipt'] = true;
        }
        if (backgroundTask.completionWakeup === true) {
          partPatch['content.$[part].tool_call.backgroundTask.completionWakeup'] = true;
        } else {
          disarmWakeup = true;
        }
      }
    }
    const incomingAttachments = attachments ?? [];
    const mergingAttachments = incomingAttachments.length > 0;
    if (Object.keys(partPatch).length === 0 && !mergingAttachments) {
      return { matched: false, unfinished: false };
    }
    /** Fence the fallback on the content used to establish its unique identity.
     * A concurrent save or claim must invalidate the whole write, including any
     * supplied claim. The snapshot lets us preserve an existing claim and stamp
     * a missing one atomically with settlement, rather than before this fence. */
    const settlePatch = {
      ...partPatch,
      ...(fallback != null && !fallback.hasResultClaim && backgroundTask?.resultClaim != null
        ? { 'content.$[part].tool_call.backgroundTask.resultClaim': backgroundTask.resultClaim }
        : {}),
    };
    const settleUpdate = {
      $inc: { __v: 1 },
      ...(Object.keys(settlePatch).length > 0 ? { $set: settlePatch } : {}),
      ...(disarmWakeup
        ? { $unset: { 'content.$[part].tool_call.backgroundTask.completionWakeup': 1 } }
        : {}),
    };
    const claimWrite = claim && (() => claim({ user: userId, conversationId }));
    const settleOptions = {
      returnDocument: 'after',
      projection: { unfinished: 1 },
      ...(Object.keys(partPatch).length > 0 || disarmWakeup
        ? { arrayFilters: [partIdentityFilter] }
        : {}),
    } satisfies QueryOptions;
    try {
      const Message = mongoose.models.Message as Model<IMessage>;
      /** A supplied claim is stamped BEFORE the settle write, on parts that
       * carry none (`resultClaim: null` also admits a stored null, as the old
       * `$ifNull` did). Ordering is what keeps the split safe: until the settle
       * write lands, the part is not terminal, so a concurrent wakeup or manual
       * poll sees `not_ready` and stands down; the old single pipeline wrote
       * claim and receipt atomically, and a claim-after-settle order would
       * instead expose a claimable terminal part that lets a second consumer
       * deliver the same result. A crash between the writes is healed by the
       * settle retry, whose claim write no-ops against its own stamp. */
      if (fallback == null && backgroundTask?.resultClaim != null) {
        if (claimWrite) await claimWrite();
        await Message.updateOne(
          messageFilter,
          {
            $set: {
              'content.$[part].tool_call.backgroundTask.resultClaim': backgroundTask.resultClaim,
            },
          },
          {
            arrayFilters: [
              { ...partIdentityFilter, 'part.tool_call.backgroundTask.resultClaim': null },
            ],
          },
        );
      }
      if (!mergingAttachments) {
        if (claimWrite) await claimWrite();
        const fast = await Message.findOneAndUpdate(
          { ...messageFilter, ...NO_BOUND_APPS },
          settleUpdate,
          settleOptions,
        ).lean<{ unfinished?: boolean } | null>();
        if (fast) return { matched: true, unfinished: fast.unfinished === true };
        // Either absent, or a bound-App row needs an exact candidate even for tiny results.
      }
      /** Dedupe key mirrors the resume merge: `file_id ?? filepath`, so
       * download-fallback attachments (no `file_id`, only a filepath) stay
       * idempotent across re-applications instead of duplicating per poll.
       * Replace only THIS tool call's prior entries: sibling calls can
       * legitimately share a `file_id` (the filename claim is per-conversation),
       * and the client anchors attachments to cards by `toolCallId`. Provider
       * tool-call ids repeat across agents in handoff messages, so a sibling
       * agent's attachment under the same id/key must survive (missing agent
       * identity = legacy wildcard). */
      const attachmentKeys = new Set(
        incomingAttachments
          .map((attachment) => {
            const { file_id, filepath } = attachment as { file_id?: unknown; filepath?: unknown };
            return typeof file_id === 'string' ? file_id : filepath;
          })
          .filter((key): key is string => typeof key === 'string'),
      );
      const replacesEntry = (existing: unknown): boolean => {
        if (existing == null || typeof existing !== 'object') return false;
        const entry = existing as {
          file_id?: unknown;
          filepath?: unknown;
          toolCallId?: unknown;
          agentId?: unknown;
          stepId?: unknown;
        };
        const key = entry.file_id ?? entry.filepath;
        if (typeof key !== 'string' || !attachmentKeys.has(key)) return false;
        if (entry.toolCallId !== toolCallId) return false;
        const entryAgent = entry.agentId ?? null;
        if (agentId != null && entryAgent !== null && entryAgent !== agentId) return false;
        const entryStep = entry.stepId ?? null;
        if (stepId != null && entryStep !== null && entryStep !== stepId) return false;
        return true;
      };
      /** Classic `$pull` and `$push` conflict on the same field. Keep merge and
       * part patch in one update; ordinary attachments retain the preexisting
       * array compare-and-swap. For bound Apps, a large array in BOTH the filter
       * and update exceeds MongoDB's 16 MiB command limit even when the resulting
       * document fits. Use the small `__v` fence instead: every save with
       * attachments and every background settle increments it. A lost fence is
       * re-read and re-budgeted before retrying the combined write. */
      const incomingApp = hasBoundAppSnapshots(incomingAttachments);
      for (let attempt = 0; attempt < ATTACHMENT_MERGE_CAS_ATTEMPTS; attempt += 1) {
        const row = await Message.findOne(messageFilter)
          .select(incomingApp ? privateMessagePaths() : { _id: 1, attachments: 1, __v: 1 })
          .lean<
            | (Record<string, unknown> & {
                _id: Types.ObjectId;
                attachments?: unknown[];
                __v?: number;
              })
            | null
          >();
        if (row == null) {
          return { matched: false, unfinished: false };
        }
        const hasApps = incomingApp || hasBoundAppSnapshots(row.attachments);
        /** Avoid materializing the whole message for ordinary file attachments. */
        const current =
          hasApps && !incomingApp
            ? await Message.findOne({
                ...messageFilter,
                _id: row._id,
                __v: row.__v ?? null,
              })
                .select(privateMessagePaths())
                .lean<
                  | (Record<string, unknown> & { _id: Types.ObjectId; attachments?: unknown[] })
                  | null
                >()
            : row;
        if (current == null) continue;
        const prior = Array.isArray(current.attachments) ? current.attachments : [];
        const merged = [...prior.filter((entry) => !replacesEntry(entry)), ...incomingAttachments];
        let admitted = merged;
        if (hasApps) {
          const content = Array.isArray(current.content) ? current.content : [];
          const nextContent = content.map((entry) => {
            if (entry == null || typeof entry !== 'object') return entry;
            const part = entry as {
              type?: unknown;
              agentId?: unknown;
              tool_call?: {
                id?: unknown;
                stepId?: unknown;
                agentId?: unknown;
                backgroundTask?: Record<string, unknown>;
              };
            };
            // Exactly the agentOwnershipFilter precedence: part agent, then call agent, then wildcard.
            const owner = part.agentId ?? part.tool_call?.agentId;
            if (
              part.type !== 'tool_call' ||
              part.tool_call?.id !== toolCallId ||
              (stepId != null && part.tool_call.stepId !== stepId) ||
              (agentId != null && owner != null && owner !== agentId)
            )
              return entry;
            const task = { ...part.tool_call.backgroundTask };
            if (backgroundTask) {
              Object.assign(task, {
                version: 1,
                taskId: backgroundTask.taskId,
                toolName: backgroundTask.toolName,
                status: backgroundTask.status,
                cancelled: backgroundTask.cancelled === true,
                settledAt: backgroundTask.settledAt,
              });
              if (backgroundTask.completionReceipt) task.completionReceipt = true;
              if (backgroundTask.completionWakeup) task.completionWakeup = true;
              else delete task.completionWakeup;
            }
            return {
              ...part,
              tool_call: {
                ...part.tool_call,
                ...(output !== undefined && { output }),
                ...((output !== undefined || backgroundTask != null) &&
                  markBackgrounded && { backgrounded: true }),
                ...(backgroundTask && { backgroundTask: task }),
              },
            };
          });
          admitted = (
            await prepareAppUpdate({ attachments: merged, content: nextContent }, current)
          ).attachments as unknown[];
        }
        if (claimWrite) await claimWrite();
        const result = await Message.findOneAndUpdate(
          {
            ...messageFilter,
            _id: current._id,
            ...(hasApps
              ? { __v: current.__v ?? null }
              : { attachments: current.attachments == null ? null : current.attachments }),
          },
          {
            ...settleUpdate,
            $set: { ...settlePatch, attachments: admitted },
          },
          settleOptions,
        ).lean<{ unfinished?: boolean } | null>();
        if (result != null) {
          return { matched: true, unfinished: result.unfinished === true };
        }
      }
      /** Losing every fence round means concurrent writers kept advancing the
       * array — the document exists and is healthy, so persistence must stay
       * retryable ABOVE this bounded loop. The settle retry treats an
       * unmatched result as retry-then-heal-later; a throw would land on
       * ambiguous-failure handling that can retire the completion outright,
       * losing a completed tool result to mere attachment contention. */
      logger.warn(
        `[updateToolCallResult] Attachment merge for tool call ${toolCallId} lost ` +
          `${ATTACHMENT_MERGE_CAS_ATTEMPTS} fence rounds; leaving the retry to the caller`,
      );
      return { matched: false, unfinished: false };
    } catch (err) {
      logger.error('Error updating tool call result:', err);
      throw err;
    }
  }

  const MAX_BACKGROUND_TOOL_RESULT_BATCH = 16;
  /** Bounds the attachments-merge fence retries. Each lost round means a
   * concurrent writer changed the array, so re-reading converges. */
  const ATTACHMENT_MERGE_CAS_ATTEMPTS = 8;

  function readBackgroundToolResultClaim(
    row: Pick<IMessage, 'content'>,
    taskId: string,
  ):
    | {
        kind: 'manual' | 'wakeup';
        claimId: string;
        generationId?: string;
        batchId?: string;
        receiptReconciled?: true;
      }
    | undefined {
    for (const part of row.content ?? []) {
      if (part == null || typeof part !== 'object' || Array.isArray(part)) {
        continue;
      }
      const backgroundTask = (
        part as {
          tool_call?: {
            backgroundTask?: {
              taskId?: unknown;
              resultClaim?: {
                kind?: unknown;
                claimId?: unknown;
                generationId?: unknown;
                batchId?: unknown;
                receiptReconciled?: unknown;
              };
            };
          };
        }
      ).tool_call?.backgroundTask;
      if (backgroundTask?.taskId !== taskId) {
        continue;
      }
      const claim = backgroundTask.resultClaim;
      if (
        (claim?.kind === 'manual' || claim?.kind === 'wakeup') &&
        typeof claim.claimId === 'string' &&
        claim.claimId.length > 0
      ) {
        return {
          kind: claim.kind,
          claimId: claim.claimId,
          ...(typeof claim.batchId === 'string' && { batchId: claim.batchId }),
          ...(claim.receiptReconciled === true && { receiptReconciled: true }),
          ...(typeof claim.generationId === 'string' && claim.generationId.length > 0
            ? { generationId: claim.generationId }
            : {}),
        };
      }
      return;
    }
  }

  function parseBackgroundToolResults(
    message: IMessage,
    claim: { kind: 'manual' | 'wakeup'; claimId: string; batchId?: string },
  ): BackgroundToolResultRecord[] {
    const results: BackgroundToolResultRecord[] = [];
    for (const part of message.content ?? []) {
      if (part == null || typeof part !== 'object' || Array.isArray(part)) {
        continue;
      }
      const record = part as {
        agentId?: unknown;
        tool_call?: {
          id?: unknown;
          agentId?: unknown;
          output?: unknown;
          backgroundTask?: {
            taskId?: unknown;
            toolName?: unknown;
            status?: unknown;
            cancelled?: unknown;
            settledAt?: unknown;
            resultClaim?: { kind?: unknown; claimId?: unknown; batchId?: unknown };
          };
        };
      };
      const toolCall = record.tool_call;
      const task = toolCall?.backgroundTask;
      if (
        typeof toolCall?.id !== 'string' ||
        typeof task?.taskId !== 'string' ||
        typeof task.toolName !== 'string' ||
        (task.status !== 'completed' && task.status !== 'error') ||
        task.resultClaim?.kind !== claim.kind ||
        task.resultClaim.claimId !== claim.claimId ||
        task.resultClaim.batchId !== claim.batchId
      ) {
        continue;
      }
      let resultAgentId: string | undefined;
      if (typeof record.agentId === 'string') {
        resultAgentId = record.agentId;
      } else if (typeof toolCall.agentId === 'string') {
        resultAgentId = toolCall.agentId;
      }
      const settledAt = toSettledAt(task.settledAt);
      results.push({
        taskId: task.taskId,
        toolCallId: toolCall.id,
        toolName: task.toolName,
        status: task.cancelled === true ? 'cancelled' : task.status,
        output: typeof toolCall.output === 'string' ? toolCall.output : '',
        ...(resultAgentId == null ? {} : { agentId: resultAgentId }),
        ...(settledAt == null ? {} : { settledAt }),
      });
    }
    return results;
  }

  function readBackgroundToolHandle(
    message: IMessage,
    taskId: string,
    agentId?: string,
  ): string | undefined {
    for (const part of message.content ?? []) {
      if (part == null || typeof part !== 'object' || Array.isArray(part)) {
        continue;
      }
      const record = part as {
        agentId?: unknown;
        tool_call?: { agentId?: unknown; output?: unknown };
      };
      const partAgentId = record.agentId ?? record.tool_call?.agentId;
      const sameAgent =
        agentId == null ||
        partAgentId == null ||
        (typeof partAgentId === 'string' && partAgentId === agentId);
      const output = record.tool_call?.output;
      if (!sameAgent || typeof output !== 'string' || !output.includes(taskId)) {
        continue;
      }
      try {
        const handle = JSON.parse(output) as {
          background_task_id?: unknown;
          subagent_type?: unknown;
          tool?: unknown;
          status?: unknown;
        };
        if (
          handle.background_task_id === taskId &&
          handle.status === 'running' &&
          typeof handle.subagent_type !== 'string' &&
          typeof handle.tool === 'string' &&
          handle.tool.length > 0
        ) {
          return handle.tool;
        }
      } catch {
        continue;
      }
    }
    return;
  }

  /** Atomically elects manual polling or one automatic continuation. Wakeups
   * also claim a bounded set of already-settled siblings from the same parent
   * response, avoiding one paid continuation per concurrently completed tool. */
  async function claimBackgroundToolResults({
    userId,
    conversationId,
    messageId,
    taskId,
    agentId,
    kind,
    claimId,
    generationId,
    batchId,
    allowUnfinished = false,
    limit = kind === 'wakeup' ? 8 : 1,
    maxMetadataChars,
    settle,
  }: Parameters<
    MessageMethods['claimBackgroundToolResults']
  >[0]): Promise<BackgroundToolResultClaim> {
    const requestedMessageId = messageId?.trim();
    const requestedGenerationId = generationId?.trim();
    if (
      (requestedMessageId != null &&
        (requestedMessageId.length === 0 || requestedMessageId.length > 256)) ||
      (batchId != null && (batchId.length === 0 || batchId.length > 128 || kind !== 'wakeup')) ||
      taskId.length === 0 ||
      taskId.length > 256 ||
      claimId.length === 0 ||
      claimId.length > 128 ||
      (requestedGenerationId != null &&
        (requestedGenerationId.length === 0 || requestedGenerationId.length > 256)) ||
      (requestedGenerationId != null && kind !== 'manual') ||
      (allowUnfinished && kind !== 'manual') ||
      (kind !== 'manual' && kind !== 'wakeup') ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      (maxMetadataChars != null &&
        (!Number.isSafeInteger(maxMetadataChars) || maxMetadataChars < 1))
    ) {
      throw new TypeError('Invalid background tool result claim');
    }
    const boundedLimit = Math.max(1, Math.min(MAX_BACKGROUND_TOOL_RESULT_BATCH, limit));
    const Message = mongoose.models.Message as Model<IMessage>;
    const row = await Message.findOne({
      user: userId,
      conversationId,
      ...(requestedMessageId != null
        ? { messageId: requestedMessageId }
        : {
            content: {
              $elemMatch: { 'tool_call.backgroundTask.taskId': taskId },
            },
          }),
    })
      .select({ content: 1, unfinished: 1, messageId: 1 })
      .sort({ createdAt: -1, _id: -1 })
      .lean<IMessage | null>();
    if (row == null) {
      if (requestedMessageId == null) {
        const escapedTaskId = taskId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const handleRow = await Message.findOne({
          user: userId,
          conversationId,
          content: {
            $elemMatch: {
              type: 'tool_call',
              'tool_call.output': new RegExp(`"background_task_id"\\s*:\\s*"${escapedTaskId}"`),
              ...(agentId == null ? {} : agentOwnershipFilter('', agentId)),
            },
          },
        })
          .select({ content: 1 })
          .sort({ createdAt: -1, _id: -1 })
          .lean<IMessage | null>();
        const toolName =
          handleRow == null ? undefined : readBackgroundToolHandle(handleRow, taskId, agentId);
        if (toolName != null) {
          return { status: 'outcome_unknown', toolName };
        }
      }
      return { status: 'not_found' };
    }
    /** Only an owner-process manual poll that already retired automatic
     * delivery may consume a terminal receipt on an unfinished response.
     * Every other claimant waits for finalization, preventing a poll from
     * racing the automatic continuation while the parent generation runs. */
    if (row.unfinished === true && !(kind === 'manual' && allowUnfinished)) {
      return { status: 'not_ready' };
    }
    const resolvedMessageId = row.messageId;
    if (typeof resolvedMessageId !== 'string' || resolvedMessageId.length === 0) {
      return { status: 'not_found' };
    }
    const recoveredSource = requestedMessageId == null ? { messageId: resolvedMessageId } : {};
    const requestedClaim = readBackgroundToolResultClaim(row, taskId);
    const replaying =
      requestedClaim?.kind === kind &&
      requestedClaim.claimId === claimId &&
      requestedClaim.batchId === batchId;
    const candidates: string[] = [];
    const costs = new Map<string, number>();
    let receiptBacked = false;
    let requestedState: 'ready' | 'claimed' | 'missing' = 'missing';
    for (const part of row.content ?? []) {
      if (part == null || typeof part !== 'object' || Array.isArray(part)) {
        continue;
      }
      const task = (part as { tool_call?: { backgroundTask?: Record<string, unknown> } }).tool_call
        ?.backgroundTask;
      const partRecord = part as { agentId?: unknown; tool_call?: { agentId?: unknown } };
      const partAgentId = partRecord.agentId ?? partRecord.tool_call?.agentId;
      const candidateId = task?.taskId;
      if (typeof candidateId !== 'string') {
        continue;
      }
      const terminal = task?.status === 'completed' || task?.status === 'error';
      const wakeupEligible = kind !== 'wakeup' || task?.completionWakeup === true;
      const resultClaim = task?.resultClaim as
        | { kind?: unknown; claimId?: unknown; batchId?: unknown }
        | undefined;
      const replay =
        resultClaim?.kind === kind &&
        resultClaim.claimId === claimId &&
        resultClaim.batchId === batchId;
      const sameAgent =
        agentId == null ||
        partAgentId == null ||
        (typeof partAgentId === 'string' && partAgentId === agentId);
      /** A lost-receipt retry replays exactly its original assignment. It must
       * not absorb siblings that completed after the already-admitted input
       * was constructed, or those results would be claimed but never shown. */
      const claimable =
        terminal && wakeupEligible && sameAgent && (replaying ? replay : resultClaim == null);
      if (candidateId === taskId) {
        if (claimable && !replaying && settle != null && kind === 'wakeup') {
          const stamp = task?.settledAt;
          const settledAt = stamp instanceof Date ? stamp.getTime() : Date.parse(String(stamp));
          const until = settle.until;
          if (settledAt > (settle.parentCompletedAt ?? 0) && until > settle.now) {
            return { status: 'settling', until: new Date(until) };
          }
        }
        receiptBacked = task?.completionReceipt === true;
        if (claimable) {
          requestedState = 'ready';
        } else if (resultClaim != null) {
          requestedState = 'claimed';
        }
      }
      if (
        claimable &&
        (candidateId === taskId || task?.completionReceipt !== true) &&
        (candidateId === taskId || kind === 'wakeup') &&
        candidates.length < boundedLimit
      ) {
        candidates.push(candidateId);
      }
      if (claimable && (candidateId === taskId || candidates.includes(candidateId))) {
        const call = (part as { tool_call?: { id?: string } }).tool_call;
        if (typeof call?.id === 'string' && typeof task?.toolName === 'string') {
          const terminalStatus = task.status === 'error' ? 'error' : 'completed';
          costs.set(
            candidateId,
            JSON.stringify(
              backgroundResultMetadata({
                taskId: candidateId,
                toolCallId: call.id,
                toolName: task.toolName,
                status: task.cancelled === true ? 'cancelled' : terminalStatus,
              }),
            ).length + 1,
          );
        }
      }
    }
    if (requestedState === 'missing') {
      return { status: 'not_ready' };
    }
    if (requestedState === 'claimed') {
      return {
        status: 'claimed',
        ...(requestedClaim == null ? {} : { claim: requestedClaim }),
        ...recoveredSource,
      };
    }
    if (!candidates.includes(taskId)) {
      candidates.unshift(taskId);
      candidates.splice(boundedLimit);
    }
    if (!replaying) {
      /** A receipt lives on another document, so it cannot join this atomic
       * message-row batch. Keep its delivery task-local in both directions. */
      if (receiptBacked) candidates.splice(0, candidates.length, taskId);
      if (maxMetadataChars != null) {
        let remaining = maxMetadataChars - 1 - (costs.get(taskId) ?? maxMetadataChars);
        if (remaining < 0)
          throw new TypeError('Background result metadata exceeds its input budget');
        const admitted = candidates.filter((id) => {
          if (id === taskId) return true;
          const cost = costs.get(id) ?? maxMetadataChars;
          if (cost > remaining) return false;
          remaining -= cost;
          return true;
        });
        candidates.splice(0, candidates.length, ...admitted);
      }
    }
    const claimedAt = new Date();
    const claimStamp = {
      kind,
      claimId,
      claimedAt,
      ...(batchId != null && { batchId }),
      ...(kind === 'manual' && requestedGenerationId != null
        ? { generationId: requestedGenerationId }
        : {}),
    };
    const claimFilter: QueryFilter<IMessage> = {
      user: userId,
      conversationId,
      messageId: resolvedMessageId,
      ...(kind === 'manual' && allowUnfinished ? {} : { unfinished: { $ne: true } }),
      content: {
        $elemMatch: {
          type: 'tool_call',
          'tool_call.backgroundTask.taskId': taskId,
          'tool_call.backgroundTask.status': { $in: ['completed', 'error'] },
          ...(kind === 'wakeup' ? { 'tool_call.backgroundTask.completionWakeup': true } : {}),
          ...(replaying
            ? {
                'tool_call.backgroundTask.resultClaim.kind': kind,
                'tool_call.backgroundTask.resultClaim.claimId': claimId,
                'tool_call.backgroundTask.resultClaim.batchId': batchId ?? null,
              }
            : /** Missing OR stored null: the in-memory claimable scan, the
               * claim arrayFilters, and the settle stamp all treat a null
               * claim as unclaimed, and the subfield-preserving settle write
               * keeps a persisted null a whole-object rewrite used to drop.
               * `$exists: false` here would strand such a part as terminal
               * but permanently unclaimable. */
              { 'tool_call.backgroundTask.resultClaim': null }),
        },
      },
      ...(agentId != null
        ? {
            $expr: {
              $anyElementTrue: {
                $map: {
                  input: { $ifNull: ['$content', []] },
                  as: 'candidate',
                  in: {
                    $and: [
                      { $eq: ['$$candidate.tool_call.backgroundTask.taskId', taskId] },
                      {
                        $in: [
                          {
                            $ifNull: [
                              {
                                $ifNull: ['$$candidate.agentId', '$$candidate.tool_call.agentId'],
                              },
                              null,
                            ],
                          },
                          [null, agentId],
                        ],
                      },
                    ],
                  },
                },
              },
            },
          }
        : {}),
    };
    const updated = replaying
      ? await Message.findOne(claimFilter).select({ content: 1 }).lean<IMessage | null>()
      : await Message.findOneAndUpdate(
          claimFilter,
          /** Stamps the claim onto every part this pass admitted. The filtered
           * positional operator selects those parts by predicate, so the write
           * touches only them instead of re-emitting the whole content array, and
           * needs no read-modify-write. Amazon DocumentDB rejects the
           * aggregation-pipeline form this replaces. */
          { $set: { 'content.$[part].tool_call.backgroundTask.resultClaim': claimStamp } },
          {
            returnDocument: 'after',
            projection: { content: 1 },
            arrayFilters: [
              {
                'part.type': 'tool_call',
                'part.tool_call.backgroundTask.taskId': { $in: candidates },
                'part.tool_call.backgroundTask.status': { $in: ['completed', 'error'] },
                ...(kind === 'wakeup'
                  ? { 'part.tool_call.backgroundTask.completionWakeup': true }
                  : {}),
                $and: [
                  {
                    'part.tool_call.backgroundTask.resultClaim': null,
                  },
                  ...(agentId == null ? [] : [agentOwnershipFilter('part.', agentId)]),
                ],
              },
            ],
          },
        ).lean<IMessage | null>();
    if (updated == null) {
      return { status: 'not_ready' };
    }
    const results = parseBackgroundToolResults(updated, { kind, claimId, batchId });
    const competingClaim = readBackgroundToolResultClaim(updated, taskId);
    return results.some((result) => result.taskId === taskId)
      ? { status: 'acquired', results, ...recoveredSource }
      : {
          status: 'claimed',
          ...(competingClaim == null ? {} : { claim: competingClaim }),
          ...recoveredSource,
        };
  }

  /** Manual ownership is committed only after receipt arbitration completes. */
  async function confirmBackgroundToolResultClaim(
    input: Parameters<MessageMethods['confirmBackgroundToolResultClaim']>[0],
  ): Promise<boolean> {
    const Message = mongoose.models.Message as Model<IMessage>;
    const identity = {
      'tool_call.backgroundTask.taskId': input.taskId,
      'tool_call.backgroundTask.resultClaim.kind': 'manual',
      'tool_call.backgroundTask.resultClaim.claimId': input.claimId,
    };
    try {
      const confirmed = await Message.updateOne(
        {
          user: input.userId,
          conversationId: input.conversationId,
          messageId: input.messageId,
          content: { $elemMatch: identity },
        },
        {
          $set: { 'content.$[part].tool_call.backgroundTask.resultClaim.receiptReconciled': true },
        },
        {
          arrayFilters: [
            {
              'part.tool_call.backgroundTask.taskId': input.taskId,
              'part.tool_call.backgroundTask.resultClaim.kind': 'manual',
              'part.tool_call.backgroundTask.resultClaim.claimId': input.claimId,
            },
          ],
        },
      );
      return confirmed.matchedCount === 1;
    } catch (error) {
      // A lost write reply is not an uncommitted handoff. Read only the exact
      // manual claim, never manufacture success from another claimant.
      const committed = await Message.exists({
        user: input.userId,
        conversationId: input.conversationId,
        messageId: input.messageId,
        content: {
          $elemMatch: {
            ...identity,
            'tool_call.backgroundTask.resultClaim.receiptReconciled': true,
          },
        },
      });
      if (committed != null) return true;
      throw error;
    }
  }

  async function releaseBackgroundToolResultClaims({
    userId,
    conversationId,
    messageId,
    taskIds,
    allowMissingMessage,
    onlyIfUnreconciled,
    kind,
    claimId,
    batchId,
  }: Parameters<MessageMethods['releaseBackgroundToolResultClaims']>[0]): Promise<boolean> {
    if (onlyIfUnreconciled === true && kind !== 'manual')
      throw new TypeError('Unreconciled rollback requires a manual claim');
    if (taskIds?.length === 0) {
      return true;
    }
    const Message = mongoose.models.Message as Model<IMessage>;
    /** Drops the claim stamp from every content part this claimant owns. The
     * filtered positional operator addresses those parts by predicate in one
     * atomic write, so no read-modify-write and no rewrite of untouched parts;
     * Amazon DocumentDB rejects the aggregation-pipeline form this replaces.
     * The filter requires a `content` array because the filtered positional
     * operator errors on a row without one, where the old pipeline's
     * `$ifNull` no-op'd — a legacy row with no array simply has no claims. */
    const updated = await Message.findOneAndUpdate(
      { user: userId, conversationId, messageId, content: { $type: 'array' } },
      { $unset: { 'content.$[part].tool_call.backgroundTask.resultClaim': 1 } },
      {
        returnDocument: 'after',
        projection: { content: 1 },
        arrayFilters: [
          {
            'part.tool_call.backgroundTask.resultClaim.kind': kind,
            'part.tool_call.backgroundTask.resultClaim.claimId': claimId,
            'part.tool_call.backgroundTask.resultClaim.batchId': batchId ?? null,
            ...(onlyIfUnreconciled === true && {
              'part.tool_call.backgroundTask.resultClaim.receiptReconciled': { $ne: true },
            }),
            ...(taskIds == null
              ? {}
              : { 'part.tool_call.backgroundTask.taskId': { $in: taskIds } }),
          },
        ],
      },
    ).lean<IMessage | null>();
    if (updated == null) {
      const arraylessRow = await Message.exists({
        user: userId,
        conversationId,
        messageId,
        content: { $not: { $type: 'array' } },
      });
      if (arraylessRow != null) return true;
      return (
        allowMissingMessage === true &&
        (await Message.exists({ user: userId, conversationId, messageId })) == null
      );
    }
    const remaining = parseBackgroundToolResults(updated, { kind, claimId, batchId });
    return taskIds == null
      ? remaining.length === 0
      : !remaining.some((result) => taskIds.includes(result.taskId));
  }

  async function setMessageContextAnchor({
    user,
    messageId,
    anchor,
  }: {
    user: string;
    messageId: string;
    anchor: IContextEntry[];
  }): Promise<boolean> {
    const Message = mongoose.models.Message as Model<IMessage>;
    /** Server-written once per segment, not a turn write: no schedule claim or generation fence. */
    const result = await Message.updateOne(
      { messageId, user, contextAnchor: { $exists: false } },
      { $set: { contextAnchor: anchor } },
      { timestamps: false },
    );
    if (result.modifiedCount === 1) {
      return true;
    }
    return (await Message.exists({ messageId, user, contextAnchor: { $exists: true } })) != null;
  }

  /**
   * Saves why a paused reply ended when no run is left to record it, as one more error part.
   * It leaves a reply that finished or was written again after `endedAt`, and one that already
   * ends with this reason: an edited rerun carries an older one along, ahead of its own parts.
   * The write holds only while nothing was appended since the read, so any number of servers
   * may try.
   */
  async function appendPausedMessageError({
    user,
    conversationId,
    messageId,
    error,
    endedAt,
  }: {
    user: string;
    conversationId: string;
    messageId: string;
    error: string;
    endedAt: Date;
  }): Promise<boolean> {
    const Message = mongoose.models.Message as Model<IMessage>;
    const paused = {
      messageId,
      conversationId,
      user,
      unfinished: true,
      updatedAt: { $lte: endedAt },
    };
    const reply = await Message.findOne(paused).select('content').lean();
    if (!reply) {
      return false;
    }
    const content = (reply.content ?? []) as Array<Record<string, unknown> | null>;
    const last = content[content.length - 1];
    if (last?.type === ContentTypes.ERROR && last[ContentTypes.ERROR] === error) {
      return false;
    }
    const result = await Message.updateOne(
      { ...paused, [`content.${content.length}`]: { $exists: false } },
      { $push: { content: { type: ContentTypes.ERROR, [ContentTypes.ERROR]: error } } },
    );
    return result.modifiedCount === 1;
  }

  async function addPluginNotes({
    notes,
    ...message
  }: Parameters<MessageMethods['addPluginNotes']>[0]): Promise<boolean> {
    const Message = mongoose.models.Message as Model<IMessage>;
    const result = await Message.updateOne(
      { ...message, isCreatedByUser: true },
      { $push: { pluginContext: { $each: [...notes] } } },
    );
    return result.matchedCount === 1;
  }

  async function findStartNotes(user: string, conversationId: string): Promise<PluginNote[]> {
    const Message = mongoose.models.Message as Model<IMessage>;
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const [stored, chat] = await Promise.all([
      Message.findOne(
        { user, conversationId, 'pluginContext.isStart': true },
        { _id: 0, pluginContext: 1 },
      ).lean(),
      /** The message is missing where the first turn failed, or was not stored. */
      Conversation.findOne({ user, conversationId })
        .select('startNotes -_id')
        .lean<Pick<IConversation, 'startNotes'>>(),
    ]);
    const notes = stored?.pluginContext?.filter((note) => note.isStart === true);
    return notes ?? chat?.startNotes ?? [];
  }

  /**
   * Updates a message and returns sanitized fields.
   */
  async function updateMessage(
    userId: string,
    message: { messageId: string; [key: string]: unknown },
    metadata?: { context?: string; editPublishedTurn?: boolean },
  ) {
    const claim = fixedScheduleClaim(deps);
    try {
      const { messageId, ...update } = message;
      delete update.trashAware;
      deleteProviderItemsFields(update);
      const splitUpdateContent = splitProviderItems(update.content);
      if (splitUpdateContent != null) {
        update.content = splitUpdateContent.content;
      }
      stripChatReceipt(update);
      delete update.checkpointReservation;
      delete update.playgroundEdge;
      delete update.playgroundSequence;
      delete update.playgroundTurn;
      delete update.playgroundOrigin;
      delete update.snapshotOwner;
      delete update.privateText;
      delete update.privacyRevision;
      delete update.privateTextTokens;
      stripContextFields(update);
      const protectedFields = [
        'text',
        'content',
        'isCreatedByUser',
        'sender',
        'parentMessageId',
        'isUserSubmitted',
        'userSubmittedPaths',
        'userSubmittedMessageFieldPaths',
      ];
      const changesHistory = protectedFields.some((field) =>
        Object.prototype.hasOwnProperty.call(update, field),
      );
      const Message = mongoose.models.Message as Model<IMessage>;
      const fence = getGenerationWrites();
      const scoped = fence?.user === userId ? fence : undefined;
      const reserved = scoped
        ? await createGenerationFenceStorage(mongoose).reserveMessage(
            scoped,
            scoped.epoch,
            messageId,
          )
        : undefined;
      if (reserved === null) throw new Error('Message not found or user not authorized.');
      const target = reserved?.id;
      const identity = {
        messageId,
        user: userId,
        ...(target &&
          scoped && {
            _id: target,
            conversationId: scoped.conversationId,
            generationWriteEpoch: scoped.epoch,
          }),
      };
      const changesRetention =
        Object.prototype.hasOwnProperty.call(update, 'expiredAt') ||
        Object.prototype.hasOwnProperty.call(update, 'isTemporary');
      const stored =
        claim && (changesHistory || changesRetention)
          ? await Message.findOne(identity)
              .select('conversationId')
              .lean<Pick<IMessage, 'conversationId'>>()
          : null;
      if (claim && (changesHistory || changesRetention) && !stored) {
        throw new Error('Message not found or user not authorized.');
      }
      const updatedMessage = await writeMessage(
        {
          ...identity,
          ...(stored && { conversationId: stored.conversationId }),
          ...(changesHistory &&
            (metadata?.editPublishedTurn
              ? { playgroundTurn: null }
              : { playgroundOrigin: { $ne: true } })),
        },
        update,
        {
          upsert: false,
          claimWrite:
            stored && claim
              ? () =>
                  claim(
                    { user: userId, conversationId: stored.conversationId },
                    {
                      retention: changesRetention,
                      session: deps.saveSession,
                    },
                  )
              : undefined,
          unsetPrivateText: Object.prototype.hasOwnProperty.call(update, 'text'),
        },
      );

      if (!updatedMessage) {
        throw new Error('Message not found or user not authorized.');
      }

      return {
        messageId: updatedMessage.messageId,
        conversationId: updatedMessage.conversationId,
        parentMessageId: updatedMessage.parentMessageId,
        sender: updatedMessage.sender,
        text: updatedMessage.text,
        isCreatedByUser: updatedMessage.isCreatedByUser,
        isUserSubmitted: updatedMessage.isUserSubmitted,
        userSubmittedPaths: updatedMessage.userSubmittedPaths,
        userSubmittedMessageFieldPaths: updatedMessage.userSubmittedMessageFieldPaths,
        tokenCount: updatedMessage.tokenCount,
        feedback: updatedMessage.feedback,
        endpoint: updatedMessage.endpoint,
        isTemporary: isTemporaryMessage(updatedMessage),
        langfuseSampled: updatedMessage.langfuseSampled,
        langfuseDestinationIds: updatedMessage.langfuseDestinationIds,
        langfuseRunId: updatedMessage.langfuseRunId,
        ...(metadata?.context === 'updateFeedback' && {
          expiredAt: updatedMessage.expiredAt,
          langfuseCentralTraceExportEnabled: updatedMessage.langfuseCentralTraceExportEnabled,
        }),
      };
    } catch (err) {
      logger.error('Error updating message:', err);
      if (metadata?.context) {
        logger.info(`---\`updateMessage\` context: ${metadata.context}`);
      }
      throw err;
    }
  }

  /**
   * Atomically records one bounded parent-to-child control receipt on the
   * durable task input. Terminal receipt states are monotonic, and accepted
   * receipts are retained ahead of older terminal history when the bound fills.
   */
  async function recordSubagentTaskControlReceipt({
    userId,
    conversationId,
    taskId,
    tenantId,
    receipt,
  }: {
    userId: string;
    conversationId: string;
    taskId: string;
    tenantId?: string;
    receipt: NonNullable<NonNullable<IMessage['subagentTask']>['controlReceipts']>[number];
  }): Promise<boolean | 'unchanged' | 'conflict'> {
    const validActions = new Set(['steer', 'queue', 'interrupt', 'cancel', 'cancel_message']);
    const validStatuses = new Set(['reserved', 'accepted', 'applied', 'rejected', 'failed']);
    if (
      userId.length === 0 ||
      conversationId.length === 0 ||
      conversationId.length > 256 ||
      taskId.length === 0 ||
      taskId.length > 256 ||
      receipt.invocationId.length === 0 ||
      receipt.invocationId.length > 128 ||
      receipt.fingerprint.length === 0 ||
      receipt.fingerprint.length > 128 ||
      !validActions.has(receipt.action) ||
      !validStatuses.has(receipt.status) ||
      (receipt.controlId != null && receipt.controlId.length > 256) ||
      (receipt.message != null && receipt.message.length > MAX_SUBAGENT_CONTROL_MESSAGE_LENGTH) ||
      !Number.isFinite(receipt.createdAt.getTime()) ||
      !Number.isFinite(receipt.updatedAt.getTime())
    ) {
      throw new TypeError('Invalid subagent task control receipt');
    }
    const Message = mongoose.models.Message as Model<IMessage>;
    const recordsTerminalRejection =
      receipt.status === 'rejected' && receipt.reason === 'task_not_running';
    const identity: QueryFilter<IMessage> = {
      user: userId,
      conversationId,
      ...(tenantId == null ? { tenantId: { $exists: false } } : { tenantId }),
      messageId: `${taskId}:user`,
      /** A genuinely new command can arrive after its task settles or its final
       * lease expires. Persist that authoritative rejection for retries; every
       * command that could still be applied remains fenced to a running task. */
      ...(recordsTerminalRejection
        ? { 'subagentTask.status': { $in: ['running', 'completed', 'error', 'cancelled'] } }
        : { 'subagentTask.status': 'running' }),
    };
    /** Amazon DocumentDB does not support aggregation-pipeline updates. Use a
     * bounded optimistic compare-and-swap: the read is small, the write uses
     * only plain operators, and concurrent writers retry rather than overwrite. */
    for (let attempt = 0; attempt < MAX_SUBAGENT_CONTROL_RECEIPT_CAS_ATTEMPTS; attempt += 1) {
      const currentMessage = await Message.findOne(identity)
        .select({ 'subagentTask.controlReceipts': 1, _id: 0 })
        .lean<Pick<IMessage, 'subagentTask'> | null>();
      if (currentMessage == null) return false;
      const current = currentMessage.subagentTask?.controlReceipts ?? [];
      const retained = retainSubagentControlReceipts(current, receipt);
      if (retained.status === 'conflict') return 'conflict';
      if (retained.status === 'unchanged') return 'unchanged';
      if (retained.status === 'capacity') return false;
      const next = retained.receipts;
      const currentFilter =
        currentMessage.subagentTask?.controlReceipts == null
          ? { 'subagentTask.controlReceipts': { $exists: false } }
          : { 'subagentTask.controlReceipts': current };
      const updated = await Message.findOneAndUpdate(
        { ...identity, ...currentFilter },
        { $set: { 'subagentTask.controlReceipts': next } },
        { returnDocument: 'before', projection: { messageId: 1 } },
      ).lean<{ messageId: string } | null>();
      if (updated != null) return true;
    }
    throw new Error('Subagent control receipt write contention exceeded its retry bound.');
  }

  /** Reads one bounded authoritative receipt by its exact durable task identity.
   * The stored projection is already capped, and no task/runtime metadata leaves
   * this method. Authorization remains part of the Mongo identity. */
  async function getSubagentTaskControlReceipt({
    userId,
    conversationId,
    taskId,
    invocationId,
    tenantId,
    activeOnly = false,
  }: {
    userId: string;
    conversationId: string;
    taskId: string;
    invocationId: string;
    tenantId?: string;
    activeOnly?: boolean;
  }): Promise<StoredSubagentControlReceipt | null> {
    if (
      userId.length === 0 ||
      conversationId.length === 0 ||
      conversationId.length > 256 ||
      taskId.length === 0 ||
      taskId.length > 256 ||
      invocationId.length === 0 ||
      invocationId.length > 128
    ) {
      throw new TypeError('Invalid subagent task control receipt identity');
    }
    const Message = mongoose.models.Message as Model<IMessage>;
    const input = await Message.findOne({
      ...(activeOnly ? activeExpirationFilter<IMessage>() : {}),
      user: userId,
      conversationId,
      ...(tenantId == null ? { tenantId: { $exists: false } } : { tenantId }),
      messageId: `${taskId}:user`,
      'subagentTask.controlReceipts.invocationId': invocationId,
    })
      .select({ 'subagentTask.controlReceipts': 1, _id: 0 })
      .lean<Pick<IMessage, 'subagentTask'> | null>();
    const receipt = input?.subagentTask?.controlReceipts?.find(
      (candidate) => candidate.invocationId === invocationId,
    );
    /** Reservations are a server-private at-most-once fence, not proof that a
     * control was applied. Public HTTP callers retry through the owning store. */
    return receipt?.status === 'reserved' ? null : (receipt ?? null);
  }

  /** Resolves one authoritative receipt after its live owner disappears. The
   * child conversation must still belong to the caller's parent thread, so a
   * task id learned in another chat cannot cross orchestration scopes. */
  async function getSubagentTaskControlReplay({
    userId,
    parentConversationId,
    taskId,
    invocationId,
    tenantId,
  }: {
    userId: string;
    parentConversationId: string;
    taskId: string;
    invocationId: string;
    tenantId?: string;
  }): Promise<{
    receipt: StoredSubagentControlReceipt;
    task: {
      taskId: string;
      threadId: string;
      subagentType: string;
      status: 'running' | 'completed' | 'error' | 'cancelled';
      resultAvailable: boolean;
      resultClaimed: boolean;
      pendingControls: number;
      createdAt: Date;
      updatedAt: Date;
    };
  } | null> {
    if (
      userId.length === 0 ||
      parentConversationId.length === 0 ||
      parentConversationId.length > 256 ||
      taskId.length === 0 ||
      taskId.length > 256 ||
      invocationId.length === 0 ||
      invocationId.length > 128
    ) {
      throw new TypeError('Invalid subagent task control replay identity');
    }
    const Message = mongoose.models.Message as Model<IMessage>;
    const input = await Message.findOne({
      user: userId,
      ...(tenantId == null ? { tenantId: { $exists: false } } : { tenantId }),
      messageId: `${taskId}:user`,
      'subagentTask.controlReceipts.invocationId': invocationId,
    })
      .select({
        conversationId: 1,
        createdAt: 1,
        updatedAt: 1,
        'subagentTask.status': 1,
        'subagentTask.controlReceipts': 1,
        _id: 0,
      })
      .lean<Pick<IMessage, 'conversationId' | 'createdAt' | 'updatedAt' | 'subagentTask'> | null>();
    const receipt = input?.subagentTask?.controlReceipts?.find(
      (candidate) => candidate.invocationId === invocationId,
    );
    const status = input?.subagentTask?.status;
    if (
      input == null ||
      receipt == null ||
      status == null ||
      input.createdAt == null ||
      input.updatedAt == null
    ) {
      return null;
    }
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const conversationQuery = Conversation.findOne({
      user: userId,
      conversationId: input.conversationId,
      ...(tenantId == null ? { tenantId: { $exists: false } } : { tenantId }),
      'subagentThread.parentConversationId': parentConversationId,
      ...activeExpirationFilter<IConversation>(),
    })
      .select({ 'subagentThread.subagentType': 1, _id: 0 })
      .lean<Pick<IConversation, 'subagentThread'> | null>();
    const terminalQuery = Message.findOne({
      user: userId,
      conversationId: input.conversationId,
      ...(tenantId == null ? { tenantId: { $exists: false } } : { tenantId }),
      messageId: `${taskId}:assistant`,
      'subagentTask.status': { $in: ['completed', 'error', 'cancelled'] },
    })
      .select({ updatedAt: 1, 'subagentTask.status': 1, 'subagentTask.resultClaim': 1, _id: 0 })
      .lean<Pick<IMessage, 'updatedAt' | 'subagentTask'> | null>();
    const [conversation, terminal] = await Promise.all([conversationQuery, terminalQuery]);
    const subagentType = conversation?.subagentThread?.subagentType;
    if (subagentType == null || subagentType === '') return null;
    /** A committed cancel receipt is itself the authoritative cancellation
     * boundary. The terminal row is written asynchronously and may not exist if
     * the owner exits between those two durable commits. */
    const replayStatus =
      terminal?.subagentTask?.status ??
      (receipt.action === 'cancel' && receipt.status === 'applied' ? 'cancelled' : status);
    return {
      receipt,
      task: {
        taskId,
        threadId: input.conversationId,
        subagentType,
        status: replayStatus,
        resultAvailable: terminal != null,
        resultClaimed: terminal?.subagentTask?.resultClaim != null,
        pendingControls:
          input.subagentTask?.controlReceipts?.filter(
            (candidate) => candidate.status === 'accepted',
          ).length ?? 0,
        createdAt: input.createdAt,
        updatedAt:
          terminal?.updatedAt ??
          (receipt.action === 'cancel' && receipt.status === 'applied'
            ? receipt.updatedAt
            : input.updatedAt),
      },
    };
  }

  /** Atomically assigns one durable terminal child result to either its
   * explicit poller or one idempotent automatic wakeup delivery. */
  async function claimSubagentTaskResult({
    userId,
    conversationId,
    taskId,
    kind,
    claimId,
  }: {
    userId: string;
    conversationId: string;
    taskId: string;
    kind: 'manual' | 'wakeup';
    claimId: string;
  }): Promise<SubagentTaskResultClaim> {
    if (
      taskId.length === 0 ||
      taskId.length > 256 ||
      conversationId.length === 0 ||
      conversationId.length > 256 ||
      (kind !== 'manual' && kind !== 'wakeup') ||
      claimId.length === 0 ||
      claimId.length > 128
    ) {
      throw new TypeError('Invalid subagent task result claim');
    }
    const Message = mongoose.models.Message as Model<IMessage>;
    const messageId = `${taskId}:assistant`;
    const terminal = ['completed', 'error', 'cancelled'] as const;
    const claim = {
      kind,
      claimId,
      claimedAt: new Date(),
    };
    const claimable = {
      $or: [
        { 'subagentTask.resultClaim': { $exists: false } },
        {
          'subagentTask.resultClaim.kind': kind,
          'subagentTask.resultClaim.claimId': claimId,
        },
        ...(kind === 'manual'
          ? [
              {
                'subagentTask.resultClaim.kind': { $exists: false },
                'subagentTask.resultClaim.claimId': claimId,
              },
            ]
          : []),
      ],
    };
    const projection = {
      messageId: 1,
      conversationId: 1,
      parentMessageId: 1,
      sender: 1,
      text: 1,
      error: 1,
      createdAt: 1,
      updatedAt: 1,
      subagentTask: 1,
    };
    const acquired = await Message.findOneAndUpdate(
      {
        user: userId,
        conversationId,
        messageId,
        'subagentTask.status': { $in: terminal },
        ...claimable,
      },
      { $set: { 'subagentTask.resultClaim': claim } },
      { returnDocument: 'after', projection },
    ).lean<IMessage | null>();
    if (acquired != null) {
      return { status: 'acquired', message: acquired };
    }
    const existing = await Message.findOne({
      user: userId,
      conversationId,
      messageId,
      'subagentTask.status': { $in: terminal },
    })
      .select(projection)
      .lean<IMessage | null>();
    return existing == null ? { status: 'not_found' } : { status: 'claimed', message: existing };
  }

  /** Releases only the exact consumer assignment. This is used when a
   * pre-admission automatic continuation is definitively rejected, allowing a
   * later manual poll (or the same delivery retry) to claim the durable result. */
  async function releaseSubagentTaskResultClaim({
    userId,
    conversationId,
    taskId,
    kind,
    claimId,
  }: {
    userId: string;
    conversationId: string;
    taskId: string;
    kind: 'manual' | 'wakeup';
    claimId: string;
  }): Promise<boolean> {
    if (
      taskId.length === 0 ||
      taskId.length > 256 ||
      conversationId.length === 0 ||
      conversationId.length > 256 ||
      (kind !== 'manual' && kind !== 'wakeup') ||
      claimId.length === 0 ||
      claimId.length > 128
    ) {
      throw new TypeError('Invalid subagent task result claim release');
    }
    const Message = mongoose.models.Message as Model<IMessage>;
    const result = await Message.updateOne(
      {
        user: userId,
        conversationId,
        messageId: `${taskId}:assistant`,
        'subagentTask.resultClaim.kind': kind,
        'subagentTask.resultClaim.claimId': claimId,
      },
      { $unset: { 'subagentTask.resultClaim': 1 } },
    );
    return result.modifiedCount === 1;
  }

  /** The response ID may change after an early disconnect. Match the writing generation
   * and the exact version it saved, even when cleanup has only the conversation ID. */
  const settleCompactionSnapshot: MessageMethods['settleCompactionSnapshot'] = async (
    job,
    finalize,
  ) => {
    const Message = mongoose.models.Message as Model<IMessage>;
    const identity = {
      user: job.userId,
      conversationId: job.conversationId,
      ...(job.messageId && { messageId: job.messageId }),
      tenantId: job.tenantId ?? null,
      unfinished: true,
      isCreatedByUser: false,
      'snapshotOwner.streamId': job.streamId,
      'snapshotOwner.createdAt': job.createdAt,
      $expr: { $eq: ['$__v', '$snapshotOwner.version'] },
    };
    const rows = await Message.find(identity).select('_id __v content').lean();
    let settled = false;
    for (const row of rows) {
      const result = await Message.updateOne(
        { ...identity, _id: row._id, __v: row.__v },
        {
          $set: { content: finalize(row.content ?? []), unfinished: false, error: true },
          $unset: { snapshotOwner: 1 },
          $inc: { __v: 1 },
        },
      );
      settled ||= result.modifiedCount === 1;
    }
    return settled;
  };

  function redactCheckpoint(row: IMessage) {
    if (row.summary) row.hasCheckpointSummary = true;
    delete row.summary;
  }

  /**
   * Retrieves messages from the database.
   */
  async function getMessages(
    filter: QueryFilter<IMessage>,
    select?: string,
    options: MessageQueryOptions = {},
    witness?: RowWitness,
  ) {
    try {
      const Message = mongoose.models.Message as Model<IMessage>;
      const query = Message.find(filter);
      const history = select === CLIENT_MESSAGE_SELECT;
      const projection = markerProjection(
        history ? select?.replace('-summary ', '') : select,
        witness,
      );
      if (projection) query.select(projection);
      if (options.sort !== false) {
        query.sort(options.sort ?? { createdAt: 1 });
      }
      if (options.limit != null && options.limit > 0) {
        query.limit(options.limit);
      } else {
        /* A full history read materializes every row anyway; the driver's default first batch
           of 101 only adds a getMore round trip to longer chats. Batches still cap at 16 MB. */
        query.batchSize(HISTORY_BATCH_SIZE);
      }

      const rows = await hideTrashedMessageFiles(
        mongoose,
        await query.lean<IMessage[]>(),
        typeof filter.user === 'string' ? filter.user : undefined,
      );
      if (witness) for (const row of rows) observe(row, witness);
      if (history) rows.forEach(redactCheckpoint);
      return rows;
    } catch (err) {
      logger.error('Error getting messages:', err);
      throw err;
    }
  }

  /**
   * Reads the fixed public child-thread projection and truncates text inside
   * MongoDB so oversized persisted messages are never materialized by the API.
   */
  async function getMessagesForSubagentThreadView(input: {
    user: string;
    conversationId: string;
    tenantId?: string;
    selectedTaskId?: string;
    beforeMessageId?: string;
    limit: number;
    textCodePointLimit: number;
  }): Promise<SubagentThreadViewMessageRecord[]> {
    try {
      const Message = mongoose.models.Message as Model<IMessage>;
      const transcriptJsonBytes = {
        $strLenBytes: {
          $convert: {
            input: '$subagentTranscript.messagesJson',
            to: 'string',
            onError: '',
            onNull: '',
          },
        },
      };
      const transcriptIsString = {
        $eq: [{ $type: '$subagentTranscript.messagesJson' }, 'string'],
      };
      const activityProjectionJsonBytes = {
        $strLenBytes: {
          $convert: {
            input: '$subagentActivityProjection.activityJson',
            to: 'string',
            onError: '',
            onNull: '',
          },
        },
      };
      const activityProjectionIsString = {
        $eq: [{ $type: '$subagentActivityProjection.activityJson' }, 'string'],
      };
      const activityProjectionAvailable = {
        $and: [
          { $in: ['$subagentActivityProjection.version', [1, 2]] },
          {
            $eq: ['$messageId', { $concat: ['$subagentActivityProjection.taskId', ':assistant'] }],
          },
          '$_subagentActivityProjectionSourceIsString',
          {
            $lte: [
              '$_subagentActivityProjectionSourceBytes',
              SUBAGENT_ACTIVITY_PROJECTION_SOURCE_BYTE_LIMIT,
            ],
          },
        ],
      };
      const transcriptAvailable = {
        $and: [
          '$_subagentTranscriptSourceIsString',
          { $eq: ['$messageId', { $concat: ['$subagentTranscript.taskId', ':assistant'] }] },
          {
            $lte: ['$_subagentTranscriptSourceBytes', SUBAGENT_TRANSCRIPT_SOURCE_BYTE_LIMIT],
          },
        ],
      };
      // Legacy reprojection is optional: retain the usable projection until the
      // API validates the current input boundary against the bounded transcript.
      const legacySteeringTranscriptAvailable = {
        $and: [
          { $eq: ['$subagentActivityProjection.version', 1] },
          {
            $cond: [
              transcriptAvailable,
              {
                $gte: [
                  { $indexOfBytes: ['$subagentTranscript.messagesJson', '"source":"steer"'] },
                  0,
                ],
              },
              false,
            ],
          },
        ],
      };
      const boundedString = (path: string, codePointLimit: number) => ({
        $substrCP: [
          {
            $cond: [{ $eq: [{ $type: path }, 'string'] }, path, ''],
          },
          0,
          codePointLimit,
        ],
      });
      const stringProjectionTruncated = (path: string, codePointLimit: number) => ({
        $gt: [
          {
            $strLenCP: {
              $cond: [{ $eq: [{ $type: path }, 'string'] }, path, ''],
            },
          },
          codePointLimit,
        ],
      });
      const boundedStringArray = (path: string) => ({
        $map: {
          input: {
            $slice: [
              { $cond: [{ $isArray: path }, path, []] },
              SUBAGENT_MESSAGE_ACTIVITY_LABEL_IDS_LIMIT,
            ],
          },
          as: 'value',
          in: boundedString('$$value', SUBAGENT_MESSAGE_ACTIVITY_ID_CODE_POINT_LIMIT),
        },
      });
      const boundedControlReceipt = {
        invocationId: boundedString(
          '$$receipt.invocationId',
          SUBAGENT_VIEW_CONTROL_STRING_CODE_POINT_LIMIT,
        ),
        controlId: {
          $cond: [
            { $eq: [{ $type: '$$receipt.controlId' }, 'string'] },
            boundedString('$$receipt.controlId', SUBAGENT_VIEW_CONTROL_STRING_CODE_POINT_LIMIT),
            null,
          ],
        },
        action: '$$receipt.action',
        status: '$$receipt.status',
        createdAt: '$$receipt.createdAt',
        updatedAt: '$$receipt.updatedAt',
        boundary: '$$receipt.boundary',
        reason: {
          $cond: [
            { $eq: [{ $type: '$$receipt.reason' }, 'string'] },
            boundedString('$$receipt.reason', SUBAGENT_VIEW_CONTROL_STRING_CODE_POINT_LIMIT),
            null,
          ],
        },
        message: {
          $cond: [
            { $eq: [{ $type: '$$receipt.message' }, 'string'] },
            boundedString('$$receipt.message', MAX_SUBAGENT_CONTROL_MESSAGE_LENGTH),
            null,
          ],
        },
        messageTruncated: {
          $or: [
            { $eq: ['$$receipt.messageTruncated', true] },
            stringProjectionTruncated('$$receipt.message', MAX_SUBAGENT_CONTROL_MESSAGE_LENGTH),
          ],
        },
      };
      const boundedSubagentTask = {
        $cond: [
          { $eq: [{ $type: '$subagentTask' }, 'object'] },
          {
            status: '$subagentTask.status',
            controlReceipts: {
              $let: {
                vars: {
                  visible: {
                    $filter: {
                      input: {
                        $cond: [
                          { $isArray: '$subagentTask.controlReceipts' },
                          '$subagentTask.controlReceipts',
                          [],
                        ],
                      },
                      as: 'receipt',
                      cond: { $ne: ['$$receipt.status', 'reserved'] },
                    },
                  },
                },
                in: {
                  $let: {
                    vars: {
                      accepted: {
                        $slice: [
                          {
                            $filter: {
                              input: '$$visible',
                              as: 'receipt',
                              cond: { $eq: ['$$receipt.status', 'accepted'] },
                            },
                          },
                          SUBAGENT_VIEW_CONTROL_RECEIPT_LIMIT,
                        ],
                      },
                      terminal: {
                        $filter: {
                          input: '$$visible',
                          as: 'receipt',
                          cond: { $ne: ['$$receipt.status', 'accepted'] },
                        },
                      },
                    },
                    in: {
                      $map: {
                        input: {
                          $concatArrays: [
                            '$$accepted',
                            {
                              $let: {
                                vars: {
                                  allowance: {
                                    $subtract: [
                                      SUBAGENT_VIEW_CONTROL_RECEIPT_LIMIT,
                                      { $size: '$$accepted' },
                                    ],
                                  },
                                },
                                in: {
                                  $cond: [
                                    { $gt: ['$$allowance', 0] },
                                    { $slice: ['$$terminal', { $multiply: [-1, '$$allowance'] }] },
                                    [],
                                  ],
                                },
                              },
                            },
                          ],
                        },
                        as: 'receipt',
                        in: boundedControlReceipt,
                      },
                    },
                  },
                },
              },
            },
            controlReceiptsProjectionTruncated: {
              $gt: [
                {
                  $size: {
                    $filter: {
                      input: {
                        $cond: [
                          { $isArray: '$subagentTask.controlReceipts' },
                          '$subagentTask.controlReceipts',
                          [],
                        ],
                      },
                      as: 'receipt',
                      cond: { $ne: ['$$receipt.status', 'reserved'] },
                    },
                  },
                },
                SUBAGENT_VIEW_CONTROL_RECEIPT_LIMIT,
              ],
            },
          },
          null,
        ],
      };
      /** Mixed-typed content metadata must be type-gated before projection, or a
       *  malformed part could tunnel arbitrarily large values past the byte cap
       *  through a passthrough field. `$type`-based checks stay DocumentDB-safe. */
      const boundedNumber = (path: string) => ({
        $cond: [{ $in: [{ $type: path }, ['int', 'long', 'double', 'decimal']] }, path, null],
      });
      const boundedBoolean = (path: string) => ({
        $cond: [{ $eq: [{ $type: path }, 'bool'] }, path, null],
      });
      const boundedEnum = (path: string, allowed: string[]) => ({
        $cond: [{ $in: [path, allowed] }, path, null],
      });
      /** Estimated serialized bytes for one already-clipped activity item; the
       *  constants cover the non-string JSON envelope per item type. This is a
       *  BSON-transfer budget: `$strLenBytes` measures exactly what MongoDB
       *  ships to the API. JSON escaping can expand strings after transfer,
       *  which the API bounds precisely — `boundActivity` in
       *  `packages/api/src/agents/activity.ts` re-fits the same array to 64KB
       *  of `JSON.stringify` output before anything reaches a response. */
      const activityItemBytes = (item: string) => ({
        $switch: {
          branches: [
            {
              case: { $eq: [`${item}.type`, 'writing'] },
              then: { $add: [{ $strLenBytes: `${item}.text` }, 64] },
            },
            {
              case: { $eq: [`${item}.type`, 'activity_label'] },
              then: {
                $add: [
                  { $strLenBytes: `${item}.label` },
                  {
                    $reduce: {
                      input: {
                        $concatArrays: [
                          {
                            $cond: [{ $isArray: `${item}.toolCallIds` }, `${item}.toolCallIds`, []],
                          },
                          { $cond: [{ $isArray: `${item}.agentIds` }, `${item}.agentIds`, []] },
                        ],
                      },
                      initialValue: 0,
                      in: { $add: ['$$value', { $strLenBytes: '$$this' }, 8] },
                    },
                  },
                  512,
                ],
              },
            },
            {
              case: { $eq: [`${item}.type`, 'tool'] },
              then: {
                $add: [
                  { $strLenBytes: `${item}.input` },
                  { $strLenBytes: `${item}.output` },
                  { $strLenBytes: `${item}.name` },
                  { $strLenBytes: `${item}.toolCallId` },
                  192,
                ],
              },
            },
          ],
          default: 32,
        },
      });
      /** Newest-first fit into the aggregate budget, so raising per-item limits
       *  cannot multiply into megabytes per row before the API's own trims run. */
      const budgetedActivity = (clipped: Record<string, unknown>) => ({
        $reverseArray: {
          $let: {
            vars: {
              fitted: {
                $reduce: {
                  input: { $reverseArray: clipped },
                  initialValue: { items: [] as never[], bytes: 0, done: false },
                  in: {
                    $let: {
                      vars: { size: activityItemBytes('$$this') },
                      in: {
                        $cond: [
                          {
                            $or: [
                              '$$value.done',
                              {
                                $gt: [
                                  { $add: ['$$value.bytes', '$$size'] },
                                  SUBAGENT_MESSAGE_ACTIVITY_TOTAL_BYTE_LIMIT,
                                ],
                              },
                            ],
                          },
                          /* The retained timeline must be a contiguous newest
                             suffix: once one entry does not fit, older entries
                             are not allowed to fill the gap around it. */
                          { items: '$$value.items', bytes: '$$value.bytes', done: true },
                          {
                            items: { $concatArrays: ['$$value.items', ['$$this']] },
                            bytes: { $add: ['$$value.bytes', '$$size'] },
                            done: false,
                          },
                        ],
                      },
                    },
                  },
                },
              },
            },
            in: '$$fitted.items',
          },
        },
      });
      const activityBytesOverBudget = (clipped: Record<string, unknown>) => ({
        $gt: [
          {
            $reduce: {
              input: clipped,
              initialValue: 0,
              in: { $add: ['$$value', activityItemBytes('$$this')] },
            },
          },
          SUBAGENT_MESSAGE_ACTIVITY_TOTAL_BYTE_LIMIT,
        ],
      });
      const clippedActivityContent = {
        $filter: {
          input: {
            $map: {
              input: {
                $slice: [
                  { $cond: [{ $isArray: '$content' }, '$content', []] },
                  -SUBAGENT_MESSAGE_ACTIVITY_ITEM_LIMIT,
                ],
              },
              as: 'part',
              in: {
                $switch: {
                  branches: [
                    {
                      case: { $eq: ['$$part.type', 'text'] },
                      then: {
                        type: 'writing',
                        text: boundedString(
                          '$$part.text',
                          SUBAGENT_MESSAGE_ACTIVITY_TEXT_CODE_POINT_LIMIT,
                        ),
                        textTruncated: stringProjectionTruncated(
                          '$$part.text',
                          SUBAGENT_MESSAGE_ACTIVITY_TEXT_CODE_POINT_LIMIT,
                        ),
                      },
                    },
                    {
                      case: { $in: ['$$part.type', ['think', 'reasoning']] },
                      then: { type: 'reasoning' },
                    },
                    {
                      case: { $eq: ['$$part.type', 'activity_label'] },
                      then: {
                        type: 'activity_label',
                        label: boundedString(
                          '$$part.activity_label',
                          SUBAGENT_MESSAGE_ACTIVITY_LABEL_CODE_POINT_LIMIT,
                        ),
                        labelType: boundedEnum('$$part.activity_label_type', ['phase']),
                        toolCallIds: boundedStringArray('$$part.tool_call_ids'),
                        activityStartIndex: boundedNumber('$$part.activity_start_index'),
                        activityEndIndex: boundedNumber('$$part.activity_end_index'),
                        activityCount: boundedNumber('$$part.activity_count'),
                        agentIds: boundedStringArray('$$part.agent_ids'),
                        status: boundedEnum('$$part.status', ['ok', 'partial', 'failed']),
                        pending: boundedBoolean('$$part.pending'),
                        labelTruncated: {
                          $or: [
                            stringProjectionTruncated(
                              '$$part.activity_label',
                              SUBAGENT_MESSAGE_ACTIVITY_LABEL_CODE_POINT_LIMIT,
                            ),
                            {
                              $gt: [
                                {
                                  $size: {
                                    $cond: [
                                      { $isArray: '$$part.tool_call_ids' },
                                      '$$part.tool_call_ids',
                                      [],
                                    ],
                                  },
                                },
                                SUBAGENT_MESSAGE_ACTIVITY_LABEL_IDS_LIMIT,
                              ],
                            },
                            {
                              $gt: [
                                {
                                  $size: {
                                    $cond: [
                                      { $isArray: '$$part.agent_ids' },
                                      '$$part.agent_ids',
                                      [],
                                    ],
                                  },
                                },
                                SUBAGENT_MESSAGE_ACTIVITY_LABEL_IDS_LIMIT,
                              ],
                            },
                          ],
                        },
                      },
                    },
                    {
                      case: { $eq: ['$$part.type', 'tool_call'] },
                      then: {
                        type: 'tool',
                        toolCallId: boundedString(
                          '$$part.tool_call.id',
                          SUBAGENT_MESSAGE_ACTIVITY_ID_CODE_POINT_LIMIT,
                        ),
                        name: boundedString(
                          '$$part.tool_call.name',
                          SUBAGENT_MESSAGE_ACTIVITY_ID_CODE_POINT_LIMIT,
                        ),
                        input: boundedString(
                          '$$part.tool_call.args',
                          SUBAGENT_MESSAGE_ACTIVITY_TOOL_INPUT_CODE_POINT_LIMIT,
                        ),
                        output: boundedString(
                          '$$part.tool_call.output',
                          SUBAGENT_MESSAGE_ACTIVITY_TOOL_OUTPUT_CODE_POINT_LIMIT,
                        ),
                        progress: boundedNumber('$$part.tool_call.progress'),
                        runStepStatus: boundedEnum('$$part.tool_call.runStepStatus', [
                          'running',
                          'completed',
                          'failed',
                          'cancelled',
                        ]),
                        inputValidationError: boundedBoolean(
                          '$$part.tool_call.inputValidationError',
                        ),
                        inputTruncated: stringProjectionTruncated(
                          '$$part.tool_call.args',
                          SUBAGENT_MESSAGE_ACTIVITY_TOOL_INPUT_CODE_POINT_LIMIT,
                        ),
                        outputTruncated: stringProjectionTruncated(
                          '$$part.tool_call.output',
                          SUBAGENT_MESSAGE_ACTIVITY_TOOL_OUTPUT_CODE_POINT_LIMIT,
                        ),
                      },
                    },
                  ],
                  default: null,
                },
              },
            },
          },
          as: 'activity',
          cond: { $ne: ['$$activity', null] },
        },
      };
      const boundedActivityContent = budgetedActivity(clippedActivityContent);
      type ActivitySourceProjection = WithNullSentinels<
        Pick<
          SubagentThreadViewMessageRecord,
          | 'messageId'
          | 'subagentTranscript'
          | 'subagentActivityProjectionJson'
          | 'subagentActivityProjectionTruncated'
        >,
        | 'subagentTranscript'
        | 'subagentActivityProjectionJson'
        | 'subagentActivityProjectionTruncated'
      >;
      const boundedMessageProjection = {
        _id: 0,
        messageId: 1,
        parentMessageId: 1,
        isCreatedByUser: 1,
        text: {
          $substrCP: [{ $ifNull: ['$text', ''] }, 0, input.textCodePointLimit],
        },
        textProjectionTruncated: {
          $gt: [{ $strLenCP: { $ifNull: ['$text', ''] } }, input.textCodePointLimit],
        },
        createdAt: 1,
        error: 1,
        unfinished: 1,
        contentRecoveryAvailable: {
          $and: [
            { $eq: [{ $ifNull: ['$subagentContent.version', 0] }, 1] },
            { $ne: [{ $ifNull: ['$subagentContent.deleted', false] }, true] },
          ],
        },
        subagentTranscriptProjectionTruncated: {
          $cond: [{ $ne: [{ $type: '$subagentTranscript.messagesJson' }, 'missing'] }, true, null],
        },
        subagentActivity: boundedActivityContent,
        subagentActivityProjectionTruncated: {
          $or: [
            {
              $gt: [
                {
                  $size: { $cond: [{ $isArray: '$content' }, '$content', []] },
                },
                SUBAGENT_MESSAGE_ACTIVITY_ITEM_LIMIT,
              ],
            },
            activityBytesOverBudget(clippedActivityContent),
          ],
        },
        subagentTask: boundedSubagentTask,
        subagentTriggerProjection: {
          $cond: [
            { $eq: ['$subagentTriggerProjection.version', 1] },
            {
              version: 1,
              eventType: boundedString(
                '$subagentTriggerProjection.eventType',
                SUBAGENT_MESSAGE_ACTIVITY_ID_CODE_POINT_LIMIT,
              ),
              sourceType: boundedString(
                '$subagentTriggerProjection.sourceType',
                SUBAGENT_MESSAGE_ACTIVITY_ID_CODE_POINT_LIMIT,
              ),
              occurredAt: '$subagentTriggerProjection.occurredAt',
              expectedActionToolName: {
                $cond: [
                  {
                    $eq: [{ $type: '$subagentTriggerProjection.expectedActionToolName' }, 'string'],
                  },
                  boundedString(
                    '$subagentTriggerProjection.expectedActionToolName',
                    SUBAGENT_MESSAGE_ACTIVITY_ID_CODE_POINT_LIMIT,
                  ),
                  null,
                ],
              },
            },
            null,
          ],
        },
      };
      const sourceMetadataProjection = {
        _subagentTranscriptSourceBytes: transcriptJsonBytes,
        _subagentTranscriptSourceIsString: transcriptIsString,
        _subagentActivityProjectionSourceBytes: activityProjectionJsonBytes,
        _subagentActivityProjectionSourceIsString: activityProjectionIsString,
      };
      const activitySourcePayload = {
        subagentActivityProjectionJson: {
          $cond: [activityProjectionAvailable, '$subagentActivityProjection.activityJson', null],
        },
        subagentActivityProjectionTruncated: {
          $cond: [activityProjectionAvailable, '$subagentActivityProjection.truncated', null],
        },
        subagentTranscript: {
          $cond: [
            {
              $and: [
                transcriptAvailable,
                {
                  $or: [
                    { $eq: [activityProjectionAvailable, false] },
                    legacySteeringTranscriptAvailable,
                  ],
                },
              ],
            },
            {
              taskId: '$subagentTranscript.taskId',
              mode: '$subagentTranscript.mode',
              messagesJson: '$subagentTranscript.messagesJson',
            },
            null,
          ],
        },
      };
      const activitySourceProjection = {
        _id: 0,
        messageId: 1,
        ...activitySourcePayload,
      };
      const baseMatch = {
        user: input.user,
        conversationId: input.conversationId,
        ...(input.tenantId == null
          ? { tenantId: { $exists: false } }
          : { tenantId: input.tenantId }),
      };
      const anchor =
        input.beforeMessageId == null
          ? null
          : await Message.findOne({ ...baseMatch, messageId: input.beforeMessageId })
              .select('_id createdAt')
              .lean<Pick<IMessage, '_id' | 'createdAt'>>();
      if (input.beforeMessageId != null && anchor == null) return [];
      const pageMatch =
        anchor == null
          ? baseMatch
          : {
              ...baseMatch,
              $or: [
                { createdAt: { $lt: anchor.createdAt } },
                { createdAt: anchor.createdAt, _id: { $lte: anchor._id } },
              ],
            };
      /** Keep rows as independent MongoDB results. A `$facet` would combine the
       * complete page into one BSON document and could exceed MongoDB's 16 MiB
       * document limit before the API applies its smaller public byte budget. */
      const messagesPromise = Message.aggregate<ProjectedSubagentThreadViewMessage>([
        { $match: pageMatch },
        { $sort: { createdAt: -1, _id: -1 } },
        { $limit: input.limit },
        { $project: boundedMessageProjection },
      ]);
      const recentSourcesPromise = Message.aggregate<ActivitySourceProjection>([
        { $match: pageMatch },
        { $sort: { createdAt: -1, _id: -1 } },
        { $limit: SUBAGENT_ACTIVITY_SOURCE_CANDIDATE_LIMIT },
        {
          $match: {
            ...(input.selectedTaskId == null
              ? {}
              : { messageId: { $ne: `${input.selectedTaskId}:assistant` } }),
            $or: [
              { 'subagentActivityProjection.activityJson': { $exists: true } },
              { 'subagentTranscript.messagesJson': { $exists: true } },
            ],
          },
        },
        { $addFields: sourceMetadataProjection },
        {
          $match: {
            $expr: {
              $or: [
                {
                  $and: [
                    activityProjectionAvailable,
                    {
                      $eq: [
                        '$messageId',
                        { $concat: ['$subagentActivityProjection.taskId', ':assistant'] },
                      ],
                    },
                  ],
                },
                {
                  $and: [
                    transcriptAvailable,
                    {
                      $eq: [
                        '$messageId',
                        { $concat: ['$subagentTranscript.taskId', ':assistant'] },
                      ],
                    },
                  ],
                },
              ],
            },
          },
        },
        { $limit: SUBAGENT_TRANSCRIPT_PAGE_LIMIT - (input.selectedTaskId == null ? 0 : 1) },
        { $project: activitySourceProjection },
      ]);
      /** One read replaces the unsupported `$facet` while keeping its guarantee:
       * the bounded message fields and the source payload for each selected row
       * come from the same document version, so a transcript persisted between
       * two separate reads can never yield a message without its source. Rows
       * stay independent results, so no combined document approaches the 16 MiB
       * limit the surrounding reads already avoid. Only operators Amazon
       * DocumentDB accepts are used. */
      const selectedProjectionPromise =
        input.selectedTaskId == null
          ? Promise.resolve({
              selectedMessages: [] as ProjectedSubagentThreadViewMessage[],
              selectedSources: [] as ActivitySourceProjection[],
            })
          : Message.aggregate<
              ProjectedSubagentThreadViewMessage & {
                _selectedSource: ActivitySourceProjection | null;
              }
            >([
              {
                $match: {
                  ...baseMatch,
                  messageId: {
                    $in: [`${input.selectedTaskId}:user`, `${input.selectedTaskId}:assistant`],
                  },
                },
              },
              { $limit: 2 },
              { $addFields: sourceMetadataProjection },
              {
                $project: {
                  ...boundedMessageProjection,
                  _selectedSource: {
                    $cond: [
                      {
                        $and: [
                          { $eq: ['$messageId', `${input.selectedTaskId}:assistant`] },
                          {
                            $or: [
                              {
                                $and: [
                                  {
                                    $eq: [
                                      '$subagentActivityProjection.taskId',
                                      input.selectedTaskId,
                                    ],
                                  },
                                  activityProjectionAvailable,
                                ],
                              },
                              {
                                $and: [
                                  { $eq: ['$subagentTranscript.taskId', input.selectedTaskId] },
                                  transcriptAvailable,
                                ],
                              },
                            ],
                          },
                        ],
                      },
                      { messageId: '$messageId', ...activitySourcePayload },
                      null,
                    ],
                  },
                },
              },
            ]).then((rows) => {
              const selectedSources: ActivitySourceProjection[] = [];
              const selectedMessages = rows.map(({ _selectedSource, ...message }) => {
                if (_selectedSource != null) {
                  selectedSources.push(_selectedSource);
                }
                return message;
              });
              return { selectedMessages, selectedSources };
            });
      const [messages, recentSources, selectedProjection] = await Promise.all([
        messagesPromise,
        recentSourcesPromise,
        selectedProjectionPromise,
      ]);
      const sourcesByMessageId = new Map(
        [...selectedProjection.selectedSources, ...recentSources].map((record) => [
          record.messageId,
          record,
        ]),
      );
      /** The page rows come from an independent concurrent read; for the
       * selected task, the single-snapshot pair is authoritative — a page
       * duplicate can predate the source read and claim a transcript that
       * `selectedSources` does not carry. Replace duplicates in place (keeping
       * page order) instead of discarding the snapshot version. */
      const selectedByMessageId = new Map(
        selectedProjection.selectedMessages.map((message) => [message.messageId, message]),
      );
      for (let index = 0; index < messages.length; index += 1) {
        const snapshot = selectedByMessageId.get(messages[index].messageId);
        if (snapshot != null) {
          messages[index] = snapshot;
          selectedByMessageId.delete(snapshot.messageId);
        }
      }
      for (const message of selectedByMessageId.values()) {
        messages.push(message);
      }
      const view = messages.map((row) => {
        const message = pruneProjectedThreadViewMessage(row);
        const source = sourcesByMessageId.get(message.messageId);
        if (source == null) return message;
        const projected = { ...message };
        if (source.subagentActivityProjectionJson != null) {
          delete projected.subagentTranscriptProjectionTruncated;
          return {
            ...projected,
            subagentActivityProjectionJson: source.subagentActivityProjectionJson,
            ...(source.subagentTranscript == null
              ? {}
              : { subagentTranscript: source.subagentTranscript }),
            ...(source.subagentActivityProjectionTruncated === true
              ? { subagentActivityProjectionTruncated: true }
              : {}),
          };
        }
        if (source.subagentTranscript == null) return message;
        delete projected.subagentTranscriptProjectionTruncated;
        return { ...projected, subagentTranscript: source.subagentTranscript };
      });
      /** An aggregation runs no query hooks. */
      shortenStoredErrors(view);
      return view;
    } catch (err) {
      logger.error('Error getting bounded subagent thread messages:', err);
      throw err;
    }
  }

  /** Returns newest bounded task outcomes for every selected child in two
   * constant-size batch reads. The first read guarantees one latest task per
   * child; the second caps recent source rows before any grouping accumulator.
   * This avoids both N+1 reads and newer top-N accumulators that DocumentDB 5
   * does not support. */
  async function listSubagentTasksForThreads(input: {
    user: string;
    conversationIds: string[];
    tenantId?: string;
    limitPerThread: number;
  }): Promise<ParentSubagentTaskRecord[]> {
    if (input.conversationIds.length === 0) {
      return [];
    }
    const Message = mongoose.models.Message as Model<IMessage>;
    const match = {
      user: input.user,
      conversationId: { $in: input.conversationIds },
      ...(input.tenantId == null ? { tenantId: { $exists: false } } : { tenantId: input.tenantId }),
      messageId: { $regex: /:(user|assistant)$/ },
    };
    const taskProjection = {
      messageId: '$messageId',
      createdAt: '$createdAt',
      occurrenceId: '$_id',
      statusDerived: {
        $eq: [{ $ifNull: ['$subagentTask.status', null] }, null],
      },
      status: {
        $ifNull: [
          '$subagentTask.status',
          {
            $cond: [
              { $regexMatch: { input: '$messageId', regex: /:assistant$/ } },
              {
                $cond: [
                  { $eq: ['$error', true] },
                  'error',
                  { $cond: [{ $eq: ['$unfinished', true] }, 'cancelled', 'completed'] },
                ],
              },
              'running',
            ],
          },
        ],
      },
    };
    const sourceLimit = Math.min(
      4096,
      Math.max(
        input.conversationIds.length,
        input.conversationIds.length * input.limitPerThread * 2,
      ),
    );
    type AggregateRecord = ParentSubagentTaskRecord & { sourceRows?: number };
    const compareOccurrenceIds = (left?: Types.ObjectId, right?: Types.ObjectId): number => {
      const leftValue = left?.toHexString() ?? '';
      const rightValue = right?.toHexString() ?? '';
      if (leftValue === rightValue) return 0;
      return leftValue > rightValue ? 1 : -1;
    };
    const taskTimestamp = (value: Date | undefined): number =>
      value == null ? Number.NEGATIVE_INFINITY : value.getTime();
    const [latestRecords, recentRecords] = await Promise.all([
      Message.aggregate<ParentSubagentTaskRecord>([
        { $match: match },
        { $sort: { conversationId: 1, createdAt: -1, _id: -1 } },
        { $group: { _id: '$conversationId', task: { $first: taskProjection } } },
        { $project: { _id: 0, conversationId: '$_id', tasks: ['$task'] } },
        { $sort: { conversationId: 1 } },
      ]),
      Message.aggregate<AggregateRecord>([
        { $match: match },
        { $sort: { createdAt: -1, _id: -1 } },
        { $limit: sourceLimit + 1 },
        {
          $addFields: {
            _subagentIsAssistant: { $regexMatch: { input: '$messageId', regex: /:assistant$/ } },
            _subagentTaskId: {
              $substrBytes: [
                '$messageId',
                0,
                {
                  $subtract: [
                    { $strLenBytes: '$messageId' },
                    {
                      $cond: [
                        { $regexMatch: { input: '$messageId', regex: /:assistant$/ } },
                        10,
                        5,
                      ],
                    },
                  ],
                },
              ],
            },
          },
        },
        {
          $sort: {
            conversationId: 1,
            _subagentTaskId: 1,
            _subagentIsAssistant: -1,
            createdAt: -1,
            _id: -1,
          },
        },
        {
          $group: {
            _id: { conversationId: '$conversationId', taskId: '$_subagentTaskId' },
            task: { $first: taskProjection },
            /** The brief's time; `$min` passes over the reply's null. */
            startedAt: { $min: { $cond: ['$_subagentIsAssistant', null, '$createdAt'] } },
            sourceRows: { $sum: 1 },
          },
        },
        { $addFields: { 'task.startedAt': '$startedAt' } },
        {
          $sort: {
            '_id.conversationId': 1,
            'task.createdAt': -1,
            'task.occurrenceId': -1,
            '_id.taskId': 1,
          },
        },
        {
          $group: {
            _id: '$_id.conversationId',
            tasks: { $push: '$task' },
            sourceRows: { $sum: '$sourceRows' },
          },
        },
        {
          $project: {
            _id: 0,
            conversationId: '$_id',
            tasks: { $slice: ['$tasks', input.limitPerThread] },
            sourceRows: 1,
          },
        },
        { $sort: { conversationId: 1 } },
      ]),
    ]);
    const sourceTruncated =
      recentRecords.reduce((total, record) => total + (record.sourceRows ?? 0), 0) > sourceLimit;
    type TaskRow = ParentSubagentTaskRecord['tasks'][number];
    /** A task read as its newest row alone knows its start only when that row is its brief. */
    const withStart = (task: TaskRow & { startedAt?: Date | null }): TaskRow => {
      const { startedAt, ...row } = task;
      const start = startedAt ?? (row.messageId.endsWith(':user') ? row.createdAt : undefined);
      return start == null ? row : { ...row, startedAt: start };
    };
    const earliest = (left?: Date, right?: Date): Date | undefined => {
      if (left == null || right == null) return left ?? right;
      return left <= right ? left : right;
    };
    for (const record of [...recentRecords, ...latestRecords]) {
      record.tasks = record.tasks.map(withStart);
    }
    const records = new Map<string, ParentSubagentTaskRecord>(
      recentRecords.map((record) => [
        record.conversationId,
        {
          conversationId: record.conversationId,
          tasks: record.tasks,
          ...(sourceTruncated ? { sourceTruncated: true } : {}),
        },
      ]),
    );
    for (const latest of latestRecords) {
      const current = records.get(latest.conversationId);
      if (current == null) {
        records.set(latest.conversationId, {
          ...latest,
          ...(sourceTruncated ? { sourceTruncated: true } : {}),
        });
        continue;
      }
      const candidates = [...current.tasks, ...latest.tasks];
      const tasksById = new Map<string, (typeof candidates)[number]>();
      for (const candidate of candidates) {
        const taskId = candidate.messageId.replace(/:(user|assistant)$/, '');
        const existing = tasksById.get(taskId);
        const candidateTime = taskTimestamp(candidate.createdAt);
        const existingTime = taskTimestamp(existing?.createdAt);
        const candidateIsAssistant = candidate.messageId.endsWith(':assistant');
        const existingIsAssistant = existing?.messageId.endsWith(':assistant') === true;
        const occurrenceDifference = compareOccurrenceIds(
          candidate.occurrenceId,
          existing?.occurrenceId,
        );
        const chosen =
          existing == null ||
          candidateTime > existingTime ||
          (candidateTime === existingTime && occurrenceDifference > 0) ||
          (candidateTime === existingTime &&
            occurrenceDifference === 0 &&
            candidateIsAssistant &&
            !existingIsAssistant)
            ? candidate
            : existing;
        /** Whichever read saw the brief knows the start, whichever row stands for the task. */
        const startedAt = earliest(existing?.startedAt, candidate.startedAt);
        tasksById.set(taskId, startedAt == null ? chosen : { ...chosen, startedAt });
      }
      current.tasks = [...tasksById.values()]
        .sort((left, right) => {
          const timeDifference = taskTimestamp(right.createdAt) - taskTimestamp(left.createdAt);
          if (timeDifference !== 0) return timeDifference;
          const occurrenceDifference = compareOccurrenceIds(right.occurrenceId, left.occurrenceId);
          if (occurrenceDifference !== 0) return occurrenceDifference;
          const assistantDifference =
            Number(right.messageId.endsWith(':assistant')) -
            Number(left.messageId.endsWith(':assistant'));
          if (assistantDifference !== 0) return assistantDifference;
          return left.messageId.localeCompare(right.messageId);
        })
        .slice(0, input.limitPerThread);
    }
    return [...records.values()].sort((left, right) =>
      left.conversationId.localeCompare(right.conversationId),
    );
  }

  async function getConversationTraceRefs({
    user,
    conversationId,
    tenantId,
    messageId,
    through,
    limit,
  }: {
    user: string;
    conversationId: string;
    tenantId?: string;
    messageId?: string;
    through?: { messageId: string; orderKey: string };
    limit?: number;
  }): Promise<ConversationTraceRefs> {
    try {
      const Message = mongoose.models.Message as Model<IMessage>;
      const scope = { user, conversationId, ...traceTenantScope(tenantId) };
      const anchor = through != null ? parseTraceOrderKey(through.orderKey) : undefined;
      const range =
        anchor != null
          ? {
              $or: [
                { createdAt: { $lt: anchor.createdAt } },
                {
                  createdAt: anchor.createdAt,
                  _id: { $lte: new mongoose.Types.ObjectId(anchor.id) },
                },
              ],
            }
          : {};
      const query = Message.find({
        ...scope,
        ...SERVER_AUTHORED_SAMPLED_RESPONSE,
        ...(messageId != null ? { messageId } : {}),
        ...range,
      }).select('_id messageId createdAt langfuseDestinationIds langfuseRunId');
      const bounded = limit != null;
      /** `_id` breaks ties between responses saved in the same millisecond, so every page
       *  request rebuilds the same turn order its cursor was positioned in. */
      const sorted = bounded
        ? query.sort({ createdAt: -1, _id: -1 }).limit(limit)
        : query.sort({ createdAt: 1, _id: 1 });
      const [first, rows] = await Promise.all([
        Message.findOne(scope)
          .select('createdAt -_id')
          .sort({ createdAt: 1 })
          .lean<Pick<IMessage, 'createdAt'>>(),
        through != null && anchor == null
          ? []
          : sorted.lean<
              Array<
                Pick<
                  IMessage,
                  'messageId' | 'createdAt' | 'langfuseDestinationIds' | 'langfuseRunId'
                > & { _id: Types.ObjectId }
              >
            >(),
      ]);
      const sampled = bounded ? rows.reverse() : rows;
      /** A position that no longer names its response (deleted, or never issued) resumes nothing. */
      if (through != null && sampled[sampled.length - 1]?.messageId !== through.messageId) {
        return { firstMessageAt: first?.createdAt, sampledMessages: [] };
      }
      return {
        firstMessageAt: first?.createdAt,
        sampledMessages: sampled
          .filter((message) => typeof message.messageId === 'string')
          .map(({ _id, messageId: id, createdAt, langfuseDestinationIds, langfuseRunId }) => ({
            messageId: id,
            ...(createdAt != null ? { createdAt, orderKey: traceOrderKey(createdAt, _id) } : {}),
            ...(Array.isArray(langfuseDestinationIds) ? { langfuseDestinationIds } : {}),
            ...(typeof langfuseRunId === 'string' && langfuseRunId.length > 0
              ? { langfuseRunId }
              : {}),
          })),
      };
    } catch (err) {
      logger.error('Error getting conversation trace references:', err);
      throw err;
    }
  }

  async function hasSampledTraceMessage({
    user,
    conversationId,
    tenantId,
    destinationIds,
  }: {
    user: string;
    conversationId: string;
    tenantId?: string;
    destinationIds: string[];
  }): Promise<boolean> {
    try {
      const Message = mongoose.models.Message as Model<IMessage>;
      const match = await Message.findOne({
        user,
        conversationId,
        ...traceTenantScope(tenantId),
        ...SERVER_AUTHORED_SAMPLED_RESPONSE,
        $or: [
          { langfuseDestinationIds: null },
          { langfuseDestinationIds: { $in: destinationIds } },
        ],
      })
        .select('_id')
        .lean();
      return match != null;
    } catch (err) {
      logger.error('Error checking for a sampled trace message:', err);
      throw err;
    }
  }

  /**
   * Every message of a conversation, on every branch, reduced to the fields a parent-chain walk
   * reads. One small read answers which level a branch last ran at and which rows a later history
   * read can skip; the walks themselves are in memory.
   */
  async function getBranchLinks(
    {
      user,
      conversationId,
    }: {
      user: string;
      conversationId: string;
    },
    witness?: RowWitness,
  ): Promise<BranchLinkRow[]> {
    const Message = mongoose.models.Message as Model<IMessage>;
    const rows = await Message.find({ user, conversationId })
      .select(
        markerProjection(
          '-_id messageId parentMessageId isCreatedByUser reasoningOverride',
          witness,
        )!,
      )
      .lean<BranchLinkRow[]>();
    if (witness) rows.forEach((row) => observe(row, witness));
    return rows;
  }

  /**
   * Retrieves a single message from the database.
   */
  async function getMessage(
    { user, messageId }: { user: string; messageId: string },
    witness?: RowWitness,
  ) {
    try {
      const Message = mongoose.models.Message as Model<IMessage>;
      const query = Message.findOne({ user, messageId });
      const projection = markerProjection(undefined, witness);
      if (projection) query.select(projection);
      const row = await query.lean<IMessage>();
      if (row && witness) observe(row, witness);
      return row;
    } catch (err) {
      logger.error('Error getting message:', err);
      throw err;
    }
  }

  async function getRunAnswer({
    user,
    conversationId,
    from,
    to,
  }: {
    user: string;
    conversationId: string;
    from?: Date;
    to?: Date;
  }): Promise<Pick<IMessage, 'text' | 'content'> | null> {
    const Message = mongoose.models.Message as Model<IMessage>;
    const createdAt = {
      ...(from != null && { $gte: from }),
      ...(to != null && { $lte: to }),
    };
    return Message.findOne(
      {
        conversationId,
        user,
        isCreatedByUser: false,
        ...(Object.keys(createdAt).length > 0 && { createdAt }),
      },
      { text: 1, content: 1 },
    )
      .sort({ createdAt: -1 })
      .lean<Pick<IMessage, 'text' | 'content'>>();
  }

  async function findKeyAnswer({
    user,
    keyId,
    id,
  }: {
    user: string;
    keyId: string;
    id: string;
  }): Promise<Pick<IMessage, 'messageId' | 'conversationId'> | null> {
    const Message = mongoose.models.Message as Model<IMessage>;
    const received = [
      { 'metadata.responseReceipt.keyId': keyId },
      { 'chatCompletionReceipt.keyId': keyId },
    ];
    return Message.findOne(
      {
        $or: [
          { messageId: id, user, isCreatedByUser: false, $or: received },
          { conversationId: id, user, isCreatedByUser: false, $or: received },
        ],
      },
      { _id: 0, messageId: 1, conversationId: 1 },
    )
      .sort({ createdAt: -1, _id: -1 })
      .lean<Pick<IMessage, 'messageId' | 'conversationId'>>();
  }

  /** Promote immediate children and revoke only the grants belonging to this message. */
  async function deleteMessage(
    input: { user: string; conversationId: string; messageId: string },
    fence?: () => Promise<void>,
    recovering = false,
  ): ReturnType<MessageMethods['deleteMessage']> {
    const { user, conversationId, messageId } = input;
    const Message = mongoose.models.Message as Model<IMessage>;
    const Share = mongoose.models.SharedLink;
    const scope = { user, conversationId };
    const Conversation = mongoose.models.Conversation;
    const [stored, conversation] = await Promise.all([
      Message.findOne(input)
        .select('parentMessageId endpoint files attachments content expiredAt')
        .lean(),
      Conversation.findOne(scope)
        .select(
          '+messageDeletionInProgress +playgroundPublication +playgroundReceipt expiredAt endpoint endpointType',
        )
        .lean<IConversation>(),
    ]);
    if (
      isRetiredEndpoint(conversation?.endpoint) ||
      isRetiredEndpoint(conversation?.endpointType) ||
      isRetiredEndpoint(stored?.endpoint)
    )
      return 'assistants_history_locked';
    const interrupted = conversation?.messageDeletionInProgress;
    if (!recovering && interrupted && interrupted !== messageId) {
      const reason = await deleteMessage({ ...scope, messageId: interrupted }, fence, true);
      if (reason && reason !== 'compaction_history_locked') return reason;
    }
    const release = (changed = true) =>
      Conversation.updateOne(
        { ...scope, messageDeletionInProgress: messageId },
        {
          ...(changed && {
            $set: { messageHistoryRevision: new mongoose.Types.ObjectId().toHexString() },
          }),
          $unset: { messageDeletionInProgress: 1 },
          $inc: { agentEventActorEpoch: 1 },
        },
        { timestamps: false },
      );
    const durable = [
      { 'agentEventActor.checkpoint': { $ne: null } },
      { 'agentEventActor.summary': { $ne: null } },
      {
        'agentEventActorSuspension.status': {
          $in: ['pending', 'claimed', 'pending_owned', 'claimed_owned'],
        },
      },
    ];
    const journal = deletionJournal(mongoose, scope);
    const entry = stored && !interrupted ? null : await journal.read(messageId);
    const row =
      stored ??
      (entry?.source && !entry.done ? { _id: entry.source, parentMessageId: entry.parent } : null);
    if (!row) {
      if (
        conversation?.playgroundPublication?.published &&
        conversation.playgroundReceipt?.messageId === messageId
      ) {
        return 'conversation_busy' as const;
      }
      if (interrupted === messageId) await release();
      return;
    }
    const parentMessageId =
      row.parentMessageId === messageId
        ? Constants.NO_PARENT
        : (row.parentMessageId ?? Constants.NO_PARENT);
    const expires = stored?.expiredAt ?? conversation?.expiredAt ?? entry?.expiredAt;
    if (expires) await journal.ensureExpiration();
    // Remove public grants before removing their source. A retry can still find the row.
    await fence?.();
    // New tree edits exclude holds; an interrupted edit can replay its existing claim.
    const claimed = await Conversation.updateOne(
      {
        ...scope,
        $nor: durable,
        playgroundPublication: null,
        $or: [
          { messageDeletionInProgress: messageId },
          { messageDeletionInProgress: null, ...noFixedScheduleHold },
        ],
      },
      { $set: { messageDeletionInProgress: messageId }, $inc: { agentEventActorEpoch: 1 } },
      { timestamps: false },
    );
    if (!claimed.matchedCount && (await Conversation.exists(scope))) {
      return (await Conversation.exists({ ...scope, $or: durable }))
        ? ('agent_history_locked' as const)
        : ('conversation_busy' as const);
    }
    // A publisher either committed before this update and appears in the checkpoint
    // scan, or its message-level compare-and-set can no longer match.
    await withoutMeiliIndexing(
      Message.updateMany(
        { 'checkpointReservation.scope': historyLeaseKey(user, conversationId) },
        { $unset: { checkpointReservation: 1 } },
        { timestamps: false },
      ),
    );
    const checkpoints = await Message.find({
      ...scope,
      $or: [{ summary: { $type: 'string', $ne: '' } }, { 'content.type': 'summary' }],
    })
      .select('messageId parentMessageId summary content')
      .lean();
    if (checkpoints.length) {
      const edges = await Message.find(scope).select('messageId parentMessageId').lean();
      if (coveredByCompaction([...edges, ...checkpoints]).has(messageId)) {
        await release(false);
        return 'compaction_history_locked' as const;
      }
    }
    // A republish can add turns outside a link's previous snapshot. Fence every
    // existing link before repairing only those that currently contain this turn.
    await Share.updateMany(scope, { $inc: { __v: 1 } }, { timestamps: false });
    const edge = await journal.resolve(messageId, parentMessageId);
    const parent = edge.deleted ? parentMessageId : (edge.parent ?? parentMessageId);
    await fence?.();
    await journal.mark(messageId, parent, row._id, expires);
    const retention = await Conversation.findOne(scope)
      .select('expiredAt +retentionDeadline')
      .lean<Pick<IConversation, 'expiredAt' | 'retentionDeadline'>>();
    const deadline = retention?.expiredAt ?? retention?.retentionDeadline;
    if (deadline && (!expires || deadline < expires)) await journal.expire(deadline);
    const targets = await Share.distinct('_id', { ...scope, targetMessageId: messageId });
    const removed = [...new Set([...(entry?.shares ?? []), ...targets.map(String)])];
    if (removed.length) {
      if (targets.length) await journal.rememberShares(messageId, targets.map(String));
      const acl = createAclEntryMethods(mongoose);
      await acl.deleteSharedLinkAclEntries(removed);
      await Share.deleteMany({ ...scope, targetMessageId: messageId, _id: { $in: targets } });
      await acl.deleteSharedLinkAclEntries(removed);
    }
    const children = await Message.distinct('_id', { ...scope, parentMessageId: messageId });
    const links = await Share.find({ ...scope, messages: { $in: [row._id, ...children] } })
      .select('messages targetMessageId fixedMessageSet publicParents')
      .lean();
    const linkedIds = new Set(links.flatMap((link) => link.messages.map(String)));
    const rows = linkedIds.size
      ? await Message.find({ ...scope, _id: { $in: [...linkedIds] } })
          .select('messageId parentMessageId files attachments content')
          .lean()
      : [];
    const byId = new Map(rows.map((item) => [String(item._id), item]));
    for (const link of links) {
      const ordered = (link.messages as { toString(): string }[]).flatMap((id) => {
        const item = byId.get(String(id));
        return item ? [item] : [];
      });
      const published = applySharedParents(ordered, link.publicParents);
      const visible =
        link.targetMessageId && !link.fixedMessageSet
          ? getMessagesUpToTarget(published, link.targetMessageId)
          : published;
      const surviving = visible.filter((item) => item.messageId !== messageId);
      const publicParent = published.find((item) => item.messageId === messageId)?.parentMessageId;
      const overrides = (link.publicParents ?? []).flatMap(
        (edge: { messageId: string; parentMessageId: string }) =>
          edge.messageId === messageId
            ? []
            : [
                {
                  messageId: edge.messageId,
                  parentMessageId:
                    edge.parentMessageId === messageId
                      ? (publicParent ?? parent)
                      : edge.parentMessageId,
                },
              ],
      );
      const publicParents =
        publicParent && publicParent !== parent
          ? retainSharedParents(
              overrides,
              surviving.flatMap((item) =>
                item.parentMessageId === messageId
                  ? [{ messageId: item.messageId, parentMessageId: publicParent }]
                  : [],
              ),
            )
          : overrides;
      const retained = [...sharedFileIds(surviving)];
      await fence?.();
      const changed = await Share.updateOne(
        {
          ...scope,
          _id: link._id,
          messages: link.messages,
          targetMessageId: link.targetMessageId ?? null,
        },
        {
          $inc: { __v: 1 },
          $set: {
            messages: surviving.map((item) => item._id),
            fixedMessageSet: true,
            ...((link.publicParents?.length || publicParents.length) && { publicParents }),
          },
          $pull: { fileSnapshots: { file_id: { $nin: retained } } },
        },
      );
      if (!changed.matchedCount && (await Share.exists({ ...scope, _id: link._id }))) {
        throw new Error('Shared link changed during deletion');
      }
    }
    await dropSharedMessage(mongoose, user, conversationId, row._id);
    const fileIds = stored ? [...sharedFileIds([stored])] : [];
    if (fileIds.length) {
      const refs = await Message.find({
        ...scope,
        messageId: { $ne: messageId },
        $or: [
          { 'files.file_id': { $in: fileIds } },
          { 'attachments.file_id': { $in: fileIds } },
          { 'content.files.file_id': { $in: fileIds } },
        ],
      })
        .select('files attachments content')
        .lean();
      const kept = sharedFileIds(refs);
      await mongoose.models.Conversation.updateOne(
        scope,
        { $pull: { file_ids: { $in: fileIds.filter((id) => !kept.has(id)) } } },
        { timestamps: false },
      );
    }
    await mongoose.models.Conversation.updateOne(
      scope,
      {
        $pull: { messages: row._id },
      },
      { timestamps: false },
    );
    await Message.updateMany(
      { ...scope, parentMessageId: messageId },
      { $set: { parentMessageId: parent } },
    );
    await fence?.();
    await deleteMessages(input);
    await release();
    await journal.finish(messageId);
  }

  async function deleteMessages(filter: QueryFilter<IMessage>) {
    try {
      const Message = mongoose.models.Message as Model<IMessage>;
      if (typeof filter.messageId === 'string' && !/:(user|assistant)$/.test(filter.messageId)) {
        return await Message.deleteMany(filter);
      }
      const wholeScope =
        typeof filter.user === 'string' &&
        Object.keys(filter).every((key) => ['user', 'conversationId', 'tenantId'].includes(key));
      const contentSources = wholeScope
        ? []
        : await Message.find({
            $and: [filter, { subagentContent: { $exists: true } }],
          })
            .select('user tenantId conversationId messageId')
            .lean<IMessage[]>();
      const SubagentContent = mongoose.models.SubagentContent as
        | Model<ISubagentContentChunk>
        | undefined;
      if (SubagentContent != null) {
        if (wholeScope) {
          await prepareSubagentContentDeletion(mongoose, filter);
        }
        const scopes = new Map<
          string,
          {
            user: string;
            conversationId: string;
            taskId: string;
            tenantId: string | { $exists: false };
          }
        >();
        for (const source of contentSources) {
          const taskId = source.messageId.replace(/:(user|assistant)$/, '');
          if (taskId === source.messageId) continue;
          scopes.set(`${source.tenantId ?? ''}:${source.user}:${source.conversationId}:${taskId}`, {
            user: source.user,
            conversationId: source.conversationId,
            taskId,
            tenantId: source.tenantId ?? { $exists: false },
          });
        }
        if (scopes.size > 0) {
          const contentScopes = [...scopes.values()];
          /** Revoke the task before cleanup, including appends already admitted.
           * Retain both markers until payload deletion succeeds so retries rediscover them. */
          await Message.updateMany(
            {
              $or: contentScopes.map(({ taskId, ...scope }) => ({
                ...scope,
                messageId: { $in: [`${taskId}:user`, `${taskId}:assistant`] },
              })),
            },
            { $set: { 'subagentContent.deleted': true } },
          );
          await SubagentContent.deleteMany({ $or: contentScopes });
        }
      }
      const removed = await Message.deleteMany(filter);
      if (wholeScope && typeof filter.user === 'string') {
        const value = filter.conversationId;
        if (
          value == null ||
          typeof value === 'string' ||
          (typeof value === 'object' && '$in' in value && Array.isArray(value.$in))
        ) {
          const tenant = typeof filter.tenantId === 'string' ? filter.tenantId : undefined;
          const scope = value as string | { $in: string[] } | undefined;
          await Promise.all([
            clearDeletionJournal(mongoose, filter.user, scope, tenant),
            clearGenerationFences(mongoose, filter.user, scope, tenant),
          ]);
        }
      }
      return removed;
    } catch (err) {
      logger.error('Error deleting messages:', err);
      throw err;
    }
  }

  /**
   * Retrieves paginated messages with custom sorting and cursor support.
   */
  async function getMessagesByCursor(
    filter: QueryFilter<IMessage>,
    options: {
      sortField?: string;
      sortOrder?: 1 | -1;
      limit?: number;
      cursor?: string | null;
      /** Projection for the page, e.g. `CLIENT_MESSAGE_SELECT` for client-facing reads. */
      select?: string;
      /**
       * The most stored bytes a page holds. Rows come off a database cursor in order and the
       * read stops before the row that would pass it, so a heavy conversation is never
       * materialized whole. A page always holds one row, however large that row is.
       */
      maxBytes?: number;
    } = {},
    witness?: RowWitness,
  ) {
    const Message = mongoose.models.Message as Model<IMessage>;
    const {
      sortField = 'createdAt',
      sortOrder = -1,
      limit = 25,
      cursor,
      select,
      maxBytes,
    } = options;
    const queryFilter: QueryFilter<IMessage> = { ...filter };
    const position = cursor ? parseMessageCursor(cursor) : null;
    if (position != null) {
      const op = sortOrder === 1 ? '$gt' : '$lt';
      const value =
        DATE_SORT_FIELDS.has(sortField) && position.value !== NULL_SORT_VALUE
          ? new Date(position.value)
          : position.value;
      const id = position.id == null ? undefined : new mongoose.Types.ObjectId(position.id);
      const after = buildCursorFilter(sortField, op, value, { value: position.value, id });
      queryFilter.$and = [...(queryFilter.$and ?? []), after];
    }
    const query = Message.find(queryFilter);
    /** The cursor needs `_id` and `sortField`, so exclusions of either are applied after it is read. */
    const history = select === CLIENT_MESSAGE_SELECT;
    const tokens = select
      ? select.split(/\s+/).filter((token) => token && !(history && token === '-summary'))
      : [];
    const omitId = tokens.includes('-_id');
    const selected = tokens.filter((token) => token !== '-_id');
    const isInclusion = selected.some((token) => !token.startsWith('+') && !token.startsWith('-'));
    let omitSortField = false;
    if (sortField !== '_id') {
      if (isInclusion) {
        if (!selected.includes(sortField) && !selected.includes(`+${sortField}`)) {
          selected.push(sortField);
          omitSortField = true;
        }
      } else if (selected.includes(`-${sortField}`)) {
        omitSortField = true;
      }
    }
    const effective =
      omitSortField && !isInclusion
        ? selected.filter((token) => token !== `-${sortField}`)
        : selected;
    if (effective.length > 0) {
      query.select(markerProjection(effective.join(' '), witness)!);
    } else if (witness) {
      query.select(markerProjection(undefined, witness)!);
    }
    /** `_id` makes the order total, so a page boundary inside a run of equal sort values is stable. */
    const ordered = query.sort({ [sortField]: sortOrder, _id: sortOrder }).limit(limit + 1);
    let messages: IMessage[];
    let more = false;
    if (maxBytes == null) {
      messages = await ordered.lean<IMessage[]>();
      if (witness) messages.forEach((row) => observe(row, witness));
      if (history) messages.forEach(redactCheckpoint);
      if (messages.length > limit) {
        messages.pop();
        more = true;
      }
    } else {
      messages = [];
      let bytes = 0;
      const rows = ordered.lean<IMessage[]>().cursor();
      try {
        for await (const row of rows) {
          if (witness) observe(row, witness);
          if (history) redactCheckpoint(row as IMessage);
          /** A cursor runs no query hooks. */
          shortenStoredErrors(row);
          const size = mongoose.mongo.BSON.calculateObjectSize(row);
          if (messages.length >= limit || (messages.length > 0 && bytes + size > maxBytes)) {
            more = true;
            break;
          }
          messages.push(row as IMessage);
          bytes += size;
        }
      } finally {
        await rows.close();
      }
    }

    let nextCursor: string | null = null;
    if (more) {
      const last = messages[messages.length - 1];
      nextCursor = formatMessageCursor(last[sortField as keyof IMessage], last._id);
    }
    if (omitId || omitSortField) {
      for (const message of messages) {
        if (omitId) {
          delete (message as { _id?: unknown })._id;
        }
        if (omitSortField) {
          delete (message as unknown as Record<string, unknown>)[sortField];
        }
      }
    }
    return {
      messages: await hideTrashedMessageFiles(
        mongoose,
        messages,
        typeof filter.user === 'string' ? filter.user : undefined,
      ),
      nextCursor,
    };
  }

  /**
   * Performs a MeiliSearch query on the Message collection.
   * Requires the meilisearch plugin to be registered on the Message model.
   */
  async function searchMessages(
    query: string,
    searchOptions: SearchParams,
    hydrate?: boolean,
  ): Promise<Awaited<ReturnType<SchemaWithMeiliMethods['meiliSearch']>>> {
    const Message = mongoose.models.Message as SchemaWithMeiliMethods;
    if (typeof Message.meiliSearch !== 'function') {
      throw new Error('MeiliSearch plugin not registered on Message model');
    }
    return Message.meiliSearch(query, searchOptions, hydrate);
  }

  async function getPersistedPrivateTextId(input: {
    userId: string;
    tenantId?: string;
    conversationId: string;
    messageId: string;
    privacyRevision: string;
    text: string;
  }): Promise<string | null> {
    if (
      !input.userId ||
      !input.messageId ||
      !input.privacyRevision ||
      !UUID_REGEX.test(input.conversationId)
    ) {
      return null;
    }
    const activeTenant = tenantStorage.getStore()?.tenantId;
    if (activeTenant != null && activeTenant !== input.tenantId) {
      return null;
    }
    const Message = mongoose.models.Message as Model<IMessage>;
    const stored = await Message.exists({
      user: input.userId,
      ...traceTenantScope(input.tenantId),
      conversationId: input.conversationId,
      messageId: input.messageId,
      text: input.text,
      privacyRevision: input.privacyRevision,
      privateText: { $exists: true },
      $or: [{ expiredAt: null }, { expiredAt: { $gt: new Date() } }],
    });
    return stored == null ? null : String(stored._id);
  }

  async function hasPersistedPrivateText(
    input: Parameters<MessageMethods['hasPersistedPrivateText']>[0],
  ): Promise<boolean> {
    return (await getPersistedPrivateTextId(input)) != null;
  }

  async function getPrivateMessageTexts(input: {
    userId: string;
    tenantId?: string;
    conversationId: string;
    messageIds: readonly string[];
  }): Promise<PrivateTextRead[]> {
    if (!input.userId || !UUID_REGEX.test(input.conversationId) || input.messageIds.length > 50) {
      throw new Error('Invalid private message read.');
    }
    const activeTenant = tenantStorage.getStore()?.tenantId;
    if (activeTenant != null && activeTenant !== input.tenantId) {
      return [];
    }
    const Message = mongoose.models.Message as Model<IMessage>;
    return Message.find({
      user: input.userId,
      ...traceTenantScope(input.tenantId),
      conversationId: input.conversationId,
      messageId: { $in: input.messageIds },
      isCreatedByUser: true,
      privateText: { $exists: true },
      $or: [{ expiredAt: null }, { expiredAt: { $gt: new Date() } }],
    })
      .select('messageId text privacyRevision +privateText')
      .limit(50)
      .lean<PrivateTextRead[]>();
  }

  function readHistory<T>(
    filter: QueryFilter<IMessage>,
    load: (witness?: RowWitness) => Promise<T>,
    options?: PublicationRead,
  ): Promise<T> {
    if (
      !deps.readPlaygroundHistory ||
      typeof filter.user !== 'string' ||
      typeof filter.conversationId !== 'string'
    )
      return load();
    return deps.readPlaygroundHistory(
      { user: filter.user, conversationId: filter.conversationId },
      load,
      options ?? {},
    );
  }

  async function setMessageFileExcluded(
    input: Parameters<MessageMethods['setMessageFileExcluded']>[0],
  ) {
    const Message = mongoose.models.Message as Model<IMessage>;
    const message = await Message.findOneAndUpdate(
      {
        user: input.userId,
        conversationId: input.conversationId,
        messageId: input.messageId,
        isCreatedByUser: true,
        'files.file_id': input.fileId,
        endpoint: { $not: /^\s*(?:azure)?assistants\s*$/i },
      },
      [
        {
          $set: {
            attachmentReplay: {
              $concatArrays: [
                {
                  $filter: {
                    input: { $ifNull: ['$attachmentReplay', []] },
                    as: 'decision',
                    cond: { $ne: ['$$decision.fileId', { $literal: input.fileId }] },
                  },
                },
                {
                  $literal: [
                    {
                      fileId: input.fileId,
                      excluded: input.excluded,
                      ...(!input.excluded && input.replayAfterMessageId
                        ? { replayAfterMessageId: input.replayAfterMessageId }
                        : {}),
                    },
                  ],
                },
              ],
            },
          },
        },
      ],
      {
        updatePipeline: true,
        returnDocument: 'after',
        projection: { messageId: 1, attachmentReplay: 1 },
      },
    ).lean();
    return message == null
      ? null
      : {
          messageId: message.messageId,
          fileId: input.fileId,
          excluded: input.excluded,
          attachmentReplay: message.attachmentReplay ?? [],
          ...(!input.excluded && input.replayAfterMessageId
            ? { replayAfterMessageId: input.replayAfterMessageId }
            : {}),
        };
  }

  return {
    setMessageFileExcluded,
    hasPersistedPrivateText,
    getPersistedPrivateTextId,
    getPrivateMessageTexts,
    saveMessage: createCheckpointWriter(mongoose, saveMessage, deps.saveSession),
    settleCompactionSnapshot,
    bulkSaveMessages,
    setMessageContextAnchor,
    appendPausedMessageError,
    addToolRating,
    acceptToolRating,
    updateToolCallResult,
    claimBackgroundToolResults,
    confirmBackgroundToolResultClaim,
    releaseBackgroundToolResultClaims,
    addPluginNotes,
    findStartNotes,
    updateMessage,
    recordSubagentTaskControlReceipt,
    getSubagentTaskControlReceipt,
    getSubagentTaskControlReplay,
    claimSubagentTaskResult,
    releaseSubagentTaskResultClaim,
    getMessages: (filter, select, options) =>
      readHistory(filter, (witness) => getMessages(filter, select, options, witness), options),
    getConversationTraceRefs,
    hasSampledTraceMessage,
    getMessagesForSubagentThreadView,
    listSubagentTasksForThreads,
    getMessage: (identity) =>
      deps.readPlaygroundMessage
        ? deps.readPlaygroundMessage(identity, (witness) => getMessage(identity, witness))
        : getMessage(identity),
    getRunAnswer,
    findKeyAnswer,
    getBranchLinks: (scope, options) =>
      readHistory(scope, (witness) => getBranchLinks(scope, witness), options),
    getMessagesByCursor: (filter, options) =>
      readHistory(filter, (witness) => getMessagesByCursor(filter, options, witness), options),
    searchMessages,
    deleteMessages,
    deleteMessage,
  };
}
