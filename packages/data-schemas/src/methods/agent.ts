import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  CacheKeys,
  matchesAgentFields,
  Constants,
  FileSources,
  EToolResources,
  isAgentToolResourceKey,
  PermissionBits,
  PrincipalType,
  ResourceType,
  SkillsScope,
  actionDelimiter,
  isActionTool,
  pruneSubagentReferences,
} from 'librechat-data-provider';
import type {
  AgentAbility,
  AgentPlugin,
  AgentSortOption,
  AgentToolResources,
} from 'librechat-data-provider';
import type {
  QueryFilter,
  QueryOptions,
  Model,
  PipelineStage,
  ProjectionType,
  Types,
} from 'mongoose';
import type { IAgent, IAclEntry, IMongoFile, IUser, ActionQuery, CacheStore } from '~/types';
import type { AuthorOrderRecord, AuthorOversizeRecord } from '~/utils/authorOrder';
import {
  AUTHOR_ORDER_MAX_IDS,
  authorOrderScopeKey,
  authorOversizeKey,
  isOrderFingerprint,
  orderFingerprint,
  holdAuthorOrder,
  findAuthorOrder,
  isAuthorOversize,
  indexOfPackedId,
  packIds,
  packedCount,
  slicePackedIds,
} from '~/utils/authorOrder';
import { evictAuthUserDocsForUsers, isAuthUserDocCacheEnabled } from '~/utils/eviction';
import { createSkillLease, releaseSkillActivations, untrackInstalls } from './installs';
import { withCodeEnvironmentReferences } from './codeEnvironment';
import { OWNER_ACL_PERMISSION_BIT_SUPERSETS } from './aclEntry';
import { tenantSafeBulkWrite } from '~/utils/tenantBulkWrite';
import { releaseAgentFavorites } from '~/utils/favorites';
import { isValidObjectIdString } from '~/utils/objectId';
import { holdFiles, holdScope } from './fileHolds';
import { createAgentModel } from '~/models/agent';
import { filterExistingSkillIds } from './skill';
import { createListingMethods } from './listing';
import { endWaitingRuns } from './waitingRuns';
import { purgeUsage } from './usageScope';
import { abilities } from './abilities';
import logger from '~/config/winston';

const { mcp_delimiter } = Constants;

/**
 * Fallback used for the `author` sort when an agent has neither a joined
 * user display name nor a denormalized `authorName`. U+10FFFF is the highest
 * valid Unicode code point, so this sentinel sorts after every real display
 * name — including ones starting with an emoji, whose leading UTF-8 byte is
 * otherwise higher than any ASCII sentinel like `'zzz_unknown'`.
 */
const AUTHOR_SORT_SENTINEL = String.fromCodePoint(0x10ffff);

/**
 * The aggregation-expression shapes the predicate helpers below build: a field path
 * (`'$$e.grantedAt'`), a literal, or a nested operator. Narrow on purpose — the
 * fragments these helpers hand to `$filter`/`$switch`/`$cond` are only correct in
 * these forms, and a wider `Record<string, unknown>` would let a misspelled operator
 * or a wrong-arity operand list through to the production pipeline.
 */
type AggregationOperand = string | number | null | AggregationExpression;

type AggregationExpression =
  | { $and: AggregationExpression[] }
  | { $or: AggregationExpression[] }
  | { $eq: [AggregationOperand, AggregationOperand] }
  | { $ne: [AggregationOperand, AggregationOperand] }
  | { $lt: [AggregationOperand, AggregationOperand] }
  | { $cond: [AggregationExpression, AggregationOperand, AggregationOperand] }
  | { $indexOfCP: [AggregationOperand, AggregationOperand] }
  | { $in: [AggregationOperand, number[]] }
  | { $type: AggregationOperand }
  | { $trim: { input: AggregationOperand } }
  | { $ifNull: [AggregationOperand, AggregationOperand] }
  | { $arrayElemAt: [AggregationOperand, AggregationOperand] };

/**
 * Picks the earlier of two ACL entry sub-documents by (`grantedAt`, `createdAt`, `_id`) —
 * the same tie-break `getFirstOwnerIdsByResource` applies via its `$sort`+`$group` pipeline
 * (`api/server/services/Agents/ownerContact.js`). Written as a manual `$lt`/`$eq` cascade,
 * not `$sortArray`+`$first`, because DocumentDB (this project's CI gate,
 * `documentdb.spec.ts`) rejects `$sortArray` outright.
 *
 * Every timestamp is read through `$ifNull` because an imported or legacy entry can omit
 * `grantedAt` or `createdAt` entirely. `$sort` reads a missing field as null, while a
 * missing field path in a comparison expression is `undefined`, which BSON orders below
 * null — so without this the cascade would rank an entry that omits the field ahead of one
 * that stores null, and an author page would name a different owner than every other list
 * order for the same stored ACL data.
 */
const aclOrderKey = (path: string): AggregationExpression => ({ $ifNull: [path, null] });

function earlierAclEntry(a: string, b: string): AggregationExpression {
  return {
    $or: [
      { $lt: [aclOrderKey(`${a}.grantedAt`), aclOrderKey(`${b}.grantedAt`)] },
      {
        $and: [
          { $eq: [aclOrderKey(`${a}.grantedAt`), aclOrderKey(`${b}.grantedAt`)] },
          {
            $or: [
              { $lt: [aclOrderKey(`${a}.createdAt`), aclOrderKey(`${b}.createdAt`)] },
              {
                $and: [
                  { $eq: [aclOrderKey(`${a}.createdAt`), aclOrderKey(`${b}.createdAt`)] },
                  { $lt: [`${a}._id`, `${b}._id`] },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
}

/**
 * `true` when `varRef` (already `$trim`-ed by the caller, so it is either `null` or a
 * non-empty-checked string) is usable as a display name: non-empty, and not email-shaped.
 * Mirrors `normalizeDisplayName` (`packages/api/src/agents/contact.ts`), which the card's
 * owner-fallback also runs through — an owner's account email is never shown as their
 * display name, only an opted-in `support_contact.email` is.
 *
 * The `$cond` guard keeps `$indexOfCP` from ever running on a `null` input (DocumentDB/Mongo
 * both throw on that): when `varRef` is `null` the guard short-circuits to `-1` ("no `@`
 * found"), which is moot anyway since the `$ne: [varRef, null]` branch already fails the
 * `$and` in that case.
 */
function isValidDisplayName(varRef: string): AggregationExpression {
  return {
    $and: [
      { $ne: [varRef, null] },
      { $ne: [varRef, ''] },
      {
        $eq: [{ $cond: [{ $eq: [varRef, null] }, -1, { $indexOfCP: [varRef, '@'] }] }, -1],
      },
    ],
  };
}

/** Converts any stored value to a string-safe trimmed aggregation operand. Mixed legacy
 * fields can contain BSON values that `$trim` rejects, so check the type first. */
function trimStringOrEmpty(value: AggregationOperand): AggregationExpression {
  return {
    $trim: {
      input: {
        $cond: [{ $eq: [{ $type: value }, 'string'] }, value, ''],
      },
    },
  };
}

export type AgentListSortOption = AgentSortOption | 'recent' | 'earliest' | 'name';

/**
 * How each marketplace sort mode orders the agent list, and how a cursor taken from
 * that ordering has to be read back.
 *
 * `createdAt` is stored, while popularity counts and author display names are computed for
 * their respective paths. Each mode applies its cursor predicate before selecting the next
 * page.
 *
 * The cursor version is part of the ordering identity. Bump the version whenever an ordering's
 * comparison semantics change, or an older reader will resume a walk under semantics that no
 * longer exist. Cursors without a version are version 1 for rolling-deployment compatibility.
 *
 * `'recent'` is not a marketplace mode: it is the order this endpoint has always served when
 * nothing asks for one — most recently edited first — and the agent selector, the mention menu
 * and the schedule pickers still rely on it. The marketplace's own default, `'newest'`, orders
 * by creation instead, so it has to be requested explicitly.
 *
 * The `_id` tie-break is ascending for every mode except 'oldest'. The latter reverses both
 * keys so MongoDB can scan the existing `{ createdAt: -1, _id: 1 }` index backwards without
 * requiring a second ascending index.
 */
const AGENT_SORT_CONFIG: Record<
  AgentListSortOption,
  {
    field: 'createdAt' | 'updatedAt' | 'favoriteCount' | 'authorSortKey' | 'nameKey';
    direction: 1 | -1;
    tieBreakDirection: 1 | -1;
    valueType: 'date' | 'number' | 'string';
    version: number;
  }
> = {
  recent: {
    field: 'updatedAt',
    direction: -1,
    tieBreakDirection: 1,
    valueType: 'date',
    version: 1,
  },
  earliest: {
    field: 'updatedAt',
    direction: 1,
    tieBreakDirection: -1,
    valueType: 'date',
    version: 1,
  },
  name: { field: 'nameKey', direction: 1, tieBreakDirection: 1, valueType: 'string', version: 1 },
  newest: {
    field: 'createdAt',
    direction: -1,
    tieBreakDirection: 1,
    valueType: 'date',
    version: 1,
  },
  oldest: {
    field: 'createdAt',
    direction: 1,
    tieBreakDirection: -1,
    valueType: 'date',
    version: 1,
  },
  popular: {
    field: 'favoriteCount',
    direction: -1,
    tieBreakDirection: 1,
    valueType: 'number',
    version: 1,
  },
  // Version 2 records the normalized (`$toLower`) comparison key.
  author: {
    field: 'authorSortKey',
    direction: 1,
    tieBreakDirection: 1,
    valueType: 'string',
    version: 2,
  },
};

/**
 * Sort keys the list query needs internally — to order rows and to build the cursor —
 * but which are not part of the endpoint's response contract. `createdAt` in particular
 * has never been returned by this endpoint, and leaking any of them would make the
 * response shape depend on `?sort=`.
 */
const INTERNAL_SORT_FIELDS = [
  'createdAt',
  'favoriteCount',
  'authorDisplayName',
  'authorSortKey',
  'nameKey',
] as const;

/**
 * Favourite counts are keyed per tenant because agent ids collide across tenants,
 * and a missing `tenantId` is the same tenant as an explicitly null one — the separator
 * is a code point no tenant id or agent id can contain.
 */
const FAVORITE_COUNT_KEY_SEPARATOR = '\u0000';
function favoriteCountKey(tenantId: string | null | undefined, agentId: string): string {
  return `${tenantId ?? ''}${FAVORITE_COUNT_KEY_SEPARATOR}${agentId}`;
}

/**
 * How far before a cursor's read the popular walk looks for agents whose count rose. It covers
 * the gap between the clock that stamped a rise and the one that stamped the read, and the time
 * a write takes to land; an agent inside it is at worst served twice, which the client drops.
 *
 * Not configurable on purpose: it is a bound on how far server clocks and write latency can
 * disagree, which the operator has no basis to tune. Raising it only adds repeats, and
 * lowering it below the real disagreement brings the skipped agents back.
 */
const FAVORITE_RISE_MARGIN_MS = 5_000;
/**
 * Most agents one page serves again because they climbed past its cursor. Beyond that the
 * ranking moved too far to patch, and the walk restarts the way any unreadable cursor does.
 *
 * Not configurable on purpose: it bounds the size of one response and is only reached by a mass
 * change such as a recount, where restarting is the right answer whatever the value.
 */
const CATCH_UP_LIMIT = 200;

/**
 * Marks a list row whose owner contact the list query already resolved, so `attachOwnerContacts`
 * skips the ACL aggregation and the user lookup for it and strips this field from the response.
 */
export const AGENT_OWNER_CONTACT_RESOLVED_FIELD = '_ownerContactResolved';

/**
 * A stringified ObjectId is always exactly 24 hex characters. Checked explicitly rather
 * than with `ObjectId.isValid`, which also accepts any 12-character string.
 */
const OBJECT_ID_HEX = /^[0-9a-fA-F]{24}$/;

interface AgentSortCursor {
  /** The last row's value for the mode's sort field; `''` means "that value was absent". */
  primary: string;
  /** The last row's `_id`, used as the tie-break. */
  secondary: string;
  /**
   * Start of the previous read, for changing popularity, edit time and name order.
   * Absent from a cursor a server without the catch-up issued, which then gets no catch-up.
   */
  readAt?: number;
  /**
   * `author` only: the fingerprint of the held order that served the page that issued the cursor.
   * The next page resumes by position only in an order with this fingerprint. Absent from a
   * cursor the uncached pipeline issued, which resumes by the boundary's author key.
   */
  order?: string;
}

export type AgentSortCursorFailure = 'ordering-mismatch' | 'unreadable';

export class AgentSortCursorError extends Error {
  readonly code = 'AGENT_SORT_CURSOR_INVALID';

  constructor(readonly failure: AgentSortCursorFailure) {
    super(`Agent sort cursor ${failure}`);
    this.name = 'AgentSortCursorError';
  }
}

/**
 * Every top-level path in `agentSchema` falls into one of four restore groups so a new
 * schema field cannot silently slip past version restore or leak into `$set`.
 */
export const RESTORE_PROTECTED_FIELDS = [
  '_id',
  '__v',
  'id',
  'versions',
  'author',
  'authorName',
  'updatedBy',
  'createdAt',
  'updatedAt',
  'marketplace',
  'is_promoted',
  'access_level',
  'tenantId',
  'favoriteCount',
  'favoriteRaisedAt',
  /** Follows the secrets, which a version does not contain. */
  'secret_tools',
] as const;

export const RESTORE_UNSET_FIELDS = [
  'actions',
  'name',
  'description',
  'artifacts',
  'sdk_runtime',
  'model_parameters',
  'recursion_limit',
  'skills',
  'skills_enabled',
  'skill_authoring_enabled',
  'skills_scope',
  'plugins',
  'tool_kwargs',
  'hide_sequential_outputs',
  'end_after_tools',
  'text_only',
  'allow_parameter_overrides',
  'allow_caller_instructions',
  'visuals',
  'custom_visuals',
  'stateful_code_sessions',
  'stateful_code_environment',
  'code_environment_id',
  'code_workspace_id',
  'code_additional_workspace_ids',
  'code_environment_ids',
  'repositoryInstructions',
  'git_identity',
  'instructionsPrompt',
  'agent_ids',
  'support_contact',
  'tool_options',
  'subagents',
  'memory_scope',
  'memory_access',
] as const;

export const RESTORE_DEFAULT_FIELDS = {
  edges: [],
  conversation_starters: [],
  category: 'general',
} as const;

export const RESTORE_COMPUTED_FIELDS = [
  'provider',
  'model',
  /** Preserved when omitted from a snapshot so unlinking `instructionsPrompt` keeps stored text. */
  'instructions',
  /** Preserved when omitted from a snapshot and across S3 presigned URL refreshes (`updateAgentAvatar`). */
  'avatar',
  'tools',
  'mcpServerNames',
  'mcpServerGrants',
  'tool_resources',
] as const;

function sameS3AvatarObject(left: unknown, right: unknown): boolean {
  if (left == null || right == null || typeof left !== 'object' || typeof right !== 'object') {
    return false;
  }
  const a = left as { source?: unknown; filepath?: unknown };
  const b = right as { source?: unknown; filepath?: unknown };
  if (
    a.source !== FileSources.s3 ||
    b.source !== FileSources.s3 ||
    typeof a.filepath !== 'string' ||
    typeof b.filepath !== 'string' ||
    !a.filepath ||
    !b.filepath
  ) {
    return false;
  }
  return a.filepath.split(/[?#]/, 1)[0] === b.filepath.split(/[?#]/, 1)[0];
}

function parseActionRef(entry: unknown): { domain: string; actionId: string } | null {
  if (typeof entry !== 'string') {
    return null;
  }
  const separator = entry.lastIndexOf(actionDelimiter);
  if (separator <= 0 || separator + actionDelimiter.length >= entry.length) {
    return null;
  }
  return {
    domain: entry.slice(0, separator),
    actionId: entry.slice(separator + actionDelimiter.length),
  };
}

function isUnsetEquivalent(value: unknown): boolean {
  if (value === undefined) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.length === 0;
  }
  if (typeof value === 'object' && value !== null && !(value instanceof Date)) {
    return Object.keys(value as Record<string, unknown>).length === 0;
  }
  return false;
}

/** Options a caller passes after authorizing a restore against the agent it read. */
export interface RevertAgentVersionOptions {
  /** The version's picture was removed from storage before history retained files. */
  keepAvatar?: boolean;
  /** Authorized tools; replace the snapshot's, which were never checked for this user. */
  tools?: string[];
  /** Authorized action refs; HTTP callers pass live, authorized actions from `authorizeAgentRestore`. */
  actions?: string[];
  /** Tool options remapped when a live action's domain changed since the snapshot. */
  tool_options?: IAgent['tool_options'];
  /** Index resolved for `tools`. Derived from the restored tools when omitted. */
  mcpServerNames?: string[];
  mcpServerGrants?: IAgent['mcpServerGrants'];
  /** File lists cleaned for this user; replace the ones the restore would carry over. */
  tool_resources?: IAgent['tool_resources'];
  /** The revision the caller authorized against; the restore is refused once it moves. */
  expectedUpdatedAt?: Date;
  /** Recorded on the version that saves the state the restore replaces. */
  updatingUserId?: string;
}

export class AgentRevisionConflictError extends Error {
  readonly statusCode = 409;
  constructor(message = 'Agent was modified while reverting; reload and try again') {
    super(message);
    this.name = 'AgentRevisionConflictError';
  }
}

/** MongoDB codes for a write whose command or resulting document passes the 16 MB limit. */
const DOCUMENT_TOO_LARGE_CODES: ReadonlySet<number> = new Set([10334, 17280, 17419, 17420]);

export class AgentDocumentTooLargeError extends Error {
  readonly statusCode = 413;
  constructor(message = 'Nothing was restored: the agent would pass the database size limit') {
    super(message);
    this.name = 'AgentDocumentTooLargeError';
  }
}

type AgentSortCursorDecodeResult =
  | { kind: 'usable'; cursor: AgentSortCursor }
  | { kind: 'ordering-mismatch' }
  | { kind: 'unreadable' };

function isAgentListSortOption(value: unknown): value is AgentListSortOption {
  return (
    typeof value === 'string' && Object.prototype.hasOwnProperty.call(AGENT_SORT_CONFIG, value)
  );
}

function castCursorPrimary(
  valueType: 'date' | 'number' | 'string',
  raw: string,
): Date | number | string {
  if (valueType === 'date') {
    return new Date(raw);
  }
  if (valueType === 'number') {
    return Number(raw);
  }
  return raw;
}

/** Everything a popular cursor has already walked past: the complement of what follows it. */
function buildPopularAtOrBeforeCondition(
  decoded: AgentSortCursor,
  secondaryId: Types.ObjectId,
): Record<string, unknown> {
  const count = Number(decoded.primary);
  return {
    $or: [{ favoriteCount: { $gt: count } }, { favoriteCount: count, _id: { $lte: secondaryId } }],
  };
}

/**
 * Cursor invariant: a cursor names the ordering it was produced under, and is honored only
 * by a reader that implements that ordering. A cursor that cannot be honored is an error,
 * never a silent restart.
 *
 * The `sort`/`version` pair is the ordering identity. Bump the version whenever an ordering's
 * comparison semantics change, or an older reader will resume a walk under semantics that no
 * longer exist. Cursors without a version are version 1 for rolling-deployment compatibility.
 *
 * Orderings past version 1 nest their boundary under `boundary`, where a pre-versioning reader
 * cannot find it — see {@link encodeAgentSortCursor}. A flat boundary claiming such a version
 * did not come from this encoder and is unreadable rather than trusted.
 *
 * Legacy cursors carry only `updatedAt` and `_id`; they name `recent`, whose ordering preserves
 * the old updated-time walk. A cursor naming another ordering is a mismatch, while malformed
 * data is unreadable; both are fail-closed.
 */
function decodeAgentSortCursor(
  after: string,
  sort: AgentListSortOption,
): AgentSortCursorDecodeResult {
  try {
    const decoded: Record<string, unknown> = JSON.parse(
      Buffer.from(after, 'base64').toString('utf8'),
    );
    if (decoded == null || Array.isArray(decoded) || typeof decoded !== 'object') {
      return { kind: 'unreadable' };
    }

    const hasPrimary = typeof decoded.primary !== 'undefined';
    const hasLegacyPair = typeof decoded.updatedAt === 'string' && typeof decoded._id === 'string';
    /** Set once a versioned cursor's nested boundary has been lifted into place, so the
     *  legacy substitution below does not overwrite it with an absent `updatedAt`. */
    let hasNestedBoundary = false;
    let cursorSort: AgentListSortOption | null = null;

    if (typeof decoded.sort === 'undefined') {
      if (!hasPrimary && hasLegacyPair) {
        cursorSort = 'recent';
      } else if (
        hasPrimary &&
        hasLegacyPair &&
        decoded.primary === decoded.updatedAt &&
        decoded.secondary === decoded._id
      ) {
        // Cursors from the immediately preceding current release were recent cursors
        // without the explicit identity; retain their safe legacy interpretation.
        cursorSort = 'recent';
      } else {
        return { kind: 'unreadable' };
      }
    } else if (!isAgentListSortOption(decoded.sort)) {
      return { kind: 'unreadable' };
    } else {
      cursorSort = decoded.sort;
      const cursorVersion = typeof decoded.version === 'undefined' ? 1 : decoded.version;
      if (cursorVersion !== AGENT_SORT_CONFIG[cursorSort].version) {
        return { kind: 'ordering-mismatch' };
      }
      if (cursorVersion > 1) {
        const boundary = decoded.boundary;
        if (boundary == null || typeof boundary !== 'object' || Array.isArray(boundary)) {
          return { kind: 'unreadable' };
        }
        const { primary, secondary } = boundary as Record<string, unknown>;
        decoded.primary = primary;
        decoded.secondary = secondary;
        hasNestedBoundary = true;
      }
    }
    if (!hasPrimary && !hasNestedBoundary && hasLegacyPair && cursorSort !== 'recent') {
      return { kind: 'ordering-mismatch' };
    }
    if (cursorSort !== sort) {
      return { kind: 'ordering-mismatch' };
    }

    if (!hasPrimary && !hasNestedBoundary) {
      decoded.primary = decoded.updatedAt;
      decoded.secondary = decoded._id;
    }
    if (typeof decoded.secondary !== 'string' || !OBJECT_ID_HEX.test(decoded.secondary)) {
      return { kind: 'unreadable' };
    }

    const { valueType } = AGENT_SORT_CONFIG[sort];
    /* Coercion is not validation: `String(undefined)` is `'undefined'`, which compares as a
       perfectly ordinary author key and would resume the walk partway through the alphabet
       instead of failing closed. The date mode is caught by its cast; the numeric mode also
       requires a non-negative integer because favorite counts are discrete. The string mode
       has no cast to fail, so its boundary has to arrive as a string. */
    if (valueType === 'string' && typeof decoded.primary !== 'string') {
      return { kind: 'unreadable' };
    }
    const primary = String(decoded.primary);
    if (valueType === 'date') {
      if (primary !== '' && Number.isNaN(new Date(primary).getTime())) {
        return { kind: 'unreadable' };
      }
    } else if (valueType === 'number') {
      const numericPrimary = Number(primary);
      if (primary === '' || !Number.isInteger(numericPrimary) || numericPrimary < 0) {
        return { kind: 'unreadable' };
      }
    }
    const readAt =
      (sort === 'popular' || sort === 'recent' || sort === 'name') &&
      typeof decoded.readAt === 'number' &&
      Number.isSafeInteger(decoded.readAt)
        ? decoded.readAt
        : undefined;
    if (
      readAt != null &&
      (!Number.isFinite(new Date(readAt).getTime()) ||
        !Number.isFinite(new Date(readAt - FAVORITE_RISE_MARGIN_MS).getTime()))
    ) {
      return { kind: 'unreadable' };
    }
    const order =
      sort === 'author' && isOrderFingerprint(decoded.order) ? decoded.order : undefined;
    return {
      kind: 'usable',
      cursor: {
        primary,
        secondary: decoded.secondary,
        ...(readAt === undefined ? {} : { readAt }),
        ...(order === undefined ? {} : { order }),
      },
    };
  } catch {
    return { kind: 'unreadable' };
  }
}

/**
 * Builds the filter that selects everything ordered after a decoded cursor.
 *
 * Field-name-agnostic: the same Date/Number/String comparison works whether the sort
 * field is stored (`createdAt`) or computed by an aggregation (`favoriteCount`/`authorSortKey`).
 *
 * Agents inserted outside Mongoose can lack `createdAt`, and legacy rows can
 * contain an explicit null. Mongo sorts both as the same null tier. Cursor predicates
 * therefore use a null equality branch so neither form disappears between pages.
 */
function buildAgentSortCursorCondition(
  sort: AgentListSortOption,
  decoded: AgentSortCursor,
  /**
   * `decoded.secondary` already cast to an ObjectId. Passed in rather than constructed
   * here because this module receives its mongoose instance through `createAgentMethods`,
   * and the aggregation branch gets no automatic query casting.
   */
  secondaryId: Types.ObjectId,
): Record<string, unknown> {
  const { field, direction, tieBreakDirection, valueType } = AGENT_SORT_CONFIG[sort];
  const tieBreakOperator = tieBreakDirection === 1 ? '$gt' : '$lt';
  const tieBreak = { _id: { [tieBreakOperator]: secondaryId } };

  // Missing and explicit null dates occupy the same MongoDB sort tier.
  if (valueType === 'date' && decoded.primary === '') {
    const stillNull = { [field]: null, ...tieBreak };
    if (direction === 1) {
      return { $or: [stillNull, { [field]: { $exists: true, $ne: null } }] };
    }
    return stillNull;
  }

  const op = direction === -1 ? '$lt' : '$gt';
  const primaryValue = castCursorPrimary(valueType, decoded.primary);
  const branches: Record<string, unknown>[] = [
    { [field]: { [op]: primaryValue } },
    { [field]: primaryValue, ...tieBreak },
  ];

  if (valueType === 'date' && direction === -1) {
    branches.push({ [field]: null });
  }

  return { $or: branches };
}

/**
 * Cursor invariant: a cursor names the ordering it was produced under, and is honored only
 * by a reader that implements that ordering. A cursor that cannot be honored is an error,
 * never a silent restart.
 *
 * The `sort`/`version` pair is the ordering identity. Bump the version whenever an ordering's
 * comparison semantics change, or an older reader will resume a walk under semantics that no
 * longer exist. `recent` additionally carries the legacy pair so old instances can keep
 * reading its updated-time walk.
 *
 * A version is only half the protection, because it protects the reader that knows to look
 * at it. Instances deployed before versioning existed ignore unknown fields and read
 * `primary`/`secondary` straight out of the payload, so a bumped ordering whose boundary sits
 * where they expect it would still be resumed under the comparison it replaced. So any
 * ordering past version 1 carries its boundary nested instead: a reader that does not know
 * about versions finds no boundary it recognizes and fails closed, and one that does knows
 * where to look. Version 1 keeps the flat shape, which is what makes every cursor already in
 * flight readable across a deployment.
 */
function encodeAgentSortCursor(
  sort: AgentListSortOption,
  lastAgent: Record<string, unknown>,
  /** When the issuing page started reading; see {@link AgentSortCursor.readAt}. */
  readAt?: number,
  /** `author`: the held order that served the page; see {@link AgentSortCursor.order}. */
  order?: string,
): string {
  const { field, valueType, version } = AGENT_SORT_CONFIG[sort];
  const rawValue = lastAgent[field];
  const asIsoDate = (value: unknown): string | null => {
    if (value == null) {
      return null;
    }
    let asDate: Date;
    if (value instanceof Date) {
      asDate = value;
    } else if (typeof value === 'string' || typeof value === 'number') {
      asDate = new Date(value);
    } else {
      asDate = new Date(Number.NaN);
    }
    return Number.isNaN(asDate.getTime()) ? null : asDate.toISOString();
  };

  let primary: string;
  if (valueType === 'date') {
    primary = asIsoDate(rawValue) ?? '';
  } else if (valueType === 'number') {
    primary = String(rawValue ?? 0);
  } else {
    /* The row already carries the key `$sort` compared — `$toLower` of the display name —
       so it is serialized as it stands. Lowercasing it again here would normalize what the
       database did not: `$toLower` is only defined over ASCII and leaves `Émile` uppercase,
       while JavaScript lowercases the whole of Unicode. The boundary would then land on
       `émile` (U+00E9) and the next page's `$match` would skip every key between it and
       `Émile` (U+00C9). */
    primary = String(rawValue ?? AUTHOR_SORT_SENTINEL);
  }

  const secondary = String(lastAgent._id);
  if (version > 1) {
    return Buffer.from(
      JSON.stringify({
        sort,
        version,
        boundary: { primary, secondary },
        ...(order === undefined ? {} : { order }),
      }),
    ).toString('base64');
  }

  const legacyUpdatedAt = sort === 'recent' ? asIsoDate(lastAgent.updatedAt) : null;
  return Buffer.from(
    JSON.stringify({
      sort,
      version,
      primary,
      secondary,
      ...(legacyUpdatedAt == null ? {} : { updatedAt: legacyUpdatedAt, _id: secondary }),
      ...(readAt === undefined ? {} : { readAt }),
    }),
  ).toString('base64');
}

/**
 * Whether emptying an allowlist has to fall back to disabling skills.
 *
 * An explicit `all` or `selected` scope already defines what an empty
 * allowlist means, so neither is inferred from the array: `all` is the full
 * catalog on purpose, and `selected` with nothing selected resolves to no
 * skills on its own. Every other shape is: a missing scope, which is the
 * legacy form whose meaning came from the array, and an explicit `none`
 * carrying a true master flag, which the API accepts and which `skillDeps`
 * reads as standing permission to expose the skill-authoring tools.
 */
function requiresSkillsDisable(scope: unknown): boolean {
  return scope !== SkillsScope.all && scope !== SkillsScope.selected;
}

/**
 * Mirrors `TOOL_RESOURCE_KEYS` in `@librechat/api` — the subset of
 * `EToolResources` that actually carries `file_ids` on an agent document.
 * `code_interpreter` is excluded (it is a legacy resource key, not
 * `AgentToolResources`) to avoid emitting dead MongoDB clauses.
 */
export const TOOL_RESOURCE_KEYS: ReadonlyArray<keyof AgentToolResources> = [
  EToolResources.execute_code,
  EToolResources.file_search,
  EToolResources.image_edit,
  EToolResources.context,
  EToolResources.ocr,
];

/**
 * Every file id an agent document, or an update to one, puts in its tool resources: a whole
 * `tool_resources` value, a `$set` of one, and an `$addToSet` or `$push` of a single id or an
 * `$each` list, each also by dotted path.
 */
export function toolResourceFileIds(update: Record<string, unknown>): string[] {
  const ids: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === 'string') ids.push(value);
    else if (Array.isArray(value)) value.forEach(collect);
    else if (value != null && typeof value === 'object' && '$each' in value) {
      collect((value as { $each: unknown }).$each);
    }
  };
  const scan = (fields: unknown): void => {
    if (fields == null || typeof fields !== 'object') return;
    for (const [path, value] of Object.entries(fields)) {
      if (path === 'tool_resources') {
        for (const key of TOOL_RESOURCE_KEYS) {
          collect((value as AgentToolResources | null | undefined)?.[key]?.file_ids);
        }
      } else if (/^tool_resources\.[^.]+\.file_ids$/.test(path)) {
        collect(value);
      } else if (/^tool_resources\.[^.]+$/.test(path)) {
        collect((value as { file_ids?: unknown } | null | undefined)?.file_ids);
      }
    }
  };
  for (const fields of [update, update.$set, update.$addToSet, update.$push]) scan(fields);
  return ids;
}

/** Graphs read per cleanup pass; bounds application memory the way the server-side update did. */
export const EDGE_CLEANUP_BATCH = 200;
/** Consecutive passes that may clean nothing before the loop gives up. */
const EDGE_CLEANUP_STALLED_PASSES = 5;
/** Sweeps from the top before the loop gives up on references that keep being added. */
export const EDGE_CLEANUP_MAX_SWEEPS = 5;

type AgentEdge = NonNullable<IAgent['edges']>[number];
type EdgeEndpoint = AgentEdge['from'];

/** An endpoint with `removed` taken out: a list loses those ids; a single id that is one becomes null. */
function pruneEndpoint(
  endpoint: EdgeEndpoint | null | undefined,
  removed: Set<string>,
): EdgeEndpoint | null {
  if (Array.isArray(endpoint)) {
    return endpoint.filter((id) => !removed.has(id));
  }
  return typeof endpoint === 'string' && removed.has(endpoint) ? null : (endpoint ?? null);
}

function hasEndpoint(endpoint: EdgeEndpoint | null): endpoint is EdgeEndpoint {
  return Array.isArray(endpoint) ? endpoint.length > 0 : endpoint != null;
}

/** The edges that survive removing `removed`, with those ids pruned from their endpoints. */
export function pruneEdges(edges: IAgent['edges'], removed: Set<string>): AgentEdge[] {
  return (edges ?? []).flatMap((edge) => {
    const from = pruneEndpoint(edge.from, removed);
    const to = pruneEndpoint(edge.to, removed);
    return hasEndpoint(from) && hasEndpoint(to) ? [{ ...edge, from, to }] : [];
  });
}

interface GraphEdges {
  _id: Types.ObjectId;
  edges?: IAgent['edges'];
  agent_ids?: IAgent['agent_ids'];
  subagents?: IAgent['subagents'];
}

/**
 * Removes deleted agent references from active graphs in the requested tenant.
 * Graphs are read a page at a time behind an `_id` cursor, and each page's
 * active references are written back behind a compare-and-set on the fields that
 * were read, so a concurrent edit is never overwritten. A graph whose edges changed
 * underneath fails its compare-and-set and is left behind the cursor, so once
 * the cursor is exhausted one more sweep from the top picks up every miss (and
 * any reference added meanwhile); the cleanup ends when a sweep from the top
 * finds nothing, and gives up after a bounded number of sweeps if references
 * keep being added. This is the plain-operator form of what was an
 * aggregation-pipeline update, which Amazon DocumentDB rejects.
 */
async function removeAgentIdsFromEdges(
  Agent: Model<IAgent>,
  agentIds: string[],
  tenantId?: string | null,
): Promise<void> {
  if (agentIds.length === 0) {
    return;
  }
  const filter: QueryFilter<IAgent> = {
    /** `null` pins the cleanup to tenantless graphs (matches a missing field). */
    ...(tenantId !== undefined ? { tenantId } : {}),
    $or: [
      { 'edges.from': { $in: agentIds } },
      { 'edges.to': { $in: agentIds } },
      { agent_ids: { $in: agentIds } },
      { 'subagents.agent_ids': { $in: agentIds } },
      { 'subagents.graphs.agent_ids': { $in: agentIds } },
      { 'subagents.graphs.entry_agent_id': { $in: agentIds } },
      { 'subagents.graphs.result_agent_id': { $in: agentIds } },
      { 'subagents.graphs.edges.from': { $in: agentIds } },
      { 'subagents.graphs.edges.to': { $in: agentIds } },
    ],
  };
  const removed = new Set(agentIds);
  let stalledPasses = 0;
  let sweeps = 0;
  let after: Types.ObjectId | undefined;
  for (;;) {
    const graphs = await Agent.find(after == null ? filter : { ...filter, _id: { $gt: after } })
      .sort({ _id: 1 })
      .limit(EDGE_CLEANUP_BATCH)
      .select('_id edges agent_ids subagents')
      .lean<GraphEdges[]>();
    if (graphs.length === 0) {
      if (after == null) {
        return;
      }
      sweeps += 1;
      if (sweeps >= EDGE_CLEANUP_MAX_SWEEPS) {
        throw new Error(
          `[removeAgentIdsFromEdges] references kept being added during cleanup (${EDGE_CLEANUP_MAX_SWEEPS} sweeps)`,
        );
      }
      after = undefined;
      continue;
    }
    const result = await tenantSafeBulkWrite(
      Agent,
      graphs.map((graph) => {
        const { agent_ids, subagents } = graph;
        return {
          updateOne: {
            filter: {
              _id: graph._id,
              edges: graph.edges,
              ...(agent_ids != null && { agent_ids }),
              ...(subagents != null && { subagents }),
            },
            update: {
              $set: {
                edges: pruneEdges(graph.edges, removed),
                ...(agent_ids != null && { agent_ids: agent_ids.filter((id) => !removed.has(id)) }),
                ...(subagents != null && {
                  subagents: pruneSubagentReferences(subagents, removed),
                }),
              },
            },
          },
        };
      }),
      { ordered: false },
    );
    stalledPasses = result.matchedCount === 0 ? stalledPasses + 1 : 0;
    if (stalledPasses >= EDGE_CLEANUP_STALLED_PASSES) {
      throw new Error(
        `[removeAgentIdsFromEdges] graph edges kept changing during cleanup (${EDGE_CLEANUP_STALLED_PASSES} passes without progress)`,
      );
    }
    after = graphs[graphs.length - 1]._id;
  }
}

export interface AgentDeps {
  /** Removes all ACL permissions for a resource. Injected from PermissionService. */
  removeAllPermissions: (params: { resourceType: string; resourceId: unknown }) => Promise<void>;
  /** Gets actions. Created by createActionMethods. */
  getActions: (
    query: ActionQuery,
    includeSensitive?: boolean,
    options?: { primary?: boolean },
  ) => Promise<unknown[]>;
  /** Returns resource IDs solely owned by the given user. From createAclEntryMethods. */
  getSoleOwnedResourceIds: (
    userObjectId: Types.ObjectId,
    resourceTypes: ResourceType | ResourceType[],
  ) => Promise<Types.ObjectId[]>;
  /** Resolves ACL principals. Kept inside data-schemas so callers pass plain identity. */
  getUserPrincipals: (params: {
    userId: string | Types.ObjectId;
    role?: string | null;
    idOnTheSource?: string | null;
  }) => Promise<Array<{ principalType: PrincipalType; principalId?: string | Types.ObjectId }>>;
  /** Resolves ACL-visible resources. Kept inside data-schemas so callers use logical IDs. */
  findAccessibleResources: (
    principals: Array<{ principalType: PrincipalType; principalId?: string | Types.ObjectId }>,
    resourceType: ResourceType | ResourceType[],
    requiredPermissions: number,
    resourceIds?: Types.ObjectId[],
  ) => Promise<Types.ObjectId[]>;
  /** Recognizes skill IDs supplied by an external, non-database registry. */
  isExternalSkillId?: (id: string) => boolean;
  /** Returns a cache store for the given key, so favorite cleanup can evict cached auth users. */
  getCache?: (key: string) => CacheStore | undefined;
  /** Bounds of the author-order cache; the defaults apply when omitted. */
  authorOrder?: {
    /** Most agents one scope's author order may hold before it is left uncached. */
    maxIds?: number;
  };
}

/** Plain projection used to discover runnable agent graphs without exposing Mongoose. */
/** The agent fields a models list reads. */
export type AgentModelSummary = Pick<IAgent, '_id' | 'id' | 'name' | 'description' | 'provider'> & {
  createdAt?: Date;
};

/** An agent as far as its plugins need it. */
export interface AgentPluginSource {
  id: string;
  /** What access entries know the agent by. */
  resourceId: string;
  author: string;
  plugins: AgentPlugin[];
}

export interface AgentGraphNode {
  id: string;
  provider: string;
  model: string;
  tools?: string[];
  mcpServerNames?: string[];
  agent_ids?: string[];
  edges?: IAgent['edges'];
  subagents?: IAgent['subagents'];
  /** Whether the agent uses skills, and which: read to tell if it has any to run with. */
  skills?: IAgent['skills'];
  skills_enabled?: IAgent['skills_enabled'];
  skills_scope?: IAgent['skills_scope'];
  /** The tools and servers that use a secret of the agent. */
  secret_tools?: IAgent['secret_tools'];
}

export interface AgentGraphAccess {
  userId: string;
  role?: string | null;
  idOnTheSource?: string | null;
}

const agentGraphAccessContext: unique symbol = Symbol('agentGraphAccessContext');
/** Opaque resolved ACL context. Only data-schemas creates or consumes its contents. */
export type AgentGraphAccessContext = {
  readonly [agentGraphAccessContext]: Awaited<ReturnType<AgentDeps['getUserPrincipals']>>;
};

/**
 * Extracts unique MCP server names from tools array.
 * Tools format: "toolName_mcp_serverName" or "sys__server__sys_mcp_serverName"
 */
function extractMCPServerNames(tools: string[] | undefined | null): string[] {
  if (!tools || !Array.isArray(tools)) {
    return [];
  }
  const serverNames = new Set<string>();
  for (const tool of tools) {
    if (!tool || !tool.includes(mcp_delimiter) || isActionTool(tool)) {
      continue;
    }
    const parts = tool.split(mcp_delimiter);
    /** This index only grants DB-backed servers (`ServerConfigsDB.getAccessibleServers`),
     * and DB server names are slugs that cannot contain the delimiter
     * (`generateServerNameFromTitle` strips underscores), so the last segment is always
     * the real server for those. A config server whose own name contains the delimiter
     * yields a trailing segment that is not its name; resolving that needs the configured
     * server list, which is unavailable here - see #14449. */
    if (parts.length >= 2) {
      serverNames.add(parts[parts.length - 1]);
    }
  }
  return Array.from(serverNames);
}

/**
 * Rebuilds an agent's MCP server index across a tools update without re-deriving
 * names from the keys.
 *
 * A name already on the agent was resolved against the registry when it was
 * stored, so it is authoritative; it carries forward while some retained tool
 * still resolves to it. Only keys that match none of them fall back to the
 * ambiguous trailing-segment derivation, which cannot tell a config server's
 * suffix from a real DB server name.
 */
function rebuildMCPServerNames(
  tools: string[] | undefined | null,
  priorNames: string[],
  preserveMCPAccess = false,
): string[] {
  if (priorNames.length === 0) {
    return preserveMCPAccess ? [] : extractMCPServerNames(tools);
  }

  const retained = new Set<string>();
  const unmatched: string[] = [];
  for (const tool of tools ?? []) {
    if (!tool || !tool.includes(mcp_delimiter) || isActionTool(tool)) {
      continue;
    }
    const match = priorNames
      .filter((name) => tool.endsWith(`${mcp_delimiter}${name}`))
      .sort((a, b) => b.length - a.length)[0];
    if (match) {
      retained.add(match);
    } else {
      unmatched.push(tool);
    }
  }

  if (!preserveMCPAccess) {
    for (const name of extractMCPServerNames(unmatched)) {
      retained.add(name);
    }
  }
  return Array.from(retained);
}

const hasOperatorKeys = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && Object.keys(value as object).length > 0;

/** Resolves a dotted operator path, such as `tool_resources.file_search.file_ids`. */
function resolveDocumentPath(source: Record<string, unknown>, path: string): unknown {
  let current: unknown = source;
  for (const segment of path.split('.')) {
    if (typeof current !== 'object' || current === null) {
      return undefined;
    }
    current =
      current instanceof Map ? current.get(segment) : (current as Record<string, unknown>)[segment];
  }
  return current;
}

/** Removes a dotted operator path from an in-memory version projection. */
function deleteDocumentPath(source: Record<string, unknown>, path: string): void {
  const segments = path.split('.');
  const leaf = segments.pop();
  if (leaf == null) return;
  let current: Record<string, unknown> = source;
  for (const segment of segments) {
    const next = current[segment];
    if (typeof next !== 'object' || next === null || next instanceof Map) return;
    current = next as Record<string, unknown>;
  }
  delete current[leaf];
}

/** The values an `$addToSet` specification would add, flattening the `$each` form. */
function addToSetCandidates(spec: unknown): unknown[] {
  if (
    typeof spec === 'object' &&
    spec !== null &&
    Array.isArray((spec as { $each?: unknown }).$each)
  ) {
    return (spec as { $each: unknown[] }).$each;
  }
  return [spec];
}

/**
 * Whether an update's atomic operators can still change the stored document. `$push`
 * always appends and `$pull` matches on arbitrary query criteria, so both count as
 * mutating. `$addToSet` is a no-op once every value it adds is already stored, which is
 * exactly what an idempotent retry looks like, so it is resolved against the document.
 * Whatever cannot be compared cheaply counts as mutating: over-reporting only records a
 * redundant version, while under-reporting would apply a change no version records.
 */
function operatorsMutateDocument(
  currentObject: Record<string, unknown>,
  $push: unknown,
  $pull: unknown,
  $addToSet: unknown,
  $unset: unknown,
): boolean {
  if (hasOperatorKeys($push) || hasOperatorKeys($pull)) {
    return true;
  }

  if (hasOperatorKeys($unset)) {
    for (const path of Object.keys($unset as Record<string, unknown>)) {
      if (resolveDocumentPath(currentObject, path) !== undefined) return true;
    }
  }

  if (!hasOperatorKeys($addToSet)) {
    return false;
  }

  for (const [path, spec] of Object.entries($addToSet as Record<string, unknown>)) {
    const existing = resolveDocumentPath(currentObject, path);
    const stored = Array.isArray(existing) ? existing : [];
    for (const candidate of addToSetCandidates(spec)) {
      if (typeof candidate === 'object' && candidate !== null) {
        return true;
      }
      if (!stored.includes(candidate)) {
        return true;
      }
    }
  }

  return false;
}

/** Version metadata, which says nothing about the state a version holds. */
const VERSION_METADATA_FIELDS: readonly string[] = [
  '_id',
  'id',
  'createdAt',
  'updatedAt',
  'author',
  'updatedBy',
  'created_at',
  'updated_at',
  '__v',
  'versions',
  'actionsHash',
];

/** Whether `version` holds the same state as `wouldBeVersion`, ignoring version metadata. */
function holdsState(
  wouldBeVersion: Record<string, unknown>,
  lastVersion: Record<string, unknown>,
): boolean {
  const allFields = new Set([...Object.keys(wouldBeVersion), ...Object.keys(lastVersion)]);
  const importantFields = Array.from(allFields).filter(
    (field) => !VERSION_METADATA_FIELDS.includes(field),
  );

  let isMatch = true;
  for (const field of importantFields) {
    const wouldBeValue = wouldBeVersion[field];
    const lastVersionValue = lastVersion[field];

    if (!wouldBeValue && !lastVersionValue) {
      continue;
    }

    if (field === 'agent_ids') {
      if (!isDeepStrictEqual(wouldBeValue ?? [], lastVersionValue ?? [])) return false;
      continue;
    }

    // Handle arrays
    if (Array.isArray(wouldBeValue) || Array.isArray(lastVersionValue)) {
      let wouldBeArr: unknown[];
      if (Array.isArray(wouldBeValue)) {
        wouldBeArr = wouldBeValue;
      } else if (wouldBeValue == null) {
        wouldBeArr = [];
      } else {
        wouldBeArr = [wouldBeValue];
      }

      let lastVersionArr: unknown[];
      if (Array.isArray(lastVersionValue)) {
        lastVersionArr = lastVersionValue;
      } else if (lastVersionValue == null) {
        lastVersionArr = [];
      } else {
        lastVersionArr = [lastVersionValue];
      }

      if (wouldBeArr.length !== lastVersionArr.length) {
        isMatch = false;
        break;
      }

      if (wouldBeArr.length > 0 && typeof wouldBeArr[0] === 'object' && wouldBeArr[0] !== null) {
        const sortedWouldBe = [...wouldBeArr].map((item) => JSON.stringify(item)).sort();
        const sortedVersion = [...lastVersionArr].map((item) => JSON.stringify(item)).sort();

        if (!sortedWouldBe.every((item, i) => item === sortedVersion[i])) {
          isMatch = false;
          break;
        }
      } else {
        const sortedWouldBe = [...wouldBeArr].sort() as string[];
        const sortedVersion = [...lastVersionArr].sort() as string[];

        if (!sortedWouldBe.every((item, i) => item === sortedVersion[i])) {
          isMatch = false;
          break;
        }
      }
    }
    // Handle objects
    else if (typeof wouldBeValue === 'object' && wouldBeValue !== null) {
      const lastVersionObj =
        typeof lastVersionValue === 'object' && lastVersionValue !== null ? lastVersionValue : {};

      const wouldBeKeys = Object.keys(wouldBeValue as Record<string, unknown>);
      const lastVersionKeys = Object.keys(lastVersionObj as Record<string, unknown>);

      if (wouldBeKeys.length === 0 && lastVersionKeys.length === 0) {
        continue;
      }

      if (JSON.stringify(wouldBeValue) !== JSON.stringify(lastVersionObj)) {
        isMatch = false;
        break;
      }
    }
    // Handle primitive values
    else {
      if (wouldBeValue !== lastVersionValue) {
        if (
          typeof wouldBeValue === 'boolean' &&
          wouldBeValue === false &&
          lastVersionValue === undefined
        ) {
          continue;
        }
        if (
          typeof wouldBeValue === 'string' &&
          wouldBeValue === '' &&
          lastVersionValue === undefined
        ) {
          continue;
        }
        isMatch = false;
        break;
      }
    }
  }

  return isMatch;
}

/**
 * Check if a version already exists in the versions array, excluding timestamp and author fields.
 */
function isDuplicateVersion(
  updateData: Record<string, unknown>,
  currentData: Record<string, unknown>,
  versions: Record<string, unknown>[],
  actionsHash: string | null = null,
): Record<string, unknown> | null {
  if (!versions || versions.length === 0) {
    return null;
  }

  const {
    $push: _$push,
    $pull: _$pull,
    $addToSet: _$addToSet,
    $unset,
    ...directUpdates
  } = updateData;

  if (Object.keys(directUpdates).length === 0 && !hasOperatorKeys($unset) && !actionsHash) {
    return null;
  }

  const wouldBeVersion = { ...currentData, ...directUpdates } as Record<string, unknown>;
  if (hasOperatorKeys($unset)) {
    for (const path of Object.keys($unset as Record<string, unknown>)) {
      deleteDocumentPath(wouldBeVersion, path);
    }
  }
  const lastVersion = versions[versions.length - 1] as Record<string, unknown>;

  if (actionsHash && lastVersion.actionsHash !== actionsHash) {
    return null;
  }

  return holdsState(wouldBeVersion, lastVersion) ? lastVersion : null;
}

/** The part of an agent document a version entry holds. */
function toVersionState(agent: Record<string, unknown>): Record<string, unknown> {
  const {
    __v,
    _id,
    id: _agentId,
    versions: _versions,
    author: _author,
    marketplace: _marketplace,
    secret_tools: _secretTools,
    ...state
  } = agent;
  return state;
}

/** Matches the file lists as read, so a restore cannot drop a file attached after the read. */
function fileListFilter(toolResources: AgentToolResources | undefined): Record<string, unknown> {
  return Object.fromEntries(
    TOOL_RESOURCE_KEYS.map((key) => {
      const ids = toolResources?.[key]?.file_ids;
      return [`tool_resources.${key}.file_ids`, ids?.length ? ids : { $in: [null, []] }];
    }),
  );
}

/**
 * Generates a hash of action metadata for version comparison.
 */
async function generateActionMetadataHash(
  actionIds: string[] | null | undefined,
  actions: Array<{ action_id: string; metadata: Record<string, unknown> | null }>,
): Promise<string> {
  if (!actionIds || actionIds.length === 0) {
    return '';
  }

  const actionMap = new Map<string, Record<string, unknown> | null>();
  actions.forEach((action) => {
    actionMap.set(action.action_id, action.metadata);
  });

  const sortedActionIds = [...actionIds].sort();

  const metadataString = sortedActionIds
    .map((actionFullId) => {
      const parts = actionFullId.split(actionDelimiter);
      const actionId = parts[1];

      const metadata = actionMap.get(actionId);
      if (!metadata) {
        return `${actionId}:null`;
      }

      const sortedKeys = Object.keys(metadata).sort();
      const metadataStr = sortedKeys
        .map((key) => `${key}:${JSON.stringify(metadata[key])}`)
        .join(',');
      return `${actionId}:{${metadataStr}}`;
    })
    .join(';');

  const encoder = new TextEncoder();
  const data = encoder.encode(metadataString);
  const hashBuffer = await crypto.webcrypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  const hashHex = hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');

  return hashHex;
}

export interface GetAgent {
  (searchParameter: QueryFilter<IAgent>): Promise<Omit<IAgent, 'versions'> | null>;
  (
    searchParameter: QueryFilter<IAgent>,
    projection: ProjectionType<IAgent>,
    /** `primary` reads from the primary, for a lookup that decides a write. */
    options?: { primary?: boolean },
  ): Promise<IAgent | null>;
}

type AgentGrantInput = Record<string, unknown> & { mcpServerGrants?: IAgent['mcpServerGrants'] };

type ExpectedMCPAccess = { names: string[]; updatedAt?: Date };

type UpdateAgentOptions = {
  updatingUserId?: string | null;
  forceVersion?: boolean;
  snapshotIfMissing?: boolean;
  skipVersioning?: boolean;
  /** Action edits may retain existing MCP grants, but cannot derive new grants from keys. */
  preserveMCPAccess?: boolean;
  expectedMCPAccess?: ExpectedMCPAccess;
  /** The tool list the caller read; the write lands only while the stored list equals it. */
  expectedTools?: string[];
};

/** With `expectedMCPAccess`, a missing or changed agent throws `AgentRevisionConflictError`,
 *  so the result is never null. */
export interface UpdateAgent {
  (
    searchParameter: QueryFilter<IAgent>,
    updateData: AgentGrantInput,
    options: UpdateAgentOptions & { expectedMCPAccess: ExpectedMCPAccess },
  ): Promise<IAgent>;
  (
    searchParameter: QueryFilter<IAgent>,
    updateData: AgentGrantInput,
    options?: UpdateAgentOptions,
  ): Promise<IAgent | null>;
}

type AgentPictures = Pick<IAgent, 'id' | 'tenantId' | 'avatar'> & {
  versions?: Pick<IAgent, 'avatar'>[];
};
type CleanPictures = (agents: AgentPictures[]) => Promise<void>;

export function createAgentMethods(
  mongoose: typeof import('mongoose'),
  deps: AgentDeps,
): {
  findAgentIdentity: (agentId: string) => Promise<{ _id: string } | null>;
  getAgent: GetAgent;
  /** The ids among `ids` of agents that exist, matched on `_id`, in one query. */
  getExistingAgentIds: (ids: string[]) => Promise<string[]>;
  getRemoteAgentNames: (
    ids: string[],
    tenantId: string | undefined,
    viewer: { userId: string },
  ) => Promise<Map<string, string>>;
  getAgentName: (
    id: string,
    tenantId?: string,
    viewer?: { userId: string },
  ) => Promise<string | undefined>;
  getAgentVersions: (searchParameter: QueryFilter<IAgent>) => Promise<IAgent['versions'] | null>;
  getAgentWithVersionCount: (
    searchParameter: QueryFilter<IAgent>,
  ) => Promise<(IAgent & { version: number }) | null>;
  getAgents: (
    searchParameter: QueryFilter<IAgent>,
    select?: string | Record<string, number>,
  ) => Promise<IAgent[]>;
  resolveAgentGraphAccess: (access: AgentGraphAccess) => Promise<AgentGraphAccessContext>;
  getAgentGraphNodes: (
    ids: string[],
    access?: AgentGraphAccessContext,
  ) => Promise<AgentGraphNode[]>;
  createAgent: (agentData: AgentGrantInput) => Promise<IAgent>;
  getAgentsByMCPServerName: (
    serverName: string,
  ) => Promise<Array<Pick<IAgent, '_id' | 'id' | 'author' | 'mcpServerGrants'>>>;
  getAgentsWithMCPServerNames: () => Promise<
    Array<Pick<IAgent, '_id' | 'author' | 'mcpServerNames' | 'mcpServerGrants'>>
  >;
  /** Every agent with a plugin. */
  getAgentsWithPlugins: () => Promise<AgentPluginSource[]>;
  /** The version numbers that agents have of this plugin, each once. */
  listAgentPluginNumbers: (pluginId: string) => Promise<number[]>;
  getAgentModelSummaries: (
    agentIds: Array<Types.ObjectId | string>,
  ) => Promise<AgentModelSummary[]>;
  updateAgent: UpdateAgent;
  updateAgentAvatar: (params: {
    id: string;
    avatar: { filepath: string; source: string };
    /** The avatar the caller read. When given, the write only lands while the stored avatar
     *  still matches it. */
    previousAvatar?: { filepath: string; source: string } | null;
  }) => Promise<boolean>;
  deleteAgent: (searchParameter: QueryFilter<IAgent>) => Promise<IAgent | null>;
  deleteUserAgents: (userId: string, cleanPictures?: CleanPictures) => Promise<void>;
  revertAgentVersion: (
    searchParameter: QueryFilter<IAgent>,
    versionIndex: number,
    options?: RevertAgentVersionOptions,
  ) => Promise<IAgent>;
  countPromotedAgents: () => Promise<number>;
  addAgentResourceFile: ({
    agent_id,
    tool_resource,
    file_id,
    updatingUserId,
    authorizedAgentObjectId,
  }: {
    agent_id: string;
    tool_resource: string;
    file_id: string;
    updatingUserId?: string;
    authorizedAgentObjectId?: string;
  }) => Promise<IAgent>;
  getListAgentsByAccess: ({
    accessibleIds,
    otherParams,
    tenantId,
    limit,
    after,
    includeSkillConfig,
    includeExecutionConfig,
    sort,
  }: {
    accessibleIds?: Array<Types.ObjectId | string> | null;
    otherParams?: Record<string, unknown>;
    /** Authenticated tenant for unrestricted listings; null/omitted restricts to legacy agents. */
    tenantId?: string | null;
    limit?: number | null;
    after?: string | null;
    includeSkillConfig?: boolean;
    includeExecutionConfig?: boolean;
    summary?: boolean;
    ability?: AgentAbility;
    excluded?: string[];
    sharedFrom?: string;
    /** Adds the id of the runtime an agent is bound to. It is for the server, never for a viewer. */
    includeRuntime?: boolean;
    /** Adds attached `actions` refs for internal edit-scoped callers such as `GET /agents/actions`. */
    includeActions?: boolean;
    sort?: AgentListSortOption;
  }) => Promise<{
    object: string;
    data: Array<Record<string, unknown>>;
    first_id: string | null;
    last_id: string | null;
    has_more: boolean;
    after: string | null;
  }>;
  getAgentManagementListByAccess: ({
    accessibleIds,
    tenantId,
    limit,
    after,
  }: {
    /** `null` means the caller already passed the unrestricted management-capability check. */
    accessibleIds: Types.ObjectId[] | null;
    tenantId: string;
    limit: number;
    after?: string | null;
  }) => Promise<{
    data: Array<IAgent & { version: number; createdAt: Date; updatedAt: Date }>;
    has_more: boolean;
    after: string | null;
  }>;
  removeAgentResourceFiles: ({
    agent_id,
    files,
  }: {
    agent_id: string;
    files: Array<{ tool_resource: string; file_id: string }>;
  }) => Promise<IAgent>;
  generateActionMetadataHash: typeof generateActionMetadataHash;
  removeAgentFromUserFavorites: (resourceId: string, userIds: string[]) => Promise<void>;
  removeAgentResourceFilesFromAllAgents: ({
    file_ids,
  }: {
    file_ids: string[];
  }) => Promise<{ matchedCount: number; modifiedCount: number }>;
  getSharedResourceFileIds: ({
    file_ids,
    excludeAgentObjectId,
    excludeToolResource,
  }: {
    file_ids: string[];
    excludeAgentObjectId?: string;
    excludeToolResource?: string;
  }) => Promise<string[]>;
} {
  const { removeAllPermissions, getActions, getSoleOwnedResourceIds, isExternalSkillId } = deps;
  const skillLease = createSkillLease(mongoose);

  function codeEnvironmentReferences(data: Record<string, unknown>): string[] {
    return [
      data.code_environment_id,
      ...(Array.isArray(data.code_environment_ids) ? data.code_environment_ids : []),
    ].filter((id): id is string => typeof id === 'string' && id.length > 0);
  }

  async function restoreAgentAfterReferenceLoss(
    Agent: Model<IAgent>,
    agentAfterWrite: IAgent | null,
    originalAgent: IAgent,
    lostEnvironmentId: string,
  ): Promise<void> {
    if (agentAfterWrite == null) return;
    const { updatedAt } = agentAfterWrite as IAgent & { updatedAt: Date };
    /** A replacement document carries only what the caller read, and the counter and its rise stamp
     *  are unselected. Counter writes keep `updatedAt`, so both are fenced separately: one that
     *  moved before the replacement lands leaves the guarded write unmatched. */
    const counter = await Agent.findOne(
      { _id: agentAfterWrite._id },
      { favoriteCount: 1, favoriteRaisedAt: 1 },
    ).lean();
    const restored = await Agent.replaceOne(
      {
        _id: agentAfterWrite._id,
        $or: [
          { code_environment_id: lostEnvironmentId },
          { code_environment_ids: lostEnvironmentId },
        ],
        updatedAt,
        favoriteCount: counter?.favoriteCount ?? { $exists: false },
        favoriteRaisedAt: counter?.favoriteRaisedAt ?? { $exists: false },
      },
      {
        ...originalAgent,
        ...(counter?.favoriteCount == null ? {} : { favoriteCount: counter.favoriteCount }),
        ...(counter?.favoriteRaisedAt == null
          ? {}
          : { favoriteRaisedAt: counter.favoriteRaisedAt }),
      },
      { timestamps: false },
    );
    if (restored.matchedCount === 0) {
      /** A concurrent writer may have changed the document after the guarded
       * write. Never erase that writer, but still remove the lost reference if
       * it remains active. */
      await Agent.updateOne(
        { _id: agentAfterWrite._id, code_environment_id: lostEnvironmentId },
        { $unset: { code_environment_id: 1 } },
      );
      await Agent.updateOne(
        { _id: agentAfterWrite._id, code_environment_ids: lostEnvironmentId },
        { $pull: { code_environment_ids: lostEnvironmentId } },
      );
    }
  }

  /**
   * Create an agent with the provided data.
   */
  async function createAgent(agentData: AgentGrantInput): Promise<IAgent> {
    const Agent = mongoose.models.Agent as Model<IAgent>;
    if (Array.isArray(agentData.skills) && agentData.skills.length > 0) {
      const prunedSkills = await filterExistingSkillIds(
        mongoose,
        agentData.skills as string[],
        isExternalSkillId,
      );
      agentData.skills = prunedSkills;
      /** Fail closed when pruning empties a non-empty allowlist: empty +
       *  enabled means the full catalog, and hygiene must never widen scope.
       *  See `requiresSkillsDisable` for which scopes opt out. */
      if (prunedSkills.length === 0 && requiresSkillsDisable(agentData.skills_scope)) {
        agentData.skills_enabled = false;
      }
    }
    /** Identity, the takedown flag and live secret bindings stay outside version history. */
    const {
      author: _author,
      _id: _docId,
      marketplace: _marketplace,
      secret_tools: _secretTools,
      ...versionData
    } = agentData;
    const timestamp = new Date();
    const initialAgentData = {
      ...agentData,
      /** A new agent has no favourites; the schema has no default, so a counter is only ever written on purpose. */
      favoriteCount: 0,
      versions: [
        {
          ...versionData,
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      ],
      category: (agentData.category as string) || 'general',
      /** Callers that authorized the tools pass resolved names; deriving from the key
       * alone cannot tell a config server's suffix from a real DB server name. */
      mcpServerNames:
        (agentData.mcpServerNames as string[] | undefined) ??
        extractMCPServerNames(agentData.tools as string[] | undefined),
      ...(agentData.mcpServerGrants !== undefined && {
        mcpServerGrants: agentData.mcpServerGrants,
      }),
    };

    /** An agent keeps what its tool resources reference for as long as it lives. */
    if (agentData.author != null) {
      await holdFiles(
        mongoose,
        toolResourceFileIds(agentData),
        holdScope(String(agentData.author)),
        {},
      );
    }
    return await withCodeEnvironmentReferences(
      mongoose,
      codeEnvironmentReferences(agentData),
      async () => {
        const { favoriteCount: _counter, ...created } = (
          await Agent.create(initialAgentData)
        ).toObject() as IAgent;
        return created as IAgent;
      },
      async (createdAgent) => {
        await Agent.deleteOne({ _id: createdAgent._id });
      },
    );
  }

  /**
   * Get an agent document based on the provided search parameter.
   * Without an explicit projection, the unbounded `versions` history is excluded;
   * pass `{}` (or a projection including `versions`) to read the full history.
   */
  const getAgent: GetAgent = async (
    searchParameter: QueryFilter<IAgent>,
    projection: ProjectionType<IAgent> = { versions: 0 },
    options?: { primary?: boolean },
  ): Promise<IAgent | null> => {
    const Agent = mongoose.models.Agent as Model<IAgent>;
    const query = Agent.findOne(searchParameter, projection);
    return await (options?.primary ? query.read('primary') : query).lean<IAgent>();
  };

  async function getExistingAgentIds(ids: string[]): Promise<string[]> {
    const valid = ids.filter(isValidObjectIdString);
    if (valid.length === 0) {
      return [];
    }
    const Agent = mongoose.models.Agent as Model<IAgent>;
    const found = await Agent.find({ _id: { $in: valid } }, { _id: 1 }).lean();
    return found.map((agent) => agent._id.toString());
  }

  /** Remote callers can see names through either agent viewing or remote use. */
  async function getRemoteAgentNames(
    ids: string[],
    tenantId: string | undefined,
    viewer: { userId: string },
  ): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    if (!ids.length) return names;
    const Agent = mongoose.models.Agent as Model<IAgent>;
    const [agents, principals] = await Promise.all([
      Agent.find(
        { id: { $in: ids }, tenantId: tenantId ?? null },
        { id: 1, name: 1, tenantId: 1 },
      ).lean(),
      deps.getUserPrincipals(viewer),
    ]);
    if (!agents.length) return names;
    const visible = await deps.findAccessibleResources(
      principals,
      [ResourceType.AGENT, ResourceType.REMOTE_AGENT],
      PermissionBits.VIEW,
      agents.map((agent) => agent._id),
    );
    const allowed = new Set(visible.map(String));
    for (const agent of agents) {
      if (
        (agent.tenantId ?? undefined) === tenantId &&
        agent.name &&
        allowed.has(String(agent._id))
      )
        names.set(agent.id, agent.name);
    }
    return names;
  }

  /** Storage-neutral display name; user-facing callers supply a viewer to enforce VIEW ACLs. */
  async function getAgentName(
    id: string,
    tenantId?: string,
    viewer?: { userId: string },
  ): Promise<string | undefined> {
    const agent = await getAgent(
      { id, tenantId: tenantId ?? null },
      { name: 1, tenantId: 1, _id: 1 },
    );
    if (!agent || (agent.tenantId ?? undefined) !== tenantId) return undefined;
    if (viewer) {
      const principals = await deps.getUserPrincipals(viewer);
      const visible = await deps.findAccessibleResources(
        principals,
        ResourceType.AGENT,
        PermissionBits.VIEW,
        [agent._id],
      );
      if (visible.length === 0) return undefined;
    }
    return agent.name || undefined;
  }

  /**
   * Get an agent's version history only, without the rest of the document.
   * Returns an empty array when the agent exists but has no versions, or `null`
   * when no agent matches the search parameter.
   */
  async function getAgentVersions(
    searchParameter: QueryFilter<IAgent>,
  ): Promise<IAgent['versions'] | null> {
    const Agent = mongoose.models.Agent as Model<IAgent>;
    const result = await Agent.findOne(searchParameter, { versions: 1, _id: 0 }).lean<
      Pick<IAgent, 'versions'>
    >();
    if (!result) {
      return null;
    }
    return result.versions ?? [];
  }

  /**
   * Get an agent document with a `version` count, excluding the heavy `versions` array.
   * Used when loading the editor so large version histories aren't transferred eagerly.
   * An aggregate ignores the schema's `select: false`, so the favorite counters are
   * excluded here.
   */
  async function getAgentWithVersionCount(
    searchParameter: QueryFilter<IAgent>,
  ): Promise<(IAgent & { version: number }) | null> {
    const Agent = mongoose.models.Agent as Model<IAgent>;
    const [agent] = await Agent.aggregate<IAgent & { version: number }>([
      { $match: searchParameter },
      { $addFields: { version: { $size: { $ifNull: ['$versions', []] } } } },
      { $project: { versions: 0, favoriteCount: 0, favoriteRaisedAt: 0 } },
    ]);
    return agent ?? null;
  }

  /**
   * Get multiple agent documents based on the provided search parameters.
   */
  async function getAgents(
    searchParameter: QueryFilter<IAgent>,
    select?: string | Record<string, number>,
  ): Promise<IAgent[]> {
    const Agent = mongoose.models.Agent as Model<IAgent>;
    return await Agent.find(searchParameter, select).lean<IAgent[]>();
  }

  /**
   * Loads a bounded graph frontier by logical agent ID and optionally applies VIEW ACLs.
   * Storage IDs are used only inside this method and never cross the package boundary.
   */
  async function resolveAgentGraphAccess(
    access: AgentGraphAccess,
  ): Promise<AgentGraphAccessContext> {
    return { [agentGraphAccessContext]: await deps.getUserPrincipals(access) };
  }

  async function getAgentGraphNodes(
    ids: string[],
    access?: AgentGraphAccessContext,
  ): Promise<AgentGraphNode[]> {
    if (ids.length === 0) {
      return [];
    }
    const Agent = mongoose.models.Agent as Model<IAgent>;
    const agents = await Agent.find(
      { id: { $in: ids } },
      {
        _id: 1,
        id: 1,
        provider: 1,
        model: 1,
        tools: 1,
        mcpServerNames: 1,
        agent_ids: 1,
        edges: 1,
        subagents: 1,
        skills: 1,
        skills_enabled: 1,
        skills_scope: 1,
        secret_tools: 1,
      },
    ).lean<
      Array<
        Pick<
          IAgent,
          | '_id'
          | 'id'
          | 'provider'
          | 'model'
          | 'tools'
          | 'mcpServerNames'
          | 'agent_ids'
          | 'edges'
          | 'subagents'
          | 'skills'
          | 'skills_enabled'
          | 'skills_scope'
          | 'secret_tools'
        >
      >
    >();
    let visible = agents;
    if (access != null) {
      const principals = access[agentGraphAccessContext];
      const resourceIds = await deps.findAccessibleResources(
        principals,
        ResourceType.AGENT,
        PermissionBits.VIEW,
        agents.map((agent) => agent._id),
      );
      const allowed = new Set(resourceIds.map(String));
      visible = agents.filter((agent) => allowed.has(String(agent._id)));
    }
    return visible.map(
      ({
        id,
        provider,
        model,
        tools,
        mcpServerNames,
        agent_ids,
        edges,
        subagents,
        skills,
        skills_enabled,
        skills_scope,
        secret_tools,
      }) => ({
        id,
        provider,
        model,
        tools,
        mcpServerNames,
        agent_ids,
        edges,
        subagents,
        ...(skills_enabled != null && { skills_enabled }),
        ...(skills_scope != null && { skills_scope }),
        ...(skills != null && skills.length > 0 && { skills }),
        ...(secret_tools != null && secret_tools.length > 0 && { secret_tools }),
      }),
    );
  }

  /** Every agent referencing `serverName`, the candidate set for agent-mediated MCP access
   *  checks. Index-covered by `mcpServerNames`. */
  async function getAgentsByMCPServerName(
    serverName: string,
  ): Promise<Array<Pick<IAgent, '_id' | 'id' | 'author' | 'mcpServerGrants'>>> {
    const Agent = createAgentModel(mongoose);
    return await Agent.find(
      { mcpServerNames: serverName },
      { id: 1, author: 1, mcpServerGrants: 1 },
    ).lean<Array<Pick<IAgent, '_id' | 'id' | 'author' | 'mcpServerGrants'>>>();
  }

  /** Loads only the fields a models list shows, never the unbounded `versions` history. */
  async function getAgentModelSummaries(
    agentIds: Array<Types.ObjectId | string>,
  ): Promise<AgentModelSummary[]> {
    const Agent = mongoose.models.Agent as Model<IAgent>;
    return await Agent.find(
      { _id: { $in: agentIds } },
      { id: 1, name: 1, description: 1, provider: 1, createdAt: 1 },
    ).lean<AgentModelSummary[]>();
  }

  /** Returns every agent with a non-empty `mcpServerNames`, so access
   *  calculations can start from the (typically small) set of agents that
   *  actually reference MCP servers instead of every accessible agent. */
  async function getAgentsWithMCPServerNames(): Promise<
    Array<Pick<IAgent, '_id' | 'author' | 'mcpServerNames' | 'mcpServerGrants'>>
  > {
    const Agent = mongoose.models.Agent as Model<IAgent>;
    return await Agent.find(
      { mcpServerNames: { $type: 'string' } },
      { author: 1, mcpServerNames: 1, mcpServerGrants: 1 },
    ).lean<Array<Pick<IAgent, '_id' | 'author' | 'mcpServerNames' | 'mcpServerGrants'>>>();
  }

  async function getAgentsWithPlugins(): Promise<AgentPluginSource[]> {
    const Agent = mongoose.models.Agent as Model<IAgent>;
    const agents = await Agent.find(
      { 'plugins.id': { $exists: true } },
      { id: 1, author: 1, plugins: 1 },
    ).lean<Array<Pick<IAgent, '_id' | 'id' | 'author' | 'plugins'>>>();
    return agents.map(({ _id, id, author, plugins = [] }) => ({
      id,
      plugins,
      author: String(author),
      resourceId: String(_id),
    }));
  }

  async function listAgentPluginNumbers(pluginId: string): Promise<number[]> {
    const Agent = mongoose.models.Agent as Model<IAgent>;
    const agents = await Agent.find({ 'plugins.id': pluginId }, { plugins: 1 }).lean<
      Array<Pick<IAgent, 'plugins'>>
    >();
    const numbers = agents.flatMap(({ plugins = [] }) =>
      plugins.flatMap(({ id, version }) => (id === pluginId ? [version] : [])),
    );
    return [...new Set(numbers)];
  }

  /** The hash a version entry records for the metadata of the agent's actions, if it has any. */
  async function hashAgentActions(agentActions: string[] | undefined): Promise<string | null> {
    const actionIds = (agentActions ?? [])
      .map((action) => action.split(actionDelimiter)[1])
      .filter(Boolean);
    if (agentActions == null || actionIds.length === 0) {
      return null;
    }
    const actions = await getActions({ actionId: actionIds }, true);
    return generateActionMetadataHash(
      agentActions,
      actions as Array<{ action_id: string; metadata: Record<string, unknown> | null }>,
    );
  }

  /**
   * Update an agent with new data without overwriting existing properties,
   * or create a new agent if it doesn't exist.
   * When an agent is updated, a copy of the current state will be saved to the versions array.
   */
  function updateAgent(
    searchParameter: QueryFilter<IAgent>,
    updateData: AgentGrantInput,
    options: UpdateAgentOptions & { expectedMCPAccess: ExpectedMCPAccess },
  ): Promise<IAgent>;
  function updateAgent(
    searchParameter: QueryFilter<IAgent>,
    updateData: AgentGrantInput,
    options?: UpdateAgentOptions,
  ): Promise<IAgent | null>;
  async function updateAgent(
    searchParameter: QueryFilter<IAgent>,
    updateData: AgentGrantInput,
    options: UpdateAgentOptions = {},
  ): Promise<IAgent | null> {
    const Agent = mongoose.models.Agent as Model<IAgent>;
    const { updatingUserId = null, forceVersion = false, skipVersioning = false } = options;
    const mongoOptions = { returnDocument: 'after', upsert: false } satisfies QueryOptions;
    /** Set when the update would snapshot a version identical to the newest one. The write
     *  still lands; only the `versions` entry is dropped. */
    let suppressedVersionEntry = false;

    const currentAgent = await Agent.findOne(searchParameter);
    const fenced = Boolean(
      options.preserveMCPAccess || options.expectedMCPAccess || options.expectedTools,
    );
    if (!currentAgent && fenced) {
      throw new AgentRevisionConflictError('Agent changed during update; reload and try again');
    }
    const currentRevision = (currentAgent as (IAgent & { updatedAt: Date }) | null)?.updatedAt;
    if (currentAgent) {
      const currentObject = currentAgent.toObject() as unknown as Record<string, unknown>;
      const versions = currentObject.versions;
      const versionData = toVersionState(currentObject);
      const { $push, $pull, $addToSet, $unset, ...directUpdates } = updateData;
      const snapshot = options.snapshotIfMissing && Object.keys(updateData).length === 0;
      if (snapshot && Array.isArray(versions)) {
        for (let i = versions.length - 1; i >= 0; i--) {
          const version = versions[i];
          if (
            isDeepStrictEqual(
              version.instructionsPrompt ?? null,
              versionData.instructionsPrompt ?? null,
            ) &&
            matchesAgentFields(version, versionData, isDeepStrictEqual)
          ) {
            return currentAgent.toObject();
          }
        }
      }

      /** Self-heal: drop allowlist ids whose skill no longer exists in the
       *  database or the external registry.
       *  A dangling id keeps the allowlist non-empty while scoping the
       *  runtime catalog to an empty intersection, silently disabling
       *  skills for the agent. When pruning empties a non-empty allowlist,
       *  fail closed and disable skills: empty + enabled means the full
       *  catalog, and hygiene must never widen scope. (An explicit user
       *  `skills: []` submission skips this branch and keeps the
       *  full-catalog semantics.)
       *
       *  An `all` or `selected` scope opts out, from the payload or the
       *  stored document, because it already defines what an empty allowlist
       *  means. See `requiresSkillsDisable`. */
      if (Array.isArray(directUpdates.skills) && directUpdates.skills.length > 0) {
        const prunedSkills = await filterExistingSkillIds(
          mongoose,
          directUpdates.skills as string[],
          isExternalSkillId,
        );
        directUpdates.skills = prunedSkills;
        updateData.skills = prunedSkills;
        const effectiveScope =
          (directUpdates as Record<string, unknown>).skills_scope ?? currentObject.skills_scope;
        if (prunedSkills.length === 0 && requiresSkillsDisable(effectiveScope)) {
          directUpdates.skills_enabled = false;
          updateData.skills_enabled = false;
        }
      }

      // Sync MCP indexes when tools are updated
      if ((directUpdates as Record<string, unknown>).tools !== undefined) {
        /** Callers that authorized the tools pass resolved names; deriving from the key
         * alone cannot tell a config server's suffix from a real DB server name. */
        const supplied = (directUpdates as Record<string, unknown>).mcpServerNames as
          | string[]
          | undefined;
        const mcpServerNames =
          !options.preserveMCPAccess && supplied !== undefined
            ? supplied
            : rebuildMCPServerNames(
                (directUpdates as Record<string, unknown>).tools as string[],
                (currentAgent.mcpServerNames as string[] | undefined) ?? [],
                options.preserveMCPAccess,
              );
        (directUpdates as Record<string, unknown>).mcpServerNames = mcpServerNames;
        updateData.mcpServerNames = mcpServerNames;
        const suppliedGrants = directUpdates.mcpServerGrants;
        const grants =
          !options.preserveMCPAccess && suppliedGrants !== undefined
            ? suppliedGrants
            : currentAgent.mcpServerGrants?.filter((grant) => mcpServerNames.includes(grant.name));
        if (grants !== undefined) {
          directUpdates.mcpServerGrants = grants;
          updateData.mcpServerGrants = grants;
        }
      }

      const actionsHash = await hashAgentActions(currentAgent.actions).catch((error) => {
        logger.error('Error fetching actions for hash generation:', error);
        return null;
      });

      const shouldCreateVersion =
        !skipVersioning &&
        (snapshot ||
          forceVersion ||
          Object.keys(directUpdates).length > 0 ||
          $push ||
          $pull ||
          $addToSet ||
          $unset);

      if (shouldCreateVersion) {
        const duplicateVersion = isDuplicateVersion(
          updateData,
          versionData,
          versions as Record<string, unknown>[],
          actionsHash,
        );
        /** A duplicate snapshot adds no history, but the write itself must still land: the
         *  document is regularly not equal to its newest version, because `$push`/`$pull`/
         *  `$addToSet` snapshot the pre-update state and `skipVersioning` snapshots nothing.
         *  `isDuplicateVersion` compares direct updates only, so it cannot speak for an
         *  update that also carries an operator that lands a change; suppressing there
         *  would apply a change no version records. An operator that changes nothing, the
         *  shape of an idempotent retry, leaves the snapshot a genuine duplicate. */
        const mutatesOutsideSnapshot = operatorsMutateDocument(
          currentObject,
          $push,
          $pull,
          $addToSet,
          $unset,
        );
        if (duplicateVersion && !forceVersion && !mutatesOutsideSnapshot) {
          suppressedVersionEntry = true;
          /** Every operator that reaches here was judged unable to change the document,
           *  and for `$addToSet` that reading came from a document fetched before the
           *  write, so it cannot bind a concurrent one: a `$pull` landing in between would
           *  leave this update re-adding the value with no version entry to record it.
           *  Drop what was judged a no-op rather than race it, so the suppressed write
           *  carries no operator at all and is true by construction instead of true only
           *  while nothing else writes first. */
          delete updateData.$addToSet;
          delete updateData.$push;
          delete updateData.$pull;
          delete updateData.$unset;
        }
      }

      const versionEntry: Record<string, unknown> = {
        ...versionData,
        ...directUpdates,
        updatedAt: new Date(),
      };
      if (hasOperatorKeys($unset)) {
        for (const path of Object.keys($unset as Record<string, unknown>)) {
          deleteDocumentPath(versionEntry, path);
        }
      }

      if (actionsHash) {
        versionEntry.actionsHash = actionsHash;
      }

      if (updatingUserId) {
        versionEntry.updatedBy = new mongoose.Types.ObjectId(updatingUserId);
      }

      if (shouldCreateVersion && !suppressedVersionEntry) {
        updateData.$push = {
          ...(($push as Record<string, unknown>) || {}),
          versions: versionEntry,
        };
      }
    }

    const nextEnvironmentIds = codeEnvironmentReferences({
      ...updateData,
      ...(typeof updateData.$set === 'object' && updateData.$set != null ? updateData.$set : {}),
    });
    for (const operator of ['$push', '$addToSet']) {
      const update = updateData[operator] as { code_environment_ids?: unknown } | undefined;
      const values = update?.code_environment_ids;
      const added =
        values != null && typeof values === 'object' && '$each' in values
          ? (values as { $each: unknown }).$each
          : values;
      nextEnvironmentIds.push(
        ...codeEnvironmentReferences({
          code_environment_ids: Array.isArray(added) ? added : [added],
        }),
      );
    }
    let updateFilter = searchParameter;
    if (currentAgent && (nextEnvironmentIds.length > 0 || options.preserveMCPAccess)) {
      updateFilter = { ...searchParameter, _id: currentAgent._id, updatedAt: currentRevision };
    }
    if (currentAgent && options.preserveMCPAccess) {
      const priorNames = currentAgent.mcpServerNames ?? [];
      /** Timestamps can collide within a millisecond; bind the actual grants being retained. */
      updateFilter = {
        $and: [
          updateFilter,
          priorNames.length > 0
            ? { mcpServerNames: priorNames }
            : { $or: [{ mcpServerNames: [] }, { mcpServerNames: null }] },
        ],
      };
    }
    if (options.expectedMCPAccess) {
      const { names, updatedAt } = options.expectedMCPAccess;
      updateFilter = {
        $and: [
          updateFilter,
          ...(updatedAt ? [{ updatedAt }] : []),
          names.length > 0
            ? { mcpServerNames: names }
            : { $or: [{ mcpServerNames: [] }, { mcpServerNames: null }] },
        ],
      };
    }
    if (options.expectedTools) {
      /** Two saves in one millisecond pass the `updatedAt` check; the tool list does not. */
      const tools = options.expectedTools;
      updateFilter = {
        $and: [
          updateFilter,
          tools.length > 0 ? { tools } : { $or: [{ tools: [] }, { tools: null }] },
        ],
      };
    }
    if (currentAgent?.author != null) {
      await holdFiles(
        mongoose,
        toolResourceFileIds(updateData),
        holdScope(String(currentAgent.author)),
        {},
      );
    }
    const updatedAgent = await withCodeEnvironmentReferences(
      mongoose,
      nextEnvironmentIds,
      async () =>
        (await Agent.findOneAndUpdate(
          updateFilter,
          updateData,
          mongoOptions,
        ).lean()) as IAgent | null,
      async (agentAfterUpdate, lostEnvironmentId) => {
        if (agentAfterUpdate == null) return;
        if (currentAgent == null) return;
        await restoreAgentAfterReferenceLoss(
          Agent,
          agentAfterUpdate,
          currentAgent.toObject() as IAgent,
          lostEnvironmentId,
        );
      },
    );

    if (currentAgent && fenced && !updatedAgent) {
      throw new AgentRevisionConflictError('Agent changed during update; reload and try again');
    }

    /** `version` is a response-only field holding the count of `versions`. It is reported
     *  here so a suppressed entry keeps the shape callers saw before the write was fixed.
     *  It answers "was a version recorded", never "did the update apply". The two stopped
     *  being the same question once a suppressed update started landing. */
    if (updatedAgent && suppressedVersionEntry) {
      (updatedAgent as IAgent & { version?: number }).version = updatedAgent.versions?.length ?? 0;
    }

    return updatedAgent;
  }

  /** Updates only the stored avatar metadata; maintenance must not advance list cursors. */
  async function updateAgentAvatar({
    id,
    avatar,
    previousAvatar,
  }: {
    id: string;
    avatar: { filepath: string; source: string };
    previousAvatar?: { filepath: string; source: string } | null;
  }): Promise<boolean> {
    const Agent = mongoose.models.Agent as Model<IAgent>;
    const searchParameter: QueryFilter<IAgent> = { id };
    if (previousAvatar === null) {
      searchParameter.avatar = null;
    } else if (previousAvatar !== undefined) {
      searchParameter['avatar.filepath'] = previousAvatar.filepath;
      searchParameter['avatar.source'] = previousAvatar.source;
    }
    const result = await Agent.updateOne(
      searchParameter,
      { $set: { avatar } },
      { timestamps: false },
    );
    return result.matchedCount > 0;
  }

  /**
   * Modifies an agent with the resource file id.
   */
  async function addAgentResourceFile({
    agent_id,
    tool_resource,
    file_id,
    updatingUserId,
    authorizedAgentObjectId,
  }: {
    agent_id: string;
    tool_resource: string;
    file_id: string;
    updatingUserId?: string;
    authorizedAgentObjectId?: string;
  }): Promise<IAgent> {
    if (typeof agent_id !== 'string' || !agent_id || !isAgentToolResourceKey(tool_resource)) {
      throw new Error('Invalid agent resource link');
    }
    const current = await getAgent({ id: agent_id });
    if (
      !current ||
      (authorizedAgentObjectId && current._id.toString() !== authorizedAgentObjectId)
    ) {
      throw new Error('Agent not found for adding resource file');
    }
    const fileIdsPath = `tool_resources.${tool_resource}.file_ids`;
    const agent = await updateAgent(
      { id: agent_id, _id: current._id },
      { $addToSet: { tools: tool_resource, [fileIdsPath]: file_id } },
      /** A full snapshot per file grows the document with the square of the file count,
       *  toward MongoDB's 16 MB limit. */
      { updatingUserId, skipVersioning: true },
    );
    if (!agent) {
      throw new Error('Agent not found for adding resource file');
    }
    return agent;
  }

  /**
   * Removes multiple resource files from an agent using atomic operations.
   */
  async function removeAgentResourceFiles({
    agent_id,
    files,
  }: {
    agent_id: string;
    files: Array<{ tool_resource: string; file_id: string }>;
  }): Promise<IAgent> {
    const Agent = mongoose.models.Agent as Model<IAgent>;
    const searchParameter = { id: agent_id };

    const filesByResource = files.reduce(
      (acc: Record<string, string[]>, { tool_resource, file_id }) => {
        if (!acc[tool_resource]) {
          acc[tool_resource] = [];
        }
        acc[tool_resource].push(file_id);
        return acc;
      },
      {},
    );

    const pullAllOps: Record<string, string[]> = {};
    for (const [resource, fileIds] of Object.entries(filesByResource)) {
      const fileIdsPath = `tool_resources.${resource}.file_ids`;
      pullAllOps[fileIdsPath] = fileIds;
    }

    const updatePullData = { $pullAll: pullAllOps };
    const agentAfterPull = (await Agent.findOneAndUpdate(searchParameter, updatePullData, {
      returnDocument: 'after',
    }).lean()) as IAgent | null;

    if (!agentAfterPull) {
      const agentExists = await getAgent(searchParameter);
      if (!agentExists) {
        throw new Error('Agent not found for removing resource files');
      }
      throw new Error('Failed to update agent during file removal (pull step)');
    }

    return agentAfterPull;
  }

  /**
   * Removes the given file_ids from every agent's `tool_resources.*.file_ids`
   * so file deletion cannot leave orphaned stubs behind (see issue #12776).
   *
   * Only ids that no File document holds are removed. `file_id` is not unique on its own, so a
   * record another owner keeps under the same id still backs that owner's agent references. The
   * lookup runs in the caller's tenant scope like the update below, and a failed lookup rejects
   * before any agent is touched instead of reading as "no holder".
   */
  async function removeAgentResourceFilesFromAllAgents({
    file_ids,
  }: {
    file_ids: string[];
  }): Promise<{ matchedCount: number; modifiedCount: number }> {
    if (!file_ids || file_ids.length === 0) {
      return { matchedCount: 0, modifiedCount: 0 };
    }

    const File = mongoose.models.File as Model<IMongoFile>;
    const held = new Set(await File.distinct('file_id', { file_id: { $in: file_ids } }));
    const orphaned = file_ids.filter((fileId) => !held.has(fileId));
    if (orphaned.length === 0) {
      return { matchedCount: 0, modifiedCount: 0 };
    }

    const Agent = mongoose.models.Agent as Model<IAgent>;

    const orQuery = TOOL_RESOURCE_KEYS.map((key) => ({
      [`tool_resources.${key}.file_ids`]: { $in: orphaned },
    }));

    const pullAllOps = TOOL_RESOURCE_KEYS.reduce<Record<string, string[]>>((acc, key) => {
      acc[`tool_resources.${key}.file_ids`] = orphaned;
      return acc;
    }, {});

    const result = await Agent.updateMany({ $or: orQuery }, { $pullAll: pullAllOps });
    return {
      matchedCount: result.matchedCount ?? 0,
      modifiedCount: result.modifiedCount ?? 0,
    };
  }

  /**
   * Reports which of the given file_ids keep a reference once the caller's own is removed, so a
   * caller can tell a last reference from a shared one.
   *
   * The unit of a reference is the `(agent, tool_resource)` pair rather than the agent:
   * `addAgentResourceFile` stores `file_ids` per resource, so one agent can hold the same file under
   * both `file_search` and `context`, and removing it from one leaves the other needing the bytes.
   * `excludeToolResource` narrows the exclusion to the pair being removed; omitting it excludes the
   * whole agent.
   *
   * The agent is excluded by `_id`, because `id` is unique only together with `tenantId`: matching on
   * `id` alone would skip another tenant's agent of the same name and call its file unreferenced.
   *
   * Duplicating an agent copies `file_ids` rather than the files behind them, so one file record
   * can back two agents; destroying its bytes on behalf of one agent would empty the other. This
   * is deliberately not scoped by tenant: a reference is a reference, whoever holds it.
   */
  async function getSharedResourceFileIds({
    file_ids,
    excludeAgentObjectId,
    excludeToolResource,
  }: {
    file_ids: string[];
    excludeAgentObjectId?: string;
    excludeToolResource?: string;
  }): Promise<string[]> {
    if (!file_ids || file_ids.length === 0) {
      return [];
    }

    const Agent = mongoose.models.Agent as Model<IAgent>;
    const requested = new Set(file_ids);
    const searchParameter: QueryFilter<IAgent> = {
      $or: TOOL_RESOURCE_KEYS.map((key) => ({
        [`tool_resources.${key}.file_ids`]: { $in: file_ids },
      })),
    };

    const agents = await Agent.find(searchParameter, { _id: 1, tool_resources: 1 }).lean();
    const shared = new Set<string>();
    for (const agent of agents) {
      const isExcludedAgent =
        excludeAgentObjectId != null && String(agent._id) === excludeAgentObjectId;
      for (const key of TOOL_RESOURCE_KEYS) {
        if (isExcludedAgent && (excludeToolResource == null || key === excludeToolResource)) {
          continue;
        }
        const fileIds = agent.tool_resources?.[key]?.file_ids;
        if (fileIds == null) {
          continue;
        }
        for (const fileId of fileIds) {
          if (requested.has(fileId)) {
            shared.add(fileId);
          }
        }
      }
    }

    return [...shared];
  }

  /** Users whose favorites match, read only when their cached auth documents need evicting. */
  async function findFavoriteHolders(filter: QueryFilter<unknown>): Promise<string[]> {
    if (!isAuthUserDocCacheEnabled()) {
      return [];
    }
    const ids = await (mongoose.models.User as Model<unknown>).distinct('_id', filter);
    return ids.map(String);
  }

  async function removeActionCredentials(ids: string[], tenantId: string | null): Promise<void> {
    if (!ids.length) return;
    const Action = mongoose.models.Action;
    const Token = mongoose.models.Token;
    const actions = await Action.find({ agent_id: { $in: ids }, tenantId })
      .select('action_id')
      .lean();
    await Promise.all(
      actions.flatMap((action) => {
        const escaped = (action.action_id as string).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return [
          Token.deleteMany({
            type: 'oauth',
            tenantId,
            identifier: { $regex: `^[^:]+:${escaped}$` },
          }),
          Token.deleteMany({
            type: 'oauth_refresh',
            tenantId,
            identifier: { $regex: `^[^:]+:${escaped}:refresh$` },
          }),
        ];
      }),
    );
    await Action.deleteMany({ agent_id: { $in: ids }, tenantId });
  }

  /** The secrets of agents that are being deleted, in the agents' own tenant. */
  async function removeAgentSecrets(ids: string[], tenantId: string | null): Promise<void> {
    if (!ids.length) return;
    const { AgentSecret, OwnAgentSecret } = mongoose.models;
    const query = { agentId: { $in: ids }, tenantId };
    await Promise.all([AgentSecret.deleteMany(query), OwnAgentSecret.deleteMany(query)]);
  }

  /**
   * Deletes an agent based on the provided search parameter.
   */
  async function deleteAgent(searchParameter: QueryFilter<IAgent>): Promise<IAgent | null> {
    const Agent = mongoose.models.Agent as Model<IAgent>;
    const User = mongoose.models.User as Model<unknown>;
    let agent = await Agent.findOne(searchParameter);
    if (agent) {
      await removeActionCredentials([agent.id], agent.tenantId ?? null);
      await removeAgentSecrets([agent.id], agent.tenantId ?? null);
      /** A marketplace copy lets go of the skills it keeps on before it goes, so a failure keeps it for the retry. */
      let released: boolean | undefined;
      try {
        released = await releaseSkillActivations(skillLease, mongoose, agent.author, [
          agent._id.toString(),
        ]);
      } finally {
        if (released !== false) {
          await evictAuthUserDocsForUsers(deps.getCache, [agent.author]);
        }
      }
      /** Keep the agent and its permissions discoverable for retry until cleanup succeeds. */
      try {
        /** A listing keeps its versions when its source goes, but can no longer cut new ones. */
        await createListingMethods(mongoose).detachListingSource({
          type: ResourceType.AGENT,
          id: agent._id,
        });
        await untrackInstalls(mongoose, ResourceType.AGENT, [agent._id]);
      } catch {
        throw new Error('Failed to remove marketplace references');
      }
      agent = await Agent.findOneAndDelete({ _id: agent._id });
      if (!agent) return null;
      /** One can be saved up to here. A later save finds no agent and takes it back. */
      await removeAgentSecrets([agent.id], agent.tenantId ?? null);
      const { id, tenantId } = agent;
      await endWaitingRuns(mongoose, { agentIds: [id], tenantId }, 'START_DENIED');
      await purgeUsage(mongoose, 'agent', [agent.id], agent.tenantId ?? null);
      const deletedAgent = agent as unknown as { id: string; tenantId?: string };
      /* The agent is gone and a repeat cannot find it, so this cannot fail the request. */
      try {
        await Promise.all([
          removeAllPermissions({
            resourceType: ResourceType.AGENT,
            resourceId: agent._id,
          }),
          removeAllPermissions({
            resourceType: ResourceType.REMOTE_AGENT,
            resourceId: agent._id,
          }),
        ]);
      } catch (error) {
        logger.error('[deleteAgent] Error removing agent permissions', error);
      }
      try {
        await removeAgentIdsFromEdges(Agent, [deletedAgent.id], deletedAgent.tenantId ?? null);
      } catch (error) {
        logger.error('[deleteAgent] Error removing agent references', error);
      }
      try {
        const favoritesFilter = {
          ...(deletedAgent.tenantId !== undefined ? { tenantId: deletedAgent.tenantId } : {}),
          'favorites.agentId': deletedAgent.id,
        };
        const holders = await findFavoriteHolders(favoritesFilter);
        await User.updateMany(favoritesFilter, {
          $pull: { favorites: { agentId: deletedAgent.id } },
        });
        await evictAuthUserDocsForUsers(deps.getCache, holders);
      } catch (error) {
        logger.error('[deleteAgent] Error removing agent from user favorites', error);
      }
    }
    return agent ? (agent.toObject() as IAgent) : null;
  }

  /**
   * Deletes agents solely owned by the user and cleans up their ACLs.
   * Agents with other owners are left intact; the caller is responsible for
   * removing the user's own ACL principal entries separately.
   *
   * Also handles legacy (pre-ACL) agents that only have the author field set,
   * ensuring they are not orphaned if no permission migration has been run.
   */
  async function deleteUserAgents(userId: string, cleanPictures?: CleanPictures): Promise<void> {
    const Agent = mongoose.models.Agent as Model<IAgent>;
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    const User = mongoose.models.User as Model<unknown>;

    try {
      const userObjectId = new mongoose.Types.ObjectId(userId);
      const soleOwnedObjectIds = await getSoleOwnedResourceIds(userObjectId, [
        ResourceType.AGENT,
        ResourceType.REMOTE_AGENT,
      ]);

      const authoredAgents = await Agent.find({ author: userObjectId })
        .select('id _id tenantId')
        .lean();

      const migratedEntries =
        authoredAgents.length > 0
          ? await AclEntry.find({
              resourceType: { $in: [ResourceType.AGENT, ResourceType.REMOTE_AGENT] },
              resourceId: { $in: authoredAgents.map((a) => a._id) },
            })
              .select('resourceId')
              .lean()
          : [];
      const migratedIds = new Set(migratedEntries.map((e) => e.resourceId.toString()));
      const legacyAgents = authoredAgents.filter((a) => !migratedIds.has(a._id.toString()));

      const soleOwnedAgents =
        soleOwnedObjectIds.length > 0
          ? await Agent.find({ _id: { $in: soleOwnedObjectIds } })
              .select('id _id tenantId')
              .lean()
          : [];

      const allAgents = [...soleOwnedAgents, ...legacyAgents];
      /** Sole-owned ids whose agent is already gone: ACLs left by an interrupted earlier attempt. */
      const aclResourceIds = [...soleOwnedObjectIds, ...legacyAgents.map((a) => a._id)];

      if (aclResourceIds.length === 0) {
        return;
      }

      const agentObjectIds = allAgents.map((agent) => agent._id);
      /** Agent ids are unique per tenant only, so reference cleanup runs once per agent tenant. */
      const idsByTenant = new Map<string | null, string[]>();
      for (const agent of allAgents) {
        const tenant = agent.tenantId ?? null;
        const bucket = idsByTenant.get(tenant);
        if (bucket) {
          bucket.push(agent.id);
        } else {
          idsByTenant.set(tenant, [agent.id]);
        }
      }
      /** Reference cleanup precedes the irreversible delete, so a failure keeps the agent discoverable for retry. */
      for (const [tenant, tenantAgentIds] of idsByTenant) {
        await removeAgentIdsFromEdges(Agent, tenantAgentIds, tenant);
        const favoritesFilter = { tenantId: tenant, 'favorites.agentId': { $in: tenantAgentIds } };
        const holders = await findFavoriteHolders(favoritesFilter);
        await User.updateMany(favoritesFilter, {
          $pull: { favorites: { agentId: { $in: tenantAgentIds } } },
        });
        await evictAuthUserDocsForUsers(deps.getCache, holders);
      }

      for (const [tenant, ids] of idsByTenant) {
        await removeActionCredentials(ids, tenant);
        await removeAgentSecrets(ids, tenant);
      }
      let released: boolean | undefined;
      try {
        released = await releaseSkillActivations(
          skillLease,
          mongoose,
          userObjectId,
          aclResourceIds.map((id) => id.toString()),
        );
      } finally {
        if (released !== false) {
          await evictAuthUserDocsForUsers(deps.getCache, [userId]);
        }
      }
      await createListingMethods(mongoose).detachListingSources(ResourceType.AGENT, aclResourceIds);
      await untrackInstalls(mongoose, ResourceType.AGENT, aclResourceIds);
      const targets = { _id: { $in: agentObjectIds } };
      const pictures = cleanPictures
        ? await Agent.find(targets)
            .select('id tenantId avatar versions.avatar')
            .lean<AgentPictures[]>()
        : [];
      await Agent.deleteMany(targets);
      await cleanPictures?.(pictures);
      for (const [tenantId, agentIds] of idsByTenant) {
        await removeAgentSecrets(agentIds, tenantId);
        await endWaitingRuns(mongoose, { agentIds, tenantId }, 'START_DENIED');
        await purgeUsage(mongoose, 'agent', agentIds, tenantId);
      }
      /** ACL entries are the retry discovery key for sole-owned agents, so they go last. */
      await AclEntry.deleteMany({
        resourceType: { $in: [ResourceType.AGENT, ResourceType.REMOTE_AGENT] },
        resourceId: { $in: aclResourceIds },
      });
    } catch (error) {
      logger.error('[deleteUserAgents] General error:', error);
      throw error;
    }
  }

  /**
   * Get agents by accessible IDs with cursor pagination. Pass `accessibleIds: null`
   * only after a management-capability check, with the authenticated tenantId
   * (or null for legacy agents); `[]` and omitted IDs match nothing.
   * Defaults to the most-recently-edited order and a 100-page limit (max 1000);
   * pass `limit: null` to opt out entirely. Other sort modes preserve the projection.
   */
  async function getListAgentsByAccess({
    accessibleIds = [],
    otherParams = {},
    tenantId,
    limit = 100,
    after = null,
    includeSkillConfig = false,
    includeExecutionConfig = false,
    includeRuntime = false,
    summary = false,
    ability,
    excluded,
    sharedFrom,
    includeActions = false,
    sort: sortInput = 'recent',
  }: {
    accessibleIds?: Array<Types.ObjectId | string> | null;
    otherParams?: Record<string, unknown>;
    tenantId?: string | null;
    limit?: number | null;
    after?: string | null;
    includeSkillConfig?: boolean;
    includeExecutionConfig?: boolean;
    summary?: boolean;
    ability?: AgentAbility;
    excluded?: string[];
    sharedFrom?: string;
    /** Adds the id of the runtime an agent is bound to. It is for the server, never for a viewer. */
    includeRuntime?: boolean;
    /** Adds attached `actions` refs for internal edit-scoped callers such as `GET /agents/actions`. */
    includeActions?: boolean;
    sort?: AgentListSortOption;
  }): Promise<{
    object: string;
    data: Array<Record<string, unknown>>;
    first_id: string | null;
    last_id: string | null;
    has_more: boolean;
    after: string | null;
  }> {
    const Agent = mongoose.models.Agent as Model<IAgent>;
    const isPaginated = limit !== null && limit !== undefined;
    const normalizedLimit = isPaginated
      ? Math.min(Math.max(1, parseInt(String(limit)) || 20), 1000)
      : null;
    // The HTTP layer allowlists `sort`, but this method is also called directly by
    // internal callers, and everything below indexes `AGENT_SORT_CONFIG` by it.
    const sort: AgentListSortOption = AGENT_SORT_CONFIG[sortInput] != null ? sortInput : 'recent';

    const baseQuery: Record<string, unknown> = {
      ...otherParams,
      ...(accessibleIds === null
        ? { tenantId: tenantId ?? null }
        : { _id: { $in: accessibleIds } }),
    };

    // `.find()` casts query values against the schema automatically; the aggregate
    // branch below builds a raw `$match` stage, which does not. Cast unconditionally
    // (both branches) so this stays true even if the `.find()` branch changes later.
    if (typeof baseQuery.author === 'string') {
      baseQuery.author = new mongoose.Types.ObjectId(baseQuery.author);
    }

    const aggregate =
      sort === 'author' || sort === 'name' || (summary && sort === 'recent' && after);
    if (aggregate && accessibleIds) {
      baseQuery._id = { $in: accessibleIds.map((id) => new mongoose.Types.ObjectId(id)) };
    }
    if (sharedFrom) {
      baseQuery.author = { $ne: new mongoose.Types.ObjectId(sharedFrom) };
    }
    if (excluded?.length) {
      baseQuery.$and = [{ _id: { $nin: excluded.map((id) => new mongoose.Types.ObjectId(id)) } }];
    }
    if (summary && ability) {
      baseQuery.$expr = { $in: [ability, abilities] };
    }

    const projection: Record<string, 1 | typeof abilities> = {
      id: 1,
      _id: 1,
      name: 1,
      avatar: 1,
      author: 1,
      description: 1,
      conversation_starters: 1,
      updatedAt: 1,
      createdAt: 1,
      category: 1,
      support_contact: 1,
      is_promoted: 1,
    };

    if (includeRuntime) {
      projection['sdk_runtime.id'] = 1;
    }

    if (summary) {
      projection.abilities = abilities;
    } else {
      if (includeActions) {
        projection.actions = 1;
        projection.tools = 1;
      }

      if (includeSkillConfig) {
        projection.skills = 1;
        projection.skills_enabled = 1;
        projection.skill_authoring_enabled = 1;
        projection.skills_scope = 1;
      }
      if (includeExecutionConfig) {
        projection.tools = 1;
        projection.stateful_code_sessions = 1;
        projection.code_environment_id = 1;
        projection.code_workspace_id = 1;
        projection.code_additional_workspace_ids = 1;
        projection.code_environment_ids = 1;
        projection.repositoryInstructions = 1;
        projection.agent_ids = 1;
        projection['edges.from'] = 1;
        projection['edges.to'] = 1;
        projection['subagents.enabled'] = 1;
        projection['subagents.graphsEnabled'] = 1;
        projection['subagents.agent_ids'] = 1;
        projection['subagents.graphs.agent_ids'] = 1;
      }
    }

    const finalizeAgent = (agent: Record<string, unknown>): Record<string, unknown> => {
      if (!summary && includeExecutionConfig) {
        agent.tools =
          Array.isArray(agent.tools) && agent.tools.includes(EToolResources.execute_code)
            ? [EToolResources.execute_code]
            : [];
      }
      if (agent.author) {
        agent.author = (agent.author as Types.ObjectId).toString();
      }
      return agent;
    };

    /** Removes internal sort fields after the mode-specific cursor is built. */
    const buildEnvelope = (
      data: Array<Record<string, unknown>>,
      hasMore: boolean,
      nextCursor: string | null,
    ) => {
      for (const agent of data) {
        for (const field of INTERNAL_SORT_FIELDS) {
          delete agent[field];
        }
      }

      return {
        object: 'list',
        data,
        first_id: data.length > 0 ? (data[0].id as string) : null,
        last_id: data.length > 0 ? (data[data.length - 1].id as string) : null,
        has_more: hasMore,
        after: nextCursor,
      };
    };

    /** A cursor that cannot be honored is an error, never a page-one restart. */
    const readCursor = (): AgentSortCursor | null => {
      if (!after) {
        return null;
      }
      const decoded = decodeAgentSortCursor(after, sort);
      if (decoded.kind === 'usable') {
        return decoded.cursor;
      }
      throw new AgentSortCursorError(decoded.kind);
    };

    if (accessibleIds?.length === 0) {
      readCursor();
      return buildEnvelope([], false, null);
    }

    /**
     * Pages an author-ordered walk from an order held for its length. The order is the agents in
     * author order and nothing else: building it joins every accessible agent to its owner, so
     * the first page of a walk builds it afresh and holds it, and the pages after it only read
     * it, find the cursor's agent in it, and resolve authors for the one page they return.
     *
     * A cursor names the order that served its page by fingerprint, and a page resumes by position
     * only in that order. A scope holds the few most recent distinct orders its walks built, so a
     * walk keeps its own while another walk of the scope starts from changed data. Once its order
     * has been pushed out, has expired, or never reached this process, the page is served by the
     * pipeline that resumes by the cursor's author key, as every walk was before orders were held.
     * A page never resumes by position in an order its cursor did not come from, because the
     * agent at that position may since have moved.
     *
     * The cache is an accelerator and never the authority. A missing, unreadable or failing
     * store, an order too large to hold, a filter that cannot be keyed, a cursor that names an
     * order that is not held, and a cursor whose agent is no longer in its order all return
     * `null`, and the caller runs the pipeline that resolves everything from the database.
     *
     * Staleness is limited to the walk: while its order is held, a rename or an ownership transfer
     * after the first page does not move an agent within the walk under way, and the next walk
     * starts from fresh data. The agents come back through the same filter on every page, so one
     * deleted or no longer matching since is left out, and the key names the viewer's accessible
     * ids, so a change in access starts a new order rather than reusing the old one.
     */
    const listFromCachedAuthorOrder = async (
      stages: PipelineStage[],
      cursor: AgentSortCursor | null,
    ): Promise<ReturnType<typeof buildEnvelope> | null> => {
      const store = deps.getCache?.(CacheKeys.AGENT_AUTHOR_ORDER);
      if (store == null || !isPaginated || !normalizedLimit) {
        return null;
      }
      const named = cursor?.order;
      if (cursor != null && named === undefined) {
        /* The page that issued this cursor was not served from a held order, so there is none
           to resume in; the cursor's author key says where it was. */
        return null;
      }
      const scope = authorOrderScopeKey({
        tenantId,
        query: baseQuery,
        version: AGENT_SORT_CONFIG.author.version,
      });
      if (scope === undefined) {
        return null;
      }
      const maxIds = deps.authorOrder?.maxIds ?? AUTHOR_ORDER_MAX_IDS;

      const readRecord = async (key: string): Promise<unknown> => {
        try {
          return await store.get(key);
        } catch (error) {
          logger.warn('[getListAgentsByAccess] Author order cache read failed', error);
          return undefined;
        }
      };
      const writeRecord = async (
        key: string,
        record: AuthorOrderRecord | AuthorOversizeRecord,
      ): Promise<void> => {
        try {
          await store.set(key, record);
        } catch (error) {
          logger.warn('[getListAgentsByAccess] Author order cache write failed', error);
        }
      };
      /** `null` when the scope holds more agents than an order may. */
      const buildOrder = async (): Promise<string | null> => {
        const rows = (await Agent.aggregate([
          { $match: baseQuery },
          ...stages,
          { $project: { _id: 1, authorSortKey: 1 } },
          { $sort: { authorSortKey: 1, _id: 1 } },
          { $limit: maxIds + 1 },
        ])) as Array<{ _id: Types.ObjectId }>;
        return rows.length > maxIds ? null : packIds(rows.map((row) => String(row._id)));
      };

      /* A walk's first page always starts from the database and holds what it builds; a later
         page reads the order its cursor names, and never builds one to resume in. */
      let order: string;
      let fingerprint: string;
      if (named === undefined) {
        if (isAuthorOversize(await readRecord(authorOversizeKey(scope)))) {
          /* A scope this size is not retried until the mark expires, rather than at every walk. */
          return null;
        }
        const built = await buildOrder();
        if (built == null) {
          await writeRecord(authorOversizeKey(scope), { v: 1, oversize: true });
          return null;
        }
        order = built;
        fingerprint = orderFingerprint(built);
        /* The orders other walks of this scope are still reading stay beside the new one. */
        await writeRecord(
          scope,
          holdAuthorOrder(await readRecord(scope), { id: fingerprint, ids: built }),
        );
      } else {
        const held = findAuthorOrder(await readRecord(scope), named);
        if (held == null) {
          return null;
        }
        order = held;
        fingerprint = named;
      }
      const boundaryAt =
        cursor == null ? -1 : indexOfPackedId(order, cursor.secondary.toLowerCase());
      if (cursor != null && boundaryAt < 0) {
        /* The cursor's agent has left the order's scope since the page that named it, so there
           is no place to resume from; the cursor's own key says where it was. */
        return null;
      }

      /* A window can come back empty when everything in it was deleted or stopped matching
         since the order was built, so the walk moves on to the next one rather than ending. */
      let offset = cursor == null ? 0 : boundaryAt + 1;
      for (let attempt = 0; attempt < 5 && offset < packedCount(order); attempt++) {
        const window = slicePackedIds(order, offset, offset + normalizedLimit + 1);
        const hasMore = window.length > normalizedLimit;
        const pageIds = window.slice(0, normalizedLimit);
        const found = (await Agent.aggregate([
          {
            $match: {
              $and: [
                baseQuery,
                { _id: { $in: pageIds.map((id) => new mongoose.Types.ObjectId(id)) } },
              ],
            },
          },
          ...stages,
          {
            $project: {
              ...projection,
              authorDisplayName: 1,
              authorSortKey: 1,
              owner_contact: 1,
            },
          },
        ])) as Array<Record<string, unknown>>;
        const byId = new Map(found.map((agent) => [String(agent._id), agent]));
        const rows = pageIds
          .map((id) => byId.get(id))
          .filter((agent): agent is Record<string, unknown> => agent != null);
        if (rows.length === 0) {
          offset += normalizedLimit;
          continue;
        }
        const data = rows.map((agent) => {
          if (agent.owner_contact == null) {
            delete agent.owner_contact;
          }
          agent[AGENT_OWNER_CONTACT_RESOLVED_FIELD] = true;
          return finalizeAgent(agent);
        });
        const nextCursor = hasMore
          ? encodeAgentSortCursor(sort, rows[rows.length - 1], undefined, fingerprint)
          : null;
        return buildEnvelope(data, hasMore, nextCursor);
      }
      return offset >= packedCount(order) ? buildEnvelope([], false, null) : null;
    };

    /* A stored count is only a ranking once every agent in scope has a sound one. An agent
       that has not been through `backfillAgentFavoriteCounts` has none, and sorting by the
       field would place it among the unfavourited whatever its favourites are; a negative
       count is a change the counter lost track of, and ranks below agents nobody favourited.
       Until the backfill has run, the ranking below is counted from the users, as it was
       before the field existed; from then on `popular` is an ordinary stored-field walk
       served by the path after it. */
    const storedRanking =
      sort === 'popular' &&
      (await Agent.exists({
        $and: [
          baseQuery,
          { $or: [{ favoriteCount: { $exists: false } }, { favoriteCount: { $lt: 0 } }] },
        ],
      })) == null;

    if (sort === 'popular' && !storedRanking) {
      const User = mongoose.models.User as Model<IUser>;
      /* Favourites live on user documents, so popularity has to be counted there. The
         group is keyed by tenant as well as agent id because ids collide across
         tenants, and the tenant plugin scopes the aggregation, so the result is
         bounded by the favourited agents in the caller's tenant rather than by the
         size of the marketplace. */
      const countRows = (await User.aggregate([
        { $match: { 'favorites.agentId': { $exists: true } } },
        {
          $project: {
            tenantId: 1,
            favoriteAgentIds: {
              $setUnion: [{ $ifNull: ['$favorites.agentId', []] }, []],
            },
          },
        },
        { $unwind: '$favoriteAgentIds' },
        {
          $group: {
            _id: {
              tenantId: '$tenantId',
              agentId: '$favoriteAgentIds',
            },
            favoriteCount: { $sum: 1 },
          },
        },
      ])) as Array<{
        _id: { tenantId?: string | null; agentId: string };
        favoriteCount: number;
      }>;

      const favoriteCounts = new Map<string, number>();
      const favoritedAgentIds = new Set<string>();
      for (const row of countRows) {
        const agentId = row?._id?.agentId;
        if (typeof agentId !== 'string' || !(row.favoriteCount > 0)) {
          continue;
        }
        favoriteCounts.set(favoriteCountKey(row._id.tenantId, agentId), row.favoriteCount);
        favoritedAgentIds.add(agentId);
      }

      /* Only favourited agents need ordering by count, and there are at most as many
         of them as there are favourites. Every other accessible agent has count 0 and
         is therefore ordered by `_id` alone, which the index serves as a range scan —
         so a page costs the favourited set plus one page, never the whole corpus. */
      const favoritedRows =
        favoritedAgentIds.size > 0
          ? ((await Agent.find(
              { $and: [baseQuery, { id: { $in: [...favoritedAgentIds] } }] },
              { _id: 1, id: 1, tenantId: 1 },
            ).lean()) as Array<{ _id: Types.ObjectId; id: string; tenantId?: string | null }>)
          : [];
      const decodedCursor = readCursor();
      const cursorCount = decodedCursor ? Number(decodedCursor.primary) : null;
      const cursorIdHex = decodedCursor ? decodedCursor.secondary.toLowerCase() : null;
      const favorited = favoritedRows
        .map((row) => ({
          _id: row._id,
          idHex: row._id.toString(),
          favoriteCount: favoriteCounts.get(favoriteCountKey(row.tenantId, row.id)) ?? 0,
        }))
        // The `$in` matches by agent id, so a row whose own tenant never favourited it
        // belongs to the count-0 tail instead.
        .filter((row) => row.favoriteCount > 0)
        .sort((a, b) => {
          if (a.favoriteCount !== b.favoriteCount) {
            return b.favoriteCount - a.favoriteCount;
          }
          if (a.idHex === b.idHex) {
            return 0;
          }
          return a.idHex < b.idHex ? -1 : 1;
        });

      /* Counts are recomputed for each request. The order and cursor are stable within a
         count bucket while counts stay unchanged; client-side dedup can absorb rows that
         drift backward. An unseen row that gains favorites can cross upward between
         requests and be missed (berry-13/LibreChat#31). Pinning a ranking needs a
         materialized favorite counter and a revision to pin it against
         (berry-13/LibreChat#11); favorites carry no per-favorite timestamp. */
      let startIndex = favorited.length;
      if (cursorCount === null) {
        startIndex = 0;
      } else if (cursorCount > 0 && cursorIdHex) {
        const found = favorited.findIndex((row) =>
          row.favoriteCount !== cursorCount
            ? row.favoriteCount < cursorCount
            : row.idHex > cursorIdHex,
        );
        startIndex = found < 0 ? favorited.length : found;
      }

      const pageFavorited =
        normalizedLimit == null
          ? favorited.slice(startIndex)
          : favorited.slice(startIndex, startIndex + normalizedLimit);
      const favoritedHasMore =
        normalizedLimit != null && favorited.length > startIndex + normalizedLimit;

      const favoritedDocs =
        pageFavorited.length > 0
          ? ((await Agent.find(
              { $and: [baseQuery, { _id: { $in: pageFavorited.map((row) => row._id) } }] },
              projection,
            ).lean()) as Array<Record<string, unknown>>)
          : [];
      const favoritedById = new Map(favoritedDocs.map((agent) => [String(agent._id), agent]));
      const data = pageFavorited
        .map((row) => favoritedById.get(row.idHex))
        .filter((agent): agent is Record<string, unknown> => agent != null)
        .map(finalizeAgent);

      /* The count-0 tail is ordered by `_id` alone, so the database applies both the
         cursor predicate and the limit to it. */
      let tailHasMore = false;
      let tailCursorRow: Record<string, unknown> | null = null;
      if (!favoritedHasMore) {
        const remaining = normalizedLimit == null ? null : normalizedLimit - pageFavorited.length;
        const conditions: Record<string, unknown>[] = [baseQuery];
        if (favorited.length > 0) {
          conditions.push({ _id: { $nin: favorited.map((row) => row._id) } });
        }
        if (cursorCount === 0 && decodedCursor) {
          conditions.push({
            _id: { $gt: new mongoose.Types.ObjectId(decodedCursor.secondary) },
          });
        }
        let tailQuery = Agent.find({ $and: conditions }, projection).sort({ _id: 1 });
        if (remaining != null) {
          // One extra row answers `has_more` without a second query.
          tailQuery = tailQuery.limit(remaining + 1);
        }
        const tailRows = (await tailQuery.lean()) as Array<Record<string, unknown>>;
        tailHasMore = remaining != null && tailRows.length > remaining;
        const tailPage = remaining != null ? tailRows.slice(0, remaining) : tailRows;
        for (const agent of tailPage) {
          data.push(finalizeAgent(agent));
        }
        tailCursorRow = tailPage[tailPage.length - 1] ?? null;
      }

      const hasMore = favoritedHasMore || tailHasMore;
      const favoritedCursorRow = pageFavorited[pageFavorited.length - 1];
      let nextCursor: string | null = null;
      /* The whole row rather than its id alone: `encodeAgentSortCursor` carries the
         row's updatedAt only for the legacy-compatible recent mode. */
      if (hasMore && tailCursorRow) {
        nextCursor = encodeAgentSortCursor(sort, { ...tailCursorRow, favoriteCount: 0 });
      } else if (hasMore && favoritedCursorRow) {
        nextCursor = encodeAgentSortCursor(sort, {
          ...favoritedById.get(favoritedCursorRow.idHex),
          _id: favoritedCursorRow._id,
          favoriteCount: favoritedCursorRow.favoriteCount,
        });
      }
      return buildEnvelope(data, hasMore, nextCursor);
    }

    // An edit can move a matching row ahead of the boundary. Recheck only recent edits
    // against the same filters and permissions. The client merges repeats by agent id.
    const moved = async (cursor: AgentSortCursor | null, boundary: Record<string, unknown>) => {
      if (!summary || cursor?.readAt == null) return [];
      const stages: PipelineStage[] = [
        { $match: { $and: [baseQuery, { updatedAt: { $gte: new Date(cursor.readAt) } }] } },
      ];
      if (sort === 'name') stages.push({ $addFields: { nameKey: { $toLower: '$name' } } });
      stages.push(
        { $match: { $nor: [boundary] } },
        { $limit: CATCH_UP_LIMIT + 1 },
        { $project: projection },
      );
      const rows = await Agent.aggregate<Record<string, unknown>>(stages);
      if (rows.length > CATCH_UP_LIMIT) throw new AgentSortCursorError('ordering-mismatch');
      return rows;
    };

    if (sort === 'name') {
      const cursor = readCursor();
      const started = Date.now();
      const stages: PipelineStage[] = [
        { $match: baseQuery },
        { $addFields: { nameKey: { $toLower: '$name' } } },
      ];
      const boundary = cursor
        ? buildAgentSortCursorCondition(sort, cursor, new mongoose.Types.ObjectId(cursor.secondary))
        : {};
      if (cursor) stages.push({ $match: boundary });
      stages.push({ $sort: { nameKey: 1, _id: 1 } });
      if (isPaginated && normalizedLimit) stages.push({ $limit: normalizedLimit + 1 });
      stages.push({ $project: { ...projection, nameKey: 1 } });
      const rows = await Agent.aggregate<Record<string, unknown>>(stages);
      const more = !!(normalizedLimit && rows.length > normalizedLimit);
      if (more) rows.pop();
      const next = more ? encodeAgentSortCursor(sort, rows[rows.length - 1], started) : null;
      return buildEnvelope(
        [...(await moved(cursor, boundary)), ...rows].map(finalizeAgent),
        more,
        next,
      );
    }

    if (sort === 'author') {
      /* The joins and the computed author key, applied after `$match: baseQuery`. */
      const stages: PipelineStage[] = [];
      /* Resolve the same owner contact used by the agent card before sorting. The join
         matches on `resourceId` alone because a compound `localField` is not a thing, so
         the resource type is asserted in the filter below: `AGENT` and `REMOTE_AGENT`
         entries share an agent's `_id`, and `attachOwnerContacts` counts only the
         `AGENT` ones as ownership. */
      stages.push({
        $lookup: {
          from: 'aclentries',
          localField: '_id',
          foreignField: 'resourceId',
          /* Aggregation lookups bypass the ACL model's tenant middleware. The joined
           * array is narrowed in the following stage because DocumentDB 5.0 does not
           * support the `$lookup` `let`/`pipeline` form. */
          as: '_ownerAclEntries',
        },
      });
      stages.push({
        $addFields: {
          _ownerAclEntries: {
            $filter: {
              input: '$_ownerAclEntries',
              as: 'e',
              cond: {
                $eq: [{ $ifNull: ['$$e.tenantId', null] }, { $ifNull: ['$tenantId', null] }],
              },
            },
          },
        },
      });
      stages.push({
        $addFields: {
          _ownerId: {
            $let: {
              vars: {
                ownerEntry: {
                  $reduce: {
                    input: {
                      $filter: {
                        input: '$_ownerAclEntries',
                        as: 'e',
                        cond: {
                          $and: [
                            { $eq: ['$$e.resourceType', ResourceType.AGENT] },
                            { $eq: ['$$e.principalType', PrincipalType.USER] },
                            {
                              $in: ['$$e.permBits', [...OWNER_ACL_PERMISSION_BIT_SUPERSETS]],
                            },
                          ],
                        },
                      },
                    },
                    initialValue: null,
                    in: {
                      $cond: [
                        { $eq: ['$$value', null] },
                        '$$this',
                        {
                          $cond: [earlierAclEntry('$$this', '$$value'), '$$this', '$$value'],
                        },
                      ],
                    },
                  },
                },
              },
              in: { $ifNull: ['$$ownerEntry.principalId', '$author'] },
            },
          },
        },
      });
      stages.push({
        $lookup: {
          from: 'users',
          localField: '_ownerId',
          foreignField: '_id',
          /* User lookups bypass the User model's tenant middleware too. Filter the
           * joined array afterwards to keep imported principals in their own tenant. */
          as: '_ownerUser',
        },
      });
      stages.push({
        $addFields: {
          _ownerUser: {
            $filter: {
              input: '$_ownerUser',
              as: 'u',
              cond: {
                $eq: [{ $ifNull: ['$$u.tenantId', null] }, { $ifNull: ['$tenantId', null] }],
              },
            },
          },
        },
      });
      stages.push({
        $addFields: {
          /* Trimmed once so the sort key and the owner contact below read exactly the
           * same values. Every operand is checked for BSON string type first because
           * imported legacy values can make `$trim` fail the whole aggregation. */
          _supportName: trimStringOrEmpty('$support_contact.name'),
          _supportEmail: trimStringOrEmpty('$support_contact.email'),
          _ownerName: trimStringOrEmpty({ $arrayElemAt: ['$_ownerUser.name', 0] }),
          _ownerUsername: trimStringOrEmpty({ $arrayElemAt: ['$_ownerUser.username', 0] }),
          // Dead on Agent documents in practice (only Prompts/Skills write it) —
          // kept as the final real-value tier for exact parity with
          // `resolveAgentOwnerContact`, which checks it too.
          _authorName: trimStringOrEmpty('$authorName'),
          _hasOwnerUser: { $gt: [{ $size: { $ifNull: ['$_ownerUser', []] } }, 0] },
        },
      });
      stages.push({
        $addFields: {
          authorDisplayName: {
            $switch: {
              branches: [
                { case: { $ne: ['$_supportName', ''] }, then: '$_supportName' },
                { case: { $ne: ['$_supportEmail', ''] }, then: '$_supportEmail' },
                { case: isValidDisplayName('$_ownerName'), then: '$_ownerName' },
                { case: isValidDisplayName('$_ownerUsername'), then: '$_ownerUsername' },
                { case: isValidDisplayName('$_authorName'), then: '$_authorName' },
              ],
              default: AUTHOR_SORT_SENTINEL,
            },
          },
          /* This pipeline joined the owner in order to sort by it, and that is the same
             owner `attachOwnerContacts` would resolve again — an ACL aggregation plus a
             user query per page. Resolved here instead, on exactly the tiers
             `resolveAgentOwnerContact` applies: a support contact means no owner
             contact at all, and without a joined owner user there is none either, even
             when the agent carries a denormalized `authorName`. `$$REMOVE` is rejected
             by DocumentDB, so "no contact" is an explicit null the caller drops. */
          owner_contact: {
            $cond: [
              { $or: [{ $ne: ['$_supportName', ''] }, { $ne: ['$_supportEmail', ''] }] },
              null,
              {
                $let: {
                  vars: {
                    ownerDisplayName: {
                      $switch: {
                        branches: [
                          { case: isValidDisplayName('$_ownerName'), then: '$_ownerName' },
                          {
                            case: isValidDisplayName('$_ownerUsername'),
                            then: '$_ownerUsername',
                          },
                          { case: isValidDisplayName('$_authorName'), then: '$_authorName' },
                        ],
                        default: null,
                      },
                    },
                  },
                  in: {
                    $cond: [
                      { $and: ['$_hasOwnerUser', { $ne: ['$$ownerDisplayName', null] }] },
                      { name: '$$ownerDisplayName' },
                      null,
                    ],
                  },
                },
              },
            ],
          },
        },
      });
      stages.push({
        $addFields: {
          authorSortKey: { $toLower: '$authorDisplayName' },
        },
      });

      const decodedCursor = readCursor();

      const cached = await listFromCachedAuthorOrder(stages, decodedCursor);
      if (cached != null) {
        return cached;
      }

      const pipeline: PipelineStage[] = [{ $match: baseQuery }, ...stages];
      // Applied after the `$addFields` above, since it compares against the computed
      // sort key rather than a stored field.
      if (decodedCursor) {
        pipeline.push({
          $match: buildAgentSortCursorCondition(
            sort,
            decodedCursor,
            new mongoose.Types.ObjectId(decodedCursor.secondary),
          ),
        } as PipelineStage);
      }

      pipeline.push({
        $project: {
          ...projection,
          authorDisplayName: 1,
          authorSortKey: 1,
          owner_contact: 1,
        },
      });

      pipeline.push({
        $sort: {
          authorSortKey: AGENT_SORT_CONFIG[sort].direction,
          _id: AGENT_SORT_CONFIG[sort].tieBreakDirection,
        },
      });

      if (isPaginated && normalizedLimit) {
        pipeline.push({ $limit: normalizedLimit + 1 });
      }

      const agents = (await Agent.aggregate(pipeline)) as Array<Record<string, unknown>>;

      const hasMore = isPaginated && normalizedLimit ? agents.length > normalizedLimit : false;
      const trimmed = isPaginated && normalizedLimit ? agents.slice(0, normalizedLimit) : agents;
      const data = trimmed.map((agent) => {
        if (agent.owner_contact == null) {
          delete agent.owner_contact;
        }
        agent[AGENT_OWNER_CONTACT_RESOLVED_FIELD] = true;
        return finalizeAgent(agent);
      });

      let nextCursor: string | null = null;
      if (isPaginated && hasMore && data.length > 0 && normalizedLimit) {
        nextCursor = encodeAgentSortCursor(sort, agents[normalizedLimit - 1]);
      }

      return buildEnvelope(data, hasMore, nextCursor);
    }

    /* The remaining modes sort by a stored field: `createdAt` for the marketplace's newest
       and oldest, whose descending compound index supports both directions by reversing
       the scan, `updatedAt` for the order this endpoint serves when nothing asks, and
       `favoriteCount` for popular once every agent in scope carries one. The count is
       unselected by default, and the cursor needs the last row's value of it. */
    const { field: dateField, direction: dir, tieBreakDirection } = AGENT_SORT_CONFIG[sort];
    const listProjection = sort === 'popular' ? { ...projection, favoriteCount: 1 } : projection;
    /* Taken before any read, so a rise that lands while this page is read is never older than
       the cursor this page hands out. */
    const readAt = Date.now();

    let finalQuery: Record<string, unknown> = baseQuery;
    const decodedCursor = readCursor();
    let cursorCondition = {};
    if (decodedCursor) {
      cursorCondition = buildAgentSortCursorCondition(
        sort,
        decodedCursor,
        new mongoose.Types.ObjectId(decodedCursor.secondary),
      );
      finalQuery =
        Object.keys(baseQuery).length > 0
          ? { $and: [{ ...baseQuery }, cursorCondition] }
          : { ...cursorCondition };
    }

    let query = Agent.find(finalQuery, listProjection).sort({
      [dateField]: dir,
      _id: tieBreakDirection,
    });

    if (isPaginated && normalizedLimit) {
      query = query.limit(normalizedLimit + 1);
    }

    /* A walk by popularity reads a ranking that moves under it. A row that has not been served
       yet and gains favourites can climb past the cursor, and every later page starts below it,
       so it would never be sent. Rows whose count rose since the cursor's read and now sit at
       or before it are therefore served again here, ahead of the next rows: the ones already
       served are dropped by the client, and the others are no longer missed. */
    const rose =
      sort === 'popular' && decodedCursor?.readAt !== undefined
        ? Agent.find(
            {
              $and: [
                baseQuery,
                {
                  favoriteRaisedAt: {
                    $gte: new Date(decodedCursor.readAt - FAVORITE_RISE_MARGIN_MS),
                  },
                },
                buildPopularAtOrBeforeCondition(
                  decodedCursor,
                  new mongoose.Types.ObjectId(decodedCursor.secondary),
                ),
              ],
            },
            listProjection,
          )
            .sort({ [dateField]: dir, _id: tieBreakDirection })
            .limit(CATCH_UP_LIMIT + 1)
            .lean()
        : null;

    /* The page is read first and the climbers after it. A row that climbs while the page is
       read is then either in the page or, having left the rows after the cursor, found here;
       read the other way round, one that climbed between the two reads is in neither. A row
       that climbs and falls back within those few milliseconds can still be missed. */
    const agents = (await query.lean()) as Array<Record<string, unknown>>;
    let climbed: Record<string, unknown>[] = [];
    if (rose != null) {
      climbed = (await rose) as Array<Record<string, unknown>>;
    } else if (sort === 'recent') {
      climbed = await moved(decodedCursor, cursorCondition);
    }
    if (climbed.length > CATCH_UP_LIMIT) {
      throw new AgentSortCursorError('ordering-mismatch');
    }

    const hasMore = isPaginated && normalizedLimit ? agents.length > normalizedLimit : false;
    const page = isPaginated && normalizedLimit ? agents.slice(0, normalizedLimit) : agents;
    const data = [...climbed, ...page].map(finalizeAgent);

    let nextCursor: string | null = null;
    if (isPaginated && hasMore && data.length > 0 && normalizedLimit) {
      nextCursor = encodeAgentSortCursor(
        sort,
        agents[normalizedLimit - 1],
        sort === 'popular' || (summary && sort === 'recent') ? readAt : undefined,
      );
    }

    return buildEnvelope(data, hasMore, nextCursor);
  }

  /**
   * Returns the full Agent configuration required by the management response projector.
   * Unlike the browser list path, this query performs no avatar refresh or persistence write.
   */
  async function getAgentManagementListByAccess({
    accessibleIds,
    tenantId,
    limit,
    after = null,
  }: {
    /** `null` means the caller already passed the unrestricted management-capability check. */
    accessibleIds: Types.ObjectId[] | null;
    tenantId: string;
    limit: number;
    after?: string | null;
  }): Promise<{
    data: Array<IAgent & { version: number; createdAt: Date; updatedAt: Date }>;
    has_more: boolean;
    after: string | null;
  }> {
    const Agent = mongoose.models.Agent as Model<IAgent>;
    const match: QueryFilter<IAgent> = {
      tenantId,
      ...(accessibleIds != null ? { _id: { $in: accessibleIds } } : {}),
    };

    if (after) {
      const cursor = JSON.parse(Buffer.from(after, 'base64').toString('utf8')) as {
        updatedAt: string;
        _id: string;
      };
      match.$or = [
        { updatedAt: { $lt: new Date(cursor.updatedAt) } },
        {
          updatedAt: new Date(cursor.updatedAt),
          _id: { $gt: new mongoose.Types.ObjectId(cursor._id) },
        },
      ];
    }

    const agents = await Agent.aggregate<
      IAgent & { version: number; createdAt: Date; updatedAt: Date }
    >([
      { $match: match },
      { $sort: { updatedAt: -1, _id: 1 } },
      { $limit: limit + 1 },
      { $addFields: { version: { $size: { $ifNull: ['$versions', []] } } } },
      { $project: { versions: 0 } },
    ]);

    const hasMore = agents.length > limit;
    const data = hasMore ? agents.slice(0, limit) : agents;
    const lastAgent = data[data.length - 1];
    const nextCursor =
      hasMore && lastAgent
        ? Buffer.from(
            JSON.stringify({
              updatedAt: lastAgent.updatedAt.toISOString(),
              _id: lastAgent._id.toString(),
            }),
          ).toString('base64')
        : null;

    return { data, has_more: hasMore, after: nextCursor };
  }

  /**
   * Reverts an agent to a specific version in its version history.
   *
   * The state the restore replaces is saved as a version by the same write, so files attached
   * since the last save stay recoverable. No entry is added when the newest version already holds
   * that state, or when the restore changes nothing.
   *
   * The MCP server index is always rewritten for the restored tools rather than taken from
   * the snapshot: a snapshot may predate the index or name servers its tools no longer use,
   * and agent-scoped MCP access is granted from this index.
   */
  async function revertAgentVersion(
    searchParameter: QueryFilter<IAgent>,
    versionIndex: number,
    options: RevertAgentVersionOptions = {},
  ): Promise<IAgent> {
    const Agent = mongoose.models.Agent as Model<IAgent>;
    const agentQuery = Agent.findOne(searchParameter);
    const agent = await (typeof agentQuery?.read === 'function'
      ? agentQuery.read('primary')
      : agentQuery);
    if (!agent) {
      throw new Error('Agent not found');
    }

    if (!agent.versions || !agent.versions[versionIndex]) {
      throw new Error(`Version ${versionIndex} not found`);
    }

    const revertToVersion = { ...(agent.versions[versionIndex] as Record<string, unknown>) };
    const originalRevision = (agent as unknown as IAgent & { updatedAt: Date }).updatedAt;
    if (
      options.expectedUpdatedAt != null &&
      new Date(options.expectedUpdatedAt).getTime() !== new Date(originalRevision).getTime()
    ) {
      throw new AgentRevisionConflictError();
    }
    for (const field of RESTORE_PROTECTED_FIELDS) {
      delete revertToVersion[field];
    }
    delete revertToVersion.actionsHash;

    if (!Object.prototype.hasOwnProperty.call(revertToVersion, 'edges')) {
      revertToVersion.edges = [...RESTORE_DEFAULT_FIELDS.edges];
    }
    if (!Object.prototype.hasOwnProperty.call(revertToVersion, 'conversation_starters')) {
      revertToVersion.conversation_starters = [...RESTORE_DEFAULT_FIELDS.conversation_starters];
    }
    if (!Object.prototype.hasOwnProperty.call(revertToVersion, 'category')) {
      revertToVersion.category = RESTORE_DEFAULT_FIELDS.category;
    }

    /** Version snapshots can predate skill deletions; restoring one verbatim
     *  would resurrect dangling allowlist ids that scope the catalog to
     *  nothing. Same self-heal (and fail-closed-on-empty rule) as
     *  `createAgent`/`updateAgent`. */
    if (Array.isArray(revertToVersion.skills) && revertToVersion.skills.length > 0) {
      const prunedSkills = await filterExistingSkillIds(
        mongoose,
        revertToVersion.skills as string[],
        isExternalSkillId,
      );
      revertToVersion.skills = prunedSkills;
      /** The snapshot carries its own scope, and an All-scoped version keeps
       *  its allowlist, so failing closed here would restore the version as
       *  Off. See `requiresSkillsDisable`. */
      if (prunedSkills.length === 0 && requiresSkillsDisable(revertToVersion.skills_scope)) {
        revertToVersion.skills_enabled = false;
      }
    }

    if (options.tools) {
      revertToVersion.tools = options.tools;
    }
    if (options.tool_options !== undefined) {
      revertToVersion.tool_options = options.tool_options;
    }
    if (options.tool_resources) {
      revertToVersion.tool_resources = options.tool_resources;
    }

    const fetchExistingActionIds = async (ids: string[]): Promise<Set<string>> => {
      if (ids.length === 0) {
        return new Set();
      }
      const found = (await getActions({ agentId: agent.id, actionId: ids }, false, {
        primary: true,
      })) as Array<{
        action_id?: string;
        agent_id?: string;
      }>;
      const existing = new Set<string>();
      for (const action of found ?? []) {
        if (
          typeof action?.action_id === 'string' &&
          (!action.agent_id || action.agent_id === agent.id)
        ) {
          existing.add(action.action_id);
        }
      }
      return existing;
    };

    let restoredActionEntries: Array<{ ref: string; domain: string; actionId: string }> = [];
    if (options.actions !== undefined) {
      revertToVersion.actions = options.actions;
      const parsed = options.actions
        .map((ref) => {
          const parts = parseActionRef(ref);
          return parts ? { ref, ...parts } : null;
        })
        .filter(
          (entry): entry is { ref: string; domain: string; actionId: string } => entry != null,
        );
      if (parsed.length > 0) {
        const existingIds = await fetchExistingActionIds(parsed.map((entry) => entry.actionId));
        if (parsed.some((entry) => !existingIds.has(entry.actionId))) {
          throw new AgentRevisionConflictError();
        }
        restoredActionEntries = parsed;
      }
    } else if (Array.isArray(revertToVersion.actions) && revertToVersion.actions.length > 0) {
      const parsed = (revertToVersion.actions as unknown[]).map((ref) => ({
        ref,
        parts: parseActionRef(ref),
      }));
      const ids = Array.from(
        new Set(
          parsed.map((entry) => entry.parts?.actionId).filter((id): id is string => Boolean(id)),
        ),
      );
      const existingIds = await fetchExistingActionIds(ids);
      const surviving: Array<{ ref: string; domain: string; actionId: string }> = [];
      const survivingDomains = new Set<string>();
      const removedDomains = new Set<string>();
      for (const entry of parsed) {
        if (entry.parts && existingIds.has(entry.parts.actionId)) {
          surviving.push({ ref: entry.ref as string, ...entry.parts });
          survivingDomains.add(entry.parts.domain);
        } else if (entry.parts) {
          removedDomains.add(entry.parts.domain);
        }
      }
      revertToVersion.actions = surviving.map((entry) => entry.ref);
      restoredActionEntries = surviving;
      if (options.tools === undefined && Array.isArray(revertToVersion.tools)) {
        if (surviving.length === 0) {
          revertToVersion.tools = (revertToVersion.tools as string[]).filter(
            (tool) => !isActionTool(tool),
          );
        } else if (removedDomains.size > 0) {
          const matchesDomainSet = (tool: string, domains: ReadonlySet<string>): boolean => {
            for (const domain of domains) {
              const suffix = `${actionDelimiter}${domain}`;
              if (tool.length > suffix.length && tool.endsWith(suffix)) {
                return true;
              }
            }
            return false;
          };
          revertToVersion.tools = (revertToVersion.tools as string[]).filter((tool) => {
            if (!isActionTool(tool)) {
              return true;
            }
            return (
              matchesDomainSet(tool, survivingDomains) && !matchesDomainSet(tool, removedDomains)
            );
          });
        }
      }
    } else if (options.tools === undefined) {
      if (Array.isArray(revertToVersion.tools)) {
        revertToVersion.tools = (revertToVersion.tools as string[]).filter(
          (tool) => !isActionTool(tool),
        );
      } else if (Array.isArray(agent.tools) && agent.tools.some((tool) => isActionTool(tool))) {
        revertToVersion.tools = agent.tools.filter((tool) => !isActionTool(tool));
      }
    }

    const restoredTools = Array.isArray(revertToVersion.tools)
      ? (revertToVersion.tools as string[])
      : (agent.tools ?? []);
    revertToVersion.mcpServerNames =
      options.mcpServerNames ??
      rebuildMCPServerNames(
        restoredTools,
        Array.isArray(revertToVersion.mcpServerNames)
          ? (revertToVersion.mcpServerNames as string[])
          : (agent.mcpServerNames ?? []),
      );
    const grants =
      options.mcpServerGrants ??
      agent.mcpServerGrants?.filter((grant) =>
        (revertToVersion.mcpServerNames as string[]).includes(grant.name),
      );
    if (grants === undefined) {
      delete revertToVersion.mcpServerGrants;
    } else {
      revertToVersion.mcpServerGrants = grants;
    }

    if (options.keepAvatar) {
      delete revertToVersion.avatar;
    } else if (sameS3AvatarObject(revertToVersion.avatar, agent.avatar)) {
      revertToVersion.avatar = agent.avatar;
    }

    const unsetOnRestore: Record<string, 1> = {};
    for (const field of RESTORE_UNSET_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(revertToVersion, field)) {
        unsetOnRestore[field] = 1;
      }
    }
    const currentObject = agent.toObject() as unknown as Record<string, unknown>;
    /** Compared with empty objects kept: a version may hold `{}` where the document would drop it. */
    const comparedObject = agent.toObject({ minimize: false }) as unknown as Record<
      string,
      unknown
    >;
    const compared = toVersionState(comparedObject);
    const actionsHash = await hashAgentActions(agent.actions);
    const history = comparedObject.versions as Record<string, unknown>[];
    const newest = history[history.length - 1];
    const isSaved =
      newest != null &&
      (!actionsHash || newest.actionsHash === actionsHash) &&
      holdsState(compared, newest);
    const written = Object.keys(revertToVersion);
    const changesNothing =
      Object.keys(unsetOnRestore).every((field) => isUnsetEquivalent(compared[field])) &&
      holdsState(Object.fromEntries(written.map((key) => [key, compared[key]])), revertToVersion);

    const revertUpdate: Record<string, unknown> = { $set: revertToVersion };
    if (Object.keys(unsetOnRestore).length > 0) {
      revertUpdate.$unset = unsetOnRestore;
    }
    if (!isSaved && !changesNothing) {
      revertUpdate.$push = {
        versions: {
          ...toVersionState(currentObject),
          updatedAt: new Date(),
          ...(actionsHash && { actionsHash }),
          ...(options.updatingUserId && {
            updatedBy: new mongoose.Types.ObjectId(options.updatingUserId),
          }),
        },
      };
    }
    await holdFiles(
      mongoose,
      toolResourceFileIds(revertToVersion),
      holdScope(String(agent.author)),
      {},
    );
    const revertedAgent = await withCodeEnvironmentReferences(
      mongoose,
      codeEnvironmentReferences(revertToVersion),
      async () => {
        try {
          return await Agent.findOneAndUpdate(
            {
              ...searchParameter,
              _id: agent._id,
              updatedAt: originalRevision,
              ...fileListFilter(agent.tool_resources),
            },
            revertUpdate,
            { returnDocument: 'after' },
          ).lean<IAgent>();
        } catch (error) {
          if (DOCUMENT_TOO_LARGE_CODES.has((error as { code?: number }).code ?? 0)) {
            throw new AgentDocumentTooLargeError();
          }
          throw error;
        }
      },
      async (agentAfterRevert, lostEnvironmentId) => {
        if (agentAfterRevert == null) {
          return;
        }
        await restoreAgentAfterReferenceLoss(
          Agent,
          agentAfterRevert,
          agent.toObject() as IAgent,
          lostEnvironmentId,
        );
      },
    );
    if (!revertedAgent) {
      /** The agent was read above, so a miss is the revision filter refusing a newer write. */
      throw new AgentRevisionConflictError();
    }
    if (restoredActionEntries.length > 0) {
      const rollbackWrite = async (): Promise<boolean> => {
        const { updatedAt } = revertedAgent as IAgent & { updatedAt: Date };
        const counter = await Agent.findOne(
          { _id: revertedAgent._id },
          { favoriteCount: 1, favoriteRaisedAt: 1 },
        )
          .read('primary')
          .lean();
        const originalAgent = agent.toObject() as IAgent;
        const rolledBack = await Agent.replaceOne(
          {
            _id: revertedAgent._id,
            updatedAt,
            favoriteCount: counter?.favoriteCount ?? { $exists: false },
            favoriteRaisedAt: counter?.favoriteRaisedAt ?? { $exists: false },
          },
          {
            ...originalAgent,
            ...(counter?.favoriteCount == null ? {} : { favoriteCount: counter.favoriteCount }),
            ...(counter?.favoriteRaisedAt == null
              ? {}
              : { favoriteRaisedAt: counter.favoriteRaisedAt }),
          },
          { timestamps: false },
        );
        return rolledBack.matchedCount > 0;
      };

      const pullUnverifiedActions = async (
        entries: ReadonlyArray<{ ref: string; domain: string; actionId: string }>,
      ): Promise<void> => {
        const lostRefSet = new Set(entries.map((entry) => entry.ref));
        const maxAttempts = 5;
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          const current = await Agent.findOne(
            { _id: revertedAgent._id },
            { actions: 1, tools: 1, updatedAt: 1 },
          )
            .read('primary')
            .lean<{ actions?: string[]; tools?: string[]; updatedAt?: Date } | null>();
          if (!current) {
            return;
          }
          const currentActions = Array.isArray(current.actions) ? current.actions : [];
          const presentLostRefs = currentActions.filter((ref) => lostRefSet.has(ref));
          if (presentLostRefs.length === 0) {
            return;
          }
          const remainingDomains = new Set<string>();
          for (const ref of currentActions) {
            if (lostRefSet.has(ref)) {
              continue;
            }
            const parts = parseActionRef(ref);
            if (parts) {
              remainingDomains.add(parts.domain);
            }
          }
          const exclusiveLostDomains = new Set(
            entries.map((entry) => entry.domain).filter((domain) => !remainingDomains.has(domain)),
          );
          const currentTools = Array.isArray(current.tools) ? current.tools : [];
          const lostTools = currentTools.filter((tool) => {
            if (!isActionTool(tool)) {
              return false;
            }
            for (const domain of exclusiveLostDomains) {
              const suffix = `${actionDelimiter}${domain}`;
              if (tool.length > suffix.length && tool.endsWith(suffix)) {
                return true;
              }
            }
            return false;
          });
          const result = await Agent.updateOne(
            { _id: revertedAgent._id, updatedAt: current.updatedAt },
            {
              $pull: {
                actions: { $in: presentLostRefs },
                ...(lostTools.length > 0 ? { tools: { $in: lostTools } } : {}),
              },
            },
          );
          if (result.matchedCount > 0) {
            return;
          }
        }
        logger.warn(
          '[revertAgentVersion] Exhausted retries cleaning up unverified restored actions',
          {
            agentId: agent.id,
          },
        );
      };

      let stillExisting: Set<string>;
      try {
        stillExisting = await fetchExistingActionIds(
          restoredActionEntries.map((entry) => entry.actionId),
        );
      } catch (lookupError) {
        try {
          const restoredOriginal = await rollbackWrite();
          if (!restoredOriginal) {
            await pullUnverifiedActions(restoredActionEntries);
          }
        } catch (rollbackError) {
          logger.error(
            '[revertAgentVersion] Rollback failed after action lookup error',
            rollbackError,
          );
        }
        throw lookupError;
      }

      const lostEntries = restoredActionEntries.filter(
        (entry) => !stillExisting.has(entry.actionId),
      );
      if (lostEntries.length > 0) {
        const restoredOriginal = await rollbackWrite();
        if (!restoredOriginal) {
          /** A concurrent writer moved the document; remove only the vanished action refs and their exclusive tools. */
          await pullUnverifiedActions(lostEntries);
        }
        throw new AgentRevisionConflictError();
      }
    }
    return revertedAgent;
  }

  /**
   * Counts the number of promoted agents.
   */
  async function countPromotedAgents(): Promise<number> {
    const Agent = mongoose.models.Agent as Model<IAgent>;
    return await Agent.countDocuments({ is_promoted: true });
  }

  /** Removes an agent from the favorites of specified users. */
  async function removeAgentFromUserFavorites(
    resourceId: string,
    userIds: string[],
  ): Promise<void> {
    const Agent = mongoose.models.Agent as Model<IAgent>;
    const User = mongoose.models.User as Model<unknown>;

    const agent = await Agent.findOne({ _id: resourceId }, { id: 1, tenantId: 1 }).lean();
    if (!agent) {
      return;
    }

    const pulled = await User.updateMany(
      {
        _id: { $in: userIds },
        ...(agent.tenantId !== undefined ? { tenantId: agent.tenantId } : {}),
        'favorites.agentId': agent.id,
      },
      { $pull: { favorites: { agentId: agent.id } } },
    );
    await evictAuthUserDocsForUsers(deps.getCache, userIds);
    await releaseAgentFavorites(Agent, resourceId, pulled.modifiedCount);
  }

  async function findAgentIdentity(agentId: string): Promise<{ _id: string } | null> {
    const Agent = mongoose.models.Agent as Model<IAgent>;
    const agent = await Agent.findOne({ id: agentId }).select('_id').read('primary').lean();
    return agent ? { _id: agent._id.toString() } : null;
  }

  return {
    findAgentIdentity,
    getAgent,
    getExistingAgentIds,
    getAgentName,
    getRemoteAgentNames,
    getAgentVersions,
    getAgentWithVersionCount,
    getAgents,
    resolveAgentGraphAccess,
    getAgentGraphNodes,
    createAgent,
    getAgentsByMCPServerName,
    getAgentsWithMCPServerNames,
    getAgentsWithPlugins,
    listAgentPluginNumbers,
    getAgentModelSummaries,
    updateAgent,
    updateAgentAvatar,
    deleteAgent,
    deleteUserAgents,
    revertAgentVersion,
    countPromotedAgents,
    addAgentResourceFile,
    getListAgentsByAccess,
    getAgentManagementListByAccess,
    removeAgentResourceFiles,
    generateActionMetadataHash,
    removeAgentFromUserFavorites,
    removeAgentResourceFilesFromAllAgents,
    getSharedResourceFileIds,
  };
}

export type AgentMethods = ReturnType<typeof createAgentMethods>;
