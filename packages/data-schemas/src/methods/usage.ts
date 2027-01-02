import { createHmac } from 'node:crypto';
import { usageKinds, resolveAgentSkillsScope, SkillsScope } from 'librechat-data-provider';
import type {
  ItemUsage,
  AgentToolOptions,
  ToolCause,
  ToolFault,
  ToolDoubt,
  UsagePage,
  UsageItem,
  FullUsageSection,
  UsageRow,
  UsageDays,
  UsageKind,
  ToolResultsPage,
} from 'librechat-data-provider';
import type { PipelineStage } from 'mongoose';
import type { CallGroup, CallScope } from './usageCalls';
import type { StoredKind } from '~/models/usage';
import type { ToolReport } from './usageTools';
import type { Catalog } from './usageCatalog';
import { createUsageModel, createUsageCoverageModel } from '~/models/usage';
import { agentCalls, callFilter, groupCalls } from './usageCalls';
import { tenantSafeBulkWrite } from '~/utils/tenantBulkWrite';
import { createConversationModel } from '~/models/convo';
import { endings, usageCatalog } from './usageCatalog';
import { createAgentModel } from '~/models/agent';
import { createSkillModel } from '~/models/skill';
import { usagePartition } from './usageScope';
import { agentChats } from './insightsScope';
import { rankTools } from './usageTools';

const dayMs = 86_400_000;
const batchSize = 100;

type Item = { tenantId: string | undefined; kind: UsageKind; itemId: string };
type Use = Omit<Item, 'kind'> & {
  kind: StoredKind;
  /** The saved agent that made a `call`, or nothing in a chat without one. */
  agentId?: string;
  userId: string;
  /** The deployment's key, or the one derived from it for this tenant (`deriveUsageKey`). */
  secret: string | Buffer;
  at?: Date;
  failed?: boolean;
  cause?: ToolCause;
  /** What kind of error ended a `call`. */
  fault?: ToolFault;
  /** How many results of a `call` were rated, and the doubts among them. */
  ratings?: Partial<Record<'rated' | ToolDoubt, number>>;
  /** 0 for the end of a call that was counted before. */
  uses?: 0 | 1;
  retentionDays?: number;
};

type Report = Catalog & { start: Date; end: Date; now: Date; limit: number };
type Detail = Item & ({ days: UsageDays; now?: Date } | Pick<Report, 'start' | 'end' | 'now'>);
type Ranked = Omit<UsageRow, 'name' | 'lastUsed'> & { lastUsed: Date };

/** The item of a `call` row. An agent's id has no slash, so the first one ends it. */
function callItem(agentId: string | undefined, tool: string): string {
  return `${agentId ?? ''}/${tool}`;
}

function empty(): ItemUsage {
  return { users: 0, uses: 0, failed: 0, lastUsed: null, daily: [] };
}

/** The key that hides who used an item, for the records of one tenant. */
export function deriveUsageKey(secret: string, tenantId: string | null): Buffer {
  return createHmac('sha256', secret)
    .update(JSON.stringify(['librechat:usage:v1', tenantId]))
    .digest();
}

export interface UsageMethods {
  updateUsageCoverage(
    tenantId: string | undefined,
    at: Date,
    retentionDays: number | null,
  ): Promise<void>;
  getUsageSince(
    tenantId: string | undefined,
    now?: Date,
    kind?: 'tool' | 'call',
  ): Promise<Date | null>;
  resolveUsageItem(input: Catalog & Item & { ownerId?: string }): Promise<UsageItem | null>;
  getUsageComparison(
    input: Report & { page: number; kind?: UsageKind; order?: 'asc' | 'desc' },
  ): Promise<UsagePage>;
  getUsageSections(input: Report & { agentId?: string }): Promise<FullUsageSection[]>;
  /** Several uses are sent to the database together. */
  recordItemUsage(...uses: Use[]): Promise<void>;
  getUsageAgentTools(
    tenantId: string | undefined,
    agentId: string,
  ): Promise<{
    tools: string[];
    actions?: string[];
    servers?: string[];
    options?: AgentToolOptions;
    skills: boolean;
    authoring: boolean;
  }>;
  getToolResults(input: ToolReport): Promise<Omit<ToolResultsPage, 'partial'>>;
  /** The calls of each agent and tool, with what their rows name: the agents that still exist among
   *  those with a miss, and the servers. */
  getUsageCalls(input: CallScope & Pick<Catalog, 'configured'>): Promise<{
    calls: CallGroup[];
    agents: Map<string, string>;
    servers: string[];
  }>;
  getItemUsage(input: Detail): Promise<ItemUsage>;
  purgeItemUsage(input: Item): Promise<void>;
}

function identity({ tenantId, kind, itemId }: Pick<Use, keyof Item>) {
  if (!itemId) throw new Error('Invalid item usage scope');
  return { tenantId: usagePartition(tenantId), kind, itemId };
}

function midnight(at: Date) {
  return new Date(Math.floor(at.getTime() / dayMs) * dayMs);
}

export function createUsageMethods(mongoose: typeof import('mongoose')): UsageMethods {
  const model = createUsageModel(mongoose);
  const coverage = createUsageCoverageModel(mongoose);

  const observed = new Map<string | null, Map<string, Promise<void> | true>>();
  let observedDay = 0;

  async function updateUsageCoverage(
    tenantId: string | undefined,
    at: Date,
    retentionDays: number | null,
  ) {
    const filter = { tenantId: usagePartition(tenantId) };
    if (retentionDays === null) {
      // Only remove the marker. Never create a record while collection is off.
      await coverage.deleteOne(filter);
      observed.delete(filter.tenantId);
      return;
    }
    const previous = await coverage.findOneAndUpdate(
      filter,
      { $min: { retentionDays, tools: at, calls: at }, $setOnInsert: { since: at } },
      { upsert: true, returnDocument: 'before' },
    );
    if (!previous) observed.delete(filter.tenantId);
    // Older buckets keep their earlier expiry. After an increase we can
    // guarantee complete windows only from the change forward.
    if (previous && previous.retentionDays < retentionDays) {
      await coverage.updateOne(filter, { $max: { since: at, retentionDays } });
    }
  }

  async function getUsageSince(
    tenantId: string | undefined,
    now = new Date(),
    kind?: 'tool' | 'call',
  ) {
    return (await coverageWindow(tenantId, now, kind))?.start ?? null;
  }

  async function coverageWindow(
    tenantId: string | undefined,
    now = new Date(),
    kind?: 'tool' | 'call',
  ) {
    const row = await coverage
      .findOne({ tenantId: usagePartition(tenantId) })
      .read('primary')
      .lean();
    const counted = kind === 'call' ? row?.calls : row?.tools;
    if (!row || (kind && !counted)) return null;
    // The viewer may retain activity longer than the deployment. Only days
    // inside both the collection interval and the tenant TTL are complete.
    const today = midnight(now).getTime();
    let first = today - (row.retentionDays - 1) * dayMs;
    // A shorter actor TTL can leave gaps after expiry. Bound the potential
    // loss by the last day that TTL was actually used, even after a restart.
    for (const [days, window] of Object.entries(row.windows ?? {})) {
      const expired = today - Number(days) * dayMs;
      if (expired >= window.first.getTime()) {
        first = Math.max(first, Math.min(expired, window.last.getTime()) + dayMs);
      }
    }
    const since = Math.max(row.since.getTime(), kind && counted ? counted.getTime() : 0);
    return { start: new Date(Math.max(first, since)), since: row.since };
  }
  const { resolveUsageItem, names, agentNames, serverNames, liveStages } = usageCatalog(mongoose);

  // Coalesce shorter policies by tenant and UTC day, never by actor. The
  // default TTL needs no extra write. Only deployment changes create coverage.
  async function noteRetention(tenantId: string | null, days: number, day: Date) {
    const today = midnight(new Date()).getTime();
    if (today !== observedDay) {
      observed.clear();
      observedDay = today;
    }
    const policies = observed.get(tenantId) ?? new Map<string, Promise<void> | true>();
    observed.set(tenantId, policies);
    const key = days + ':' + day.getTime();
    const existing = policies.get(key);
    if (existing === true) return;
    if (existing) return existing;
    const pending = coverage
      .updateOne(
        { tenantId },
        {
          $min: { [`windows.${days}.first`]: day },
          $max: { [`windows.${days}.last`]: day },
        },
      )
      .then((result) => {
        if (result.matchedCount) policies.set(key, true);
        else policies.delete(key);
      })
      .catch((error) => {
        policies.delete(key);
        throw error;
      });
    policies.set(key, pending);
    return pending;
  }

  async function prepare(input: Use) {
    const { userId, secret, at = new Date(), cause, uses = 1, retentionDays = 90 } = input;
    const { kind, agentId, fault, ratings } = input;
    const failed = input.failed === true || cause === 'failed';
    if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 90) {
      throw new RangeError('Invalid usage retention');
    }
    if (!secret || !userId) {
      throw new Error('Missing item usage identity');
    }
    const shared = kind === 'call';
    const item = identity(shared ? { ...input, itemId: callItem(agentId, input.itemId) } : input);
    const key = typeof secret === 'string' ? deriveUsageKey(secret, item.tenantId) : secret;
    const actor = shared ? '' : createHmac('sha256', key).update(userId).digest('hex');
    const day = midnight(at);
    if (retentionDays < 90) await noteRetention(item.tenantId, retentionDays, day);
    return {
      filter: { ...item, day, actor },
      update: {
        $inc: {
          uses,
          failed: Number(failed),
          ...(cause && cause !== 'failed' && { [cause]: 1 }),
          ...(shared && { ...ratings, ...(fault && { [fault]: 1 }) }),
        },
        $max: { lastUsed: at },
        // A change of policy can shorten a live bucket but never extend its lifetime.
        $min: { expiresAt: new Date(day.getTime() + retentionDays * dayMs) },
      },
      upsert: true,
    };
  }

  async function recordItemUsage(...uses: Use[]) {
    const writes = await Promise.all(uses.map(prepare));
    if (writes.length === 1) {
      const [{ filter, update, upsert }] = writes;
      await model.updateOne(filter, update, { upsert });
      return;
    }
    await tenantSafeBulkWrite(
      model,
      writes.map((updateOne) => ({ updateOne })),
      { ordered: false },
    );
  }

  async function getItemUsage(input: Detail): Promise<ItemUsage> {
    const now = input.now ?? new Date();
    const end = midnight(now).getTime() + dayMs;
    const day =
      'days' in input
        ? { $gte: new Date(end - input.days * dayMs), $lt: new Date(end) }
        : { $gte: input.start, $lt: input.end };
    return series({ ...identity(input), day, expiresAt: { $gt: now } }, false);
  }

  async function series(
    match: Record<string, unknown>,
    acrossItems: boolean,
    stages: PipelineStage[] = [],
  ) {
    // Each account contributes at most one row per day. Count it on its first
    // active day in this window so the series and totals come from one read.
    const rows = await model.aggregate<{
      _id: Date;
      users: number;
      uses: number;
      failed: number;
      lastUsed: Date;
    }>(
      [
        { $match: match },
        ...stages,
        ...(acrossItems
          ? [
              {
                $group: {
                  _id: { actor: '$actor', day: '$day' },
                  uses: { $sum: '$uses' },
                  failed: { $sum: '$failed' },
                  lastUsed: { $max: '$lastUsed' },
                },
              },
              {
                $project: { actor: '$_id.actor', day: '$_id.day', uses: 1, failed: 1, lastUsed: 1 },
              },
            ]
          : []),
        {
          $group: {
            _id: '$actor',
            first: { $min: '$day' },
            days: {
              $push: { day: '$day', uses: '$uses', failed: '$failed', lastUsed: '$lastUsed' },
            },
          },
        },
        { $unwind: '$days' },
        {
          $group: {
            _id: '$days.day',
            users: { $sum: { $cond: [{ $eq: ['$first', '$days.day'] }, 1, 0] } },
            uses: { $sum: '$days.uses' },
            failed: { $sum: '$days.failed' },
            lastUsed: { $max: '$days.lastUsed' },
          },
        },
        { $sort: { _id: 1 } },
      ],
      { allowDiskUse: true },
    );
    const result = empty();
    for (const { _id, users, uses, failed, lastUsed } of rows) {
      result.users += users;
      result.uses += uses;
      result.failed += failed;
      result.lastUsed = lastUsed.toISOString();
      result.daily.push({ date: _id.toISOString().slice(0, 10), uses, failed });
    }
    return result;
  }

  function ranked(scope: Report, kind?: UsageKind, order: 1 | -1 = -1) {
    const { start, end, now } = scope;
    if (!(start < end) || end.getTime() - start.getTime() > 90 * dayMs) {
      throw new RangeError('Invalid usage period');
    }
    return model
      .aggregate<Ranked>(
        [
          {
            $match: {
              tenantId: usagePartition(scope.tenantId),
              kind: kind ?? { $in: usageKinds },
              day: { $gte: start, $lt: end },
              expiresAt: { $gt: now },
            },
          },
          {
            $group: {
              _id: { kind: '$kind', itemId: '$itemId', actor: '$actor' },
              uses: { $sum: '$uses' },
              failed: { $sum: '$failed' },
              lastUsed: { $max: '$lastUsed' },
            },
          },
          {
            $group: {
              _id: { kind: '$_id.kind', itemId: '$_id.itemId' },
              users: { $sum: 1 },
              uses: { $sum: '$uses' },
              failed: { $sum: '$failed' },
              lastUsed: { $max: '$lastUsed' },
            },
          },
          {
            $project: {
              _id: 0,
              kind: '$_id.kind',
              itemId: '$_id.itemId',
              uses: 1,
              users: 1,
              failed: 1,
              lastUsed: 1,
            },
          },
          { $sort: { uses: order, kind: 1, itemId: 1 } },
        ],
        { allowDiskUse: true },
      )
      .cursor({ batchSize });
  }

  /** Resolve names in bounded batches before pagination. A missing item
   * consumes no page slot, and only the requested page is kept in memory. */
  async function* live(scope: Report, kind?: UsageKind, order?: 1 | -1) {
    async function* resolve(batch: Ranked[]) {
      const current = await names(scope, batch);
      for (const row of batch) {
        const name = current.get(row.kind + ':' + row.itemId);
        if (name != null) yield { ...row, name, lastUsed: row.lastUsed.toISOString() };
      }
    }
    const cursor = ranked(scope, kind, order);
    let batch: Ranked[] = [];
    try {
      for await (const row of cursor) {
        batch.push(row);
        if (batch.length === batchSize) {
          yield* resolve(batch);
          batch = [];
        }
      }
      if (batch.length) yield* resolve(batch);
    } finally {
      await cursor.close();
    }
  }

  async function getUsageComparison(
    input: Report & { page: number; kind?: UsageKind; order?: 'asc' | 'desc' },
  ): Promise<UsagePage> {
    const items: UsageRow[] = [];
    const { page, limit } = input;
    let skip = (page - 1) * limit;
    for await (const row of live(input, input.kind, input.order === 'asc' ? 1 : -1)) {
      if (skip-- > 0) continue;
      if (items.length === limit) return { items, page, hasMore: true };
      items.push(row);
    }
    return { items, page, hasMore: false };
  }

  async function getUsageSections(
    input: Report & { agentId?: string },
  ): Promise<FullUsageSection[]> {
    if (input.agentId) {
      const { agentId, tenantId, now, start, end } = input;
      const totals = await getItemUsage({
        tenantId,
        kind: 'agent',
        itemId: agentId,
        start,
        end,
        now,
      });
      const section: FullUsageSection = { ...totals, kind: 'agent', items: [] };
      if (totals.uses) return [section];
      // A detached result can arrive on a later day than its run.
      const partition = { tenantId: usagePartition(tenantId), expiresAt: { $gt: now } };
      const calls = { ...partition, kind: 'call' as const, ...agentCalls(agentId) };
      if (await model.exists({ ...calls, day: { $gte: start, $lt: end } })) return [section];
      const [retained, window, latest] = await Promise.all([
        model.exists({ ...partition, $or: [{ kind: 'agent', itemId: agentId }, calls] }),
        coverageWindow(tenantId, now),
        // Include written child threads. A rename or pin changes updatedAt without
        // a run. Use the existing agent indexes, including legacy missing flags.
        createConversationModel(mongoose)
          .findOne({
            tenantId: partition.tenantId,
            isTemporary: { $in: [false, null] },
            user: { $nin: [null, ''] },
            'messages.0': { $exists: true },
            ...agentChats([agentId]),
          })
          .sort({ createdAt: -1 })
          .select('createdAt')
          .lean(),
      ]);
      const last = latest?.createdAt;
      if (retained) section.empty = 'outside';
      // A retention increase can advance the coverage marker. It is not a first-ever date.
      else if (last && window && last < window.since) section.empty = 'older';
      else if (last && window && last < window.start) section.empty = 'expired';
      else if (last && (last < start || last >= end)) section.empty = 'outside';
      // A worker can have charges without a saved chat or a retained run.
      else section.empty = 'unavailable';
      return [section];
    }
    const groups = new Map(
      usageKinds.map((kind) => [kind, { ids: new Array<string>(), items: new Array<UsageRow>() }]),
    );
    for await (const row of live(input)) {
      const group = groups.get(row.kind)!;
      // One extra id selects the database join for larger catalogs.
      if (group.ids.length <= batchSize) group.ids.push(row.itemId);
      if (group.items.length < input.limit) group.items.push(row);
    }
    return Promise.all(
      usageKinds.map(async (kind) => {
        const { ids, items } = groups.get(kind)!;
        const join = ids.length > batchSize;
        const totals = ids.length
          ? await series(
              {
                tenantId: usagePartition(input.tenantId),
                kind,
                ...(!join && { itemId: { $in: ids } }),
                day: { $gte: input.start, $lt: input.end },
                expiresAt: { $gt: input.now },
              },
              true,
              join ? liveStages(input, kind) : [],
            )
          : empty();
        return { kind, items, ...totals };
      }),
    );
  }

  /** Read the saved selection afresh. An all-skills run can also load personal plugins. */
  const getUsageAgentTools: UsageMethods['getUsageAgentTools'] = async (tenant, agentId) => {
    const tenantId = usagePartition(tenant);
    const agent = await createAgentModel(mongoose)
      .findOne({ tenantId, id: agentId })
      .select(
        'tools actions mcpServerNames tool_options skills skills_enabled skills_scope skill_authoring_enabled',
      )
      .read('primary')
      .lean();
    const scope = resolveAgentSkillsScope(
      agent?.skills,
      agent?.skills_enabled,
      agent?.skills_scope,
    );
    const ids =
      scope === SkillsScope.selected
        ? agent?.skills?.filter((id) => mongoose.isObjectIdOrHexString(id))
        : undefined;
    const skills = ids?.length
      ? await createSkillModel(mongoose)
          .find({ tenantId, _id: { $in: ids }, deletingAt: { $exists: false } })
          .select('allowedTools')
          .read('primary')
          .lean()
      : [];
    return {
      tools: [...(agent?.tools ?? []), ...skills.flatMap((skill) => skill.allowedTools ?? [])],
      actions: agent?.actions,
      servers: agent?.mcpServerNames,
      options: agent?.tool_options,
      skills: scope !== SkillsScope.none,
      authoring: agent?.skill_authoring_enabled === true,
    };
  };

  /** Expand whole servers against the keys in this report only. With several
   * possible boundaries, keep a name only when a single live server matches. */
  async function resolveSelection(input: CallScope & Partial<Pick<Catalog, 'configured'>>) {
    const { selection, agentId } = input;
    if (!agentId || !selection?.servers.length) return { selection };
    const rows = await model.aggregate<{ _id: string }>(
      [{ $match: callFilter(input) }, { $group: { _id: '$itemId' } }],
      { allowDiskUse: true },
    );
    const selected = new Set(selection.servers);
    const names = new Set(selection.names);
    const candidates = new Map<string, string[]>();
    for (const { _id } of rows) {
      const tool = _id.slice(agentId.length + 1);
      const suffixes = endings(tool);
      if (!names.has(tool) && !suffixes.some((server) => selected.has(server))) continue;
      if (suffixes.length === 1) names.add(tool);
      else if (suffixes.length > 1) candidates.set(tool, suffixes);
    }
    const known = new Set(
      await serverNames({ ...input, configured: input.configured ?? [] }, [...candidates.keys()]),
    );
    const servers = new Set<string>();
    for (const [tool, suffixes] of candidates) {
      // splitMCPToolKey chooses the longest known suffix. A wildcard cannot
      // settle a tie between two servers, even if one has a longer name.
      const matches = suffixes.filter((server) => known.has(server));
      if (matches.length === 1 && selected.has(matches[0])) names.add(tool);
      if (names.has(tool) && matches.length) servers.add(matches[0]);
    }
    return { selection: { ...selection, names: [...names] }, servers: [...servers] };
  }

  async function getUsageCalls(input: CallScope & Pick<Catalog, 'configured'>) {
    const resolved = await resolveSelection(input);
    const calls = await groupCalls(model, { ...input, selection: resolved.selection });
    const missed = calls.filter(({ agentId, misses }) => agentId && misses.length > 0);
    const [agents, servers] = await Promise.all([
      agentNames(input, [...new Set(missed.map(({ agentId }) => agentId))]),
      resolved.servers ?? serverNames(input, [...new Set(calls.map(({ tool }) => tool))]),
    ]);
    return { calls, agents, servers };
  }

  async function purgeItemUsage(input: Item) {
    await model.deleteMany(identity(input));
  }

  return {
    updateUsageCoverage,
    getUsageSince,
    resolveUsageItem,
    getUsageComparison,
    getUsageSections,
    getToolResults: async (input) => {
      const { selection } = await resolveSelection(input);
      return rankTools(model, { ...input, selection });
    },
    getUsageCalls,
    getUsageAgentTools,
    recordItemUsage,
    getItemUsage,
    purgeItemUsage,
  };
}
