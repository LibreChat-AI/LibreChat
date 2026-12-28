import { Types } from 'mongoose';
import {
  EModelEndpoint,
  PermissionBits,
  PermissionTypes,
  Permissions,
  ResourceType,
  isEphemeralAgentId,
  sessionReadBudgetsSchema,
  SESSION_READ_EXCERPT_MAX,
  SESSION_READ_PARTS_MAX,
} from 'librechat-data-provider';
import type { TSessionReadBudgets } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import type { IAgent, IConversation, IMessage, IRole } from '~/types';
import type { createUserGroupMethods } from './userGroup';
import type { ITransaction } from '~/schema/transaction';
import type { createAclEntryMethods } from './aclEntry';
import { getTenantId, getUserId, SYSTEM_TENANT_ID } from '~/config/tenantContext';
import { buildRetentionVisibilityFilter } from '~/utils/retention';

export interface SessionReaderScope {
  userId: string;
  /** Absent on an install without tenants, where the reader sees only records without one. */
  tenantId?: string;
  role: string;
  idOnTheSource: string | null;
}

export interface SessionReadPosition {
  id: string;
}

type Page<T> = { rows: T[]; next: SessionReadPosition | null };
type Session = {
  conversationId: string;
  agentId: string;
  title: string;
  createdAt?: Date;
  updatedAt?: Date;
};
/** The owner's own chat, visible in every other way, whose agent they may not use. */
type LockedSession = Pick<Session, 'conversationId' | 'createdAt' | 'updatedAt'> & { locked: true };
/** One chat as it was just checked. Only the reader that made it accepts it for a read. */
export interface SessionAccess {
  session: Session;
  /** The whole title, for a question to the owner. `session.title` may be cut. */
  title: string;
  /** The owner may not use this chat's agent, so a read of it needs their approval first. */
  locked: boolean;
}
type Agent = { id: string; name: string };
type Event = {
  messageId: string;
  createdAt: Date;
  role: 'user' | 'assistant';
  text: string;
  truncated: boolean;
  /** Server-only inspection context when the configured excerpt cuts earlier. */
  redactionText?: string;
};
interface UsageRow {
  tokenType: 'prompt' | 'completion';
  rawAmount?: number;
  tokenValue?: number;
}

export interface SessionReadMethods {
  canReadAgentSessions(scope: SessionReaderScope): Promise<boolean>;
  /** `includeLocked` also names the locked chats, without their title or agent. */
  listReadableSessions(
    scope: SessionReaderScope,
    limit: number,
    after?: SessionReadPosition,
    includeLocked?: boolean,
  ): Promise<Page<Session | LockedSession>>;
  /** Finds a chat even when it is locked. The caller must not read a locked one unapproved. */
  checkSession(scope: SessionReaderScope, conversationId: string): Promise<SessionAccess | null>;
  getReadableSession(scope: SessionReaderScope, conversationId: string): Promise<Session | null>;
  listReadableAgents(
    scope: SessionReaderScope,
    limit: number,
    after?: SessionReadPosition,
  ): Promise<Page<Agent>>;
  /** Answers `stale` when the row that `after` names is no longer in the chat. */
  listReadableSessionEvents(
    scope: SessionReaderScope,
    conversationId: string,
    limit: number,
    after?: SessionReadPosition,
    /** A check this read continues instead of making its own. */
    access?: SessionAccess,
  ): Promise<Page<Event> | 'stale' | null>;
  readSessionUsage(
    scope: SessionReaderScope,
    conversationId: string,
    access?: SessionAccess,
  ): Promise<{ rows: UsageRow[]; capped: boolean } | null>;
}

const MAX_PAGE = 20;
const defaults = sessionReadBudgetsSchema.parse({});

export interface SessionReadStorage {
  createSessionReader(budgets?: TSessionReadBudgets): SessionReadMethods;
}

type Row = { _id: Types.ObjectId };
type SessionRow = Row &
  Pick<
    IConversation,
    | 'conversationId'
    | 'title'
    | 'agent_id'
    | 'createdAt'
    | 'updatedAt'
    | 'messageHistoryRevision'
    | 'playgroundSequence'
  >;
const sessionFields =
  'conversationId agent_id title createdAt updatedAt messageHistoryRevision +playgroundSequence';
const metadata = ({
  conversationId,
  agent_id,
  title,
  createdAt,
  updatedAt,
}: SessionRow): Session => ({
  conversationId,
  agentId: agent_id!,
  title: clip(title ?? '', 200),
  createdAt,
  updatedAt,
});

function clip(text: string, limit: number) {
  const prefix = text.slice(0, limit);
  return /[\uD800-\uDBFF]$/.test(prefix) ? prefix.slice(0, -1) : prefix;
}

/** `null` matches a missing `tenantId` too, so an owner without a tenant never reads into one. */
function inTenant({ tenantId }: SessionReaderScope) {
  return { tenantId: tenantId ?? null };
}

function size(limit: number) {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE)
    throw new Error('Invalid session read limit');
  return limit;
}

/** Advance over the bounded candidate page, even if no row in it is visible. */
function page<T extends Row>(rows: T[], limit: number): SessionReadPosition | null {
  const next = rows.length > limit ? { id: String(rows[limit - 1]._id) } : null;
  if (next) rows.pop();
  return next;
}

const string = (path: string) => ({ $cond: [{ $eq: [{ $type: path }, 'string'] }, path, ''] });
const prefix = (expr: object, limit: number) => ({ $substrCP: [expr, 0, limit] });
const absent = (field: string) => ({ $eq: [{ $type: `$${field}` }, 'missing'] });
/** Missing or null, as `{ field: null }` matches in a query. */
const unset = (field: string) => ({ $eq: [{ $ifNull: [`$${field}`, null] }, null] });

export function createSessionReadMethods(
  mongoose: typeof import('mongoose'),
  deps: Pick<ReturnType<typeof createUserGroupMethods>, 'getUserPrincipals'> &
    Pick<ReturnType<typeof createAclEntryMethods>, 'findAccessibleResources'>,
): SessionReadStorage['createSessionReader'] {
  return (budgets) =>
    reader(mongoose, deps, budgets ? sessionReadBudgetsSchema.parse(budgets) : defaults);
}

function reader(
  mongoose: typeof import('mongoose'),
  deps: Parameters<typeof createSessionReadMethods>[1],
  { timeoutMs, ledgerRows, excerptChars, excerptParts }: TSessionReadBudgets,
): SessionReadMethods {
  const checked = new WeakMap<SessionAccess, SessionRow>();
  const shorter = excerptChars < SESSION_READ_EXCERPT_MAX || excerptParts < SESSION_READ_PARTS_MAX;
  function scopeFor(scope: SessionReaderScope) {
    if (
      scope.tenantId === SYSTEM_TENANT_ID ||
      getTenantId() !== scope.tenantId ||
      getUserId() !== scope.userId ||
      !/^[a-f\d]{24}$/i.test(scope.userId)
    ) {
      throw new Error('Invalid session read scope');
    }
    return { user: scope.userId, ...inTenant(scope) };
  }

  function eligible() {
    const now = new Date();
    return {
      endpoint: EModelEndpoint.agents,
      agent_id: /^agent_/,
      conversationId: /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i,
      isArchived: { $ne: true },
      ...buildRetentionVisibilityFilter<IConversation>(now),
      subagentThread: { $exists: false },
      agentEventBinding: { $exists: false },
      playgroundPublication: { $exists: false },
      messageDeletionInProgress: { $exists: false },
      $nor: [{ retentionDeadline: { $lte: now } }],
    };
  }

  async function allowed(scope: SessionReaderScope, ids: Types.ObjectId[]) {
    if (!ids.length) return new Set<string>();
    const principals = await deps.getUserPrincipals(scope);
    const grants = await deps.findAccessibleResources(
      principals,
      ResourceType.AGENT,
      PermissionBits.VIEW,
      ids,
      true,
    );
    return new Set(grants.map(String));
  }

  async function visibleIds(scope: SessionReaderScope, ids: string[]) {
    if (!ids.length) return new Set<string>();
    const Agent = mongoose.models.Agent as Model<IAgent>;
    const rows = await Agent.find({ ...inTenant(scope), id: { $in: ids } })
      .select('id')
      .read('primary')
      .maxTimeMS(timeoutMs)
      .lean<Array<Row & { id: string }>>();
    const grants = await allowed(
      scope,
      rows.map(({ _id }) => _id),
    );
    return new Set(rows.filter(({ _id }) => grants.has(String(_id))).map(({ id }) => id));
  }

  async function find(scope: SessionReaderScope, conversationId: string) {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    return Conversation.findOne({ ...scopeFor(scope), ...eligible(), conversationId })
      .select(sessionFields)
      .read('primary')
      .maxTimeMS(timeoutMs)
      .lean<SessionRow>();
  }

  async function check(scope: SessionReaderScope, conversationId: string) {
    const row = await find(scope, conversationId);
    if (!row?.agent_id) return null;
    return { row, locked: !(await visibleIds(scope, [row.agent_id])).has(row.agent_id) };
  }

  async function authorized(
    scope: SessionReaderScope,
    conversationId: string,
    access?: SessionAccess,
  ) {
    if (access) {
      const row = checked.get(access);
      return row?.conversationId === conversationId ? row : null;
    }
    const found = await check(scope, conversationId);
    return found && !found.locked ? found.row : null;
  }

  async function current(scope: SessionReaderScope, row: SessionRow) {
    const fresh = await find(scope, row.conversationId);
    return (
      fresh != null &&
      String(fresh._id) === String(row._id) &&
      fresh.agent_id === row.agent_id &&
      fresh.messageHistoryRevision === row.messageHistoryRevision &&
      fresh.playgroundSequence === row.playgroundSequence
    );
  }

  return {
    async canReadAgentSessions(scope) {
      scopeFor(scope);
      const Role = mongoose.models.Role as Model<IRole>;
      const role = await Role.findOne({ ...inTenant(scope), name: scope.role })
        .select('permissions.AGENTS')
        .read('primary')
        .maxTimeMS(timeoutMs)
        .lean();
      return role?.permissions?.[PermissionTypes.AGENTS]?.[Permissions.USE] === true;
    },
    async listReadableSessions(scope, limit, after, includeLocked = false) {
      size(limit);
      const Conversation = mongoose.models.Conversation as Model<IConversation>;
      const candidates = await Conversation.find({
        ...scopeFor(scope),
        endpoint: EModelEndpoint.agents,
        ...(after && { _id: { $lt: new Types.ObjectId(after.id) } }),
      })
        .select('_id')
        .sort({ _id: -1 })
        .limit(limit + 1)
        .read('primary')
        .maxTimeMS(timeoutMs)
        .lean<Row[]>();
      const next = page(candidates, limit);
      if (!candidates.length) return { rows: [], next };
      const rows = await Conversation.find({
        ...scopeFor(scope),
        ...eligible(),
        _id: { $in: candidates.map(({ _id }) => _id) },
      })
        .select(sessionFields)
        .sort({ _id: -1 })
        .limit(limit)
        .read('primary')
        .maxTimeMS(timeoutMs)
        .lean<SessionRow[]>();
      const visible = await visibleIds(scope, [...new Set(rows.map(({ agent_id }) => agent_id!))]);
      return {
        rows: rows.flatMap((row): Array<Session | LockedSession> => {
          if (visible.has(row.agent_id!)) return [metadata(row)];
          if (!includeLocked) return [];
          const { conversationId, createdAt, updatedAt } = row;
          return [{ conversationId, createdAt, updatedAt, locked: true }];
        }),
        next,
      };
    },
    async checkSession(scope, conversationId) {
      const found = await check(scope, conversationId);
      if (!found) return null;
      const { row, locked } = found;
      const access = { session: metadata(row), title: row.title ?? '', locked };
      checked.set(access, row);
      return access;
    },
    async getReadableSession(scope, conversationId) {
      const row = await authorized(scope, conversationId);
      return row && metadata(row);
    },
    async listReadableAgents(scope, limit, after) {
      size(limit);
      scopeFor(scope);
      const Agent = mongoose.models.Agent as Model<IAgent>;
      const rows = await Agent.find({
        ...inTenant(scope),
        ...(after && { _id: { $lt: new Types.ObjectId(after.id) } }),
      })
        .select('id name')
        .sort({ _id: -1 })
        .limit(limit + 1)
        .read('primary')
        .maxTimeMS(timeoutMs)
        .lean<Array<Row & Agent>>();
      const next = page(rows, limit);
      const grants = await allowed(
        scope,
        rows.map(({ _id }) => _id),
      );
      return {
        rows: rows
          .filter(({ _id, id }) => grants.has(String(_id)) && !isEphemeralAgentId(id))
          .map(({ id, name }) => ({ id, name: clip(name ?? '', 200) })),
        next,
      };
    },
    async listReadableSessionEvents(scope, conversationId, limit, after, access) {
      size(limit);
      const row = await authorized(scope, conversationId, access);
      if (!row) return null;
      const Message = mongoose.models.Message as Model<IMessage>;
      const last = after && {
        ...scopeFor(scope),
        conversationId,
        _id: new Types.ObjectId(after.id),
        createdAt: { $type: 'date' as const },
      };
      const date =
        last &&
        (
          await Message.findOne(last)
            .select('createdAt')
            .read('primary')
            .maxTimeMS(timeoutMs)
            .lean<Pick<IMessage, 'createdAt'>>()
        )?.createdAt;
      if (last && !date) return 'stale';
      const parts = { $cond: [{ $isArray: '$content' }, '$content', []] };
      const excerpt = (chars: number, count: number) => ({
        $cond: [
          { $gt: [{ $size: parts }, 0] },
          {
            $reduce: {
              input: { $slice: [parts, count] },
              initialValue: '',
              in: {
                $cond: [
                  { $eq: ['$$this.type', 'text'] },
                  { $concat: ['$$value', prefix(string('$$this.text'), chars)] },
                  '$$value',
                ],
              },
            },
          },
          prefix(string('$text'), chars),
        ],
      });
      const publicText = {
        $and: [absent('privateText'), absent('privateTextTokens'), absent('privacyRevision')],
      };
      const rows = await Message.aggregate<ArrayRow>([
        {
          $match: {
            ...scopeFor(scope),
            conversationId,
            createdAt: { $type: 'date' },
            ...(last && {
              $or: [{ createdAt: { $lt: date } }, { createdAt: date, _id: { $lt: last._id } }],
            }),
          },
        },
        { $sort: { createdAt: -1, _id: -1 } },
        { $limit: limit + 1 },
        {
          $project: {
            createdAt: 1,
            event: {
              $cond: [
                {
                  $and: [
                    // `buildRetentionVisibilityFilter` as an expression: a hidden row must still page.
                    {
                      $or: [
                        { $eq: ['$isTemporary', false] },
                        { $and: [unset('isTemporary'), unset('expiredAt')] },
                      ],
                    },
                    { $ne: ['$unfinished', true] },
                    { $ne: ['$error', true] },
                    { $gt: [{ $ifNull: ['$expiredAt', new Date(8640000000000000)] }, new Date()] },
                    absent('snapshotOwner'),
                    absent('checkpointReservation'),
                    absent('playgroundEdge'),
                    absent('playgroundTurn'),
                    absent('subagentTask'),
                    absent('trigger'),
                    { $eq: [{ $type: '$isCreatedByUser' }, 'bool'] },
                    { $eq: [{ $type: '$messageId' }, 'string'] },
                    { $lte: [{ $strLenCP: string('$messageId') }, 256] },
                  ],
                },
                {
                  messageId: '$messageId',
                  createdAt: '$createdAt',
                  role: { $cond: ['$isCreatedByUser', 'user', 'assistant'] },
                  excerpt: { $cond: [publicText, excerpt(excerptChars + 1, excerptParts), ''] },
                  moreParts: { $gt: [{ $size: parts }, excerptParts] },
                  // A smaller display cap must not hide a credential marker from the scrubber.
                  ...(shorter && {
                    redactionText: {
                      $cond: [
                        publicText,
                        prefix(
                          excerpt(SESSION_READ_EXCERPT_MAX, SESSION_READ_PARTS_MAX),
                          SESSION_READ_EXCERPT_MAX,
                        ),
                        '',
                      ],
                    },
                  }),
                },
                null,
              ],
            },
          },
        },
        {
          $project: {
            createdAt: 1,
            event: {
              $cond: [
                '$event',
                {
                  messageId: '$event.messageId',
                  createdAt: '$event.createdAt',
                  role: '$event.role',
                  text: prefix(string('$event.excerpt'), excerptChars),
                  ...(shorter && { redactionText: '$event.redactionText' }),
                  truncated: {
                    $or: [
                      '$event.moreParts',
                      { $gt: [{ $strLenCP: string('$event.excerpt') }, excerptChars] },
                    ],
                  },
                },
                null,
              ],
            },
          },
        },
      ])
        .read('primary')
        .option({ maxTimeMS: timeoutMs });
      if (!(await current(scope, row))) return null;
      const next = page(rows, limit);
      return { rows: rows.flatMap(({ event }) => (event ? [event] : [])), next };
    },
    async readSessionUsage(scope, conversationId, access) {
      const row = await authorized(scope, conversationId, access);
      if (!row) return null;
      const Transaction = mongoose.models.Transaction as Model<ITransaction>;
      const rows = await Transaction.find({
        ...scopeFor(scope),
        conversationId,
        tokenType: { $in: ['prompt', 'completion'] },
      })
        .select('-_id tokenType rawAmount tokenValue')
        .sort({ _id: -1 })
        .limit(ledgerRows + 1)
        .read('primary')
        .maxTimeMS(timeoutMs)
        .lean<UsageRow[]>();
      if (!(await current(scope, row))) return null;
      const capped = rows.length > ledgerRows;
      if (capped) rows.pop();
      return { rows, capped };
    },
  };
}

type ArrayRow = Row & { event: Event | null };
