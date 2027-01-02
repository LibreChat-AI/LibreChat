import { logger } from '@librechat/data-schemas';
import {
  toolDoubts,
  isEphemeralAgentId,
  stripAgentIdSuffix,
  insightsFixesSchema,
} from 'librechat-data-provider';
import type { ToolCause, ToolFault, ToolRating, TInsightsFixes } from 'librechat-data-provider';
import type { AppConfig, createMethods } from '@librechat/data-schemas';
import type { ServerRequest } from '~/types';

import { createAgentUsage } from './runs';

export type UsageWriter = ReturnType<typeof createMethods>['recordItemUsage'];
type Uses = Parameters<UsageWriter>;

/** The agent that made a call, and the kind of error that ended it. */
export interface CallFacts {
  agentId?: string;
  fault?: ToolFault;
}

/** A call that ended, as its rating needs it. */
export interface EndedCall {
  name: string;
  agentId?: string;
  at: Date;
}

export type TurnUsage = {
  /** Absent on a resumed turn, whose first part already counted its agents. */
  agents?: ReturnType<typeof createAgentUsage>;
  skill(id: string): void;
  prompt(id: string): void;
  mcp(id: string, failed: boolean): void;
  /** One call of a tool, with the cause when it gave no result. */
  tool(name: string, cause?: ToolCause, call?: CallFacts): void;
  /** The cause a background call ended with. The call itself was counted when it was sent. */
  settle(name: string, cause: ToolCause | undefined, sent: Date, call?: CallFacts): void;
  /** Counts a rating on the day of its call. It waits for the next write of the turn, so it seldom
   *  needs one of its own. */
  rating(call: EndedCall, rating: ToolRating): void;
};

type Options = {
  enabled?: boolean;
  retentionDays?: number;
  user?: { id?: string; tenantId?: string } | null;
  isResume?: boolean;
  secret?: string | Buffer;
  write?: UsageWriter;
  /** How sure a rating must be that a call missed before it counts as a doubt. */
  minDoubt?: number;
};

/** Ratings that no other write of the turn takes along are written after this time. */
const RATINGS_MS = 5_000;

/** The reason of a rating that is sure enough to count. */
function readDoubt({ verdict, reason, probability }: ToolRating, minDoubt: number) {
  const missed = probability == null ? Number(verdict === 'no') : 1 - probability;
  return missed >= minDoubt ? toolDoubts.find((doubt) => doubt === reason) : undefined;
}

/** The id of a saved agent. Without one, the id of a run is made of its model and settings. */
export function savedAgent(id: string | undefined): string | undefined {
  return id == null || isEphemeralAgentId(id) ? undefined : stripAgentIdSuffix(id);
}

/** One recorder per turn, shared by every agent and tool in the turn. */
export function createTurnUsage({
  enabled,
  retentionDays,
  user,
  isResume,
  secret,
  write,
  minDoubt = insightsFixesSchema.parse({}).minDoubt,
}: Options): TurnUsage | undefined {
  const userId = user?.id;
  if (enabled !== true || !userId) {
    return;
  }
  if (!secret || !write) {
    logger.warn('[usage] Missing usage storage or key');
    return;
  }

  const tenantId = user?.tenantId;
  const skills = new Set<string>();
  const actor = { userId, tenantId, secret, retentionDays };
  let due: Uses = [];
  const ratings = new Map<string, Uses[number]>();
  let timer: NodeJS.Timeout | undefined;
  /** Uses recorded in the same moment, such as an MCP call and its tool, share one write. */
  const flush = () => {
    const uses = [...due, ...ratings.values()];
    due = [];
    ratings.clear();
    clearTimeout(timer);
    timer = undefined;
    if (uses.length === 0) return;
    void Promise.resolve()
      .then(() => write(...uses))
      .catch(() => {
        const kind = [...new Set(uses.map((use) => use.kind))].join();
        logger.warn('[usage] Dropped item usage write', { kind });
      });
  };
  const record = (use: Omit<Uses[number], keyof typeof actor>) => {
    if (due.length === 0) setImmediate(flush);
    due.push({ at: new Date(), failed: false, ...use, ...actor });
  };
  const recordCall = (
    { agentId, fault }: CallFacts,
    use: Omit<Uses[number], 'kind' | 'agentId' | 'fault' | keyof typeof actor>,
  ) => record({ ...use, kind: 'call', agentId: savedAgent(agentId), fault });
  /** Each call is made once, before or after an approval, so a resumed turn counts its own. */
  const calls = {
    mcp(id: string, failed: boolean) {
      record({ kind: 'mcp', itemId: id, failed });
    },
    tool(name: string, cause?: ToolCause, call?: CallFacts) {
      record({ kind: 'tool', itemId: name, cause });
      if (call) recordCall(call, { itemId: name, cause });
    },
    settle(name: string, cause: ToolCause | undefined, sent: Date, call?: CallFacts) {
      if (!cause) return;
      record({ kind: 'tool', itemId: name, cause, at: sent, uses: 0 });
      if (call) recordCall(call, { itemId: name, cause, at: sent, uses: 0 });
    },
    rating({ name, at, ...call }: EndedCall, found: ToolRating) {
      const agentId = savedAgent(call.agentId);
      const key = JSON.stringify([agentId, name, at.toISOString().slice(0, 10)]);
      const sum = ratings.get(key)?.ratings ?? {};
      const doubt = readDoubt(found, minDoubt);
      ratings.set(key, {
        ...actor,
        at,
        agentId,
        uses: 0,
        kind: 'call',
        itemId: name,
        ratings: {
          ...sum,
          rated: (sum.rated ?? 0) + 1,
          ...(doubt && { [doubt]: (sum[doubt] ?? 0) + 1 }),
        },
      });
      timer ??= setTimeout(flush, RATINGS_MS).unref();
    },
  };
  if (isResume) return { ...calls, skill() {}, prompt() {} };

  return {
    ...calls,
    agents: createAgentUsage((itemId, failed) => record({ kind: 'agent', itemId, failed })),
    skill(id) {
      if (!skills.has(id)) {
        skills.add(id);
        record({ kind: 'skill', itemId: id });
      }
    },
    prompt(id) {
      record({ kind: 'prompt', itemId: id });
    },
  };
}

type UsageSettings = Pick<
  Partial<NonNullable<AppConfig['interfaceConfig']>>,
  'usageStats' | 'usageStatsRetentionDays' | 'insights'
>;

/** What the admin panel saves is merged as it is, without the defaults. */
export function getFixes(insights: UsageSettings['insights']): TInsightsFixes {
  const stored = typeof insights === 'object' ? insights?.fixes : undefined;
  return insightsFixesSchema.catch(insightsFixesSchema.parse({})).parse(stored ?? {});
}

/** One recorder per turn, as the deployment's `interface` settings ask. Reads the key only when on. */
export function createConfiguredTurnUsage(
  settings: UsageSettings | undefined,
  { user, isResume }: Pick<Options, 'user' | 'isResume'>,
  { getSecret, write }: { getSecret: () => string | Buffer | undefined; write?: UsageWriter },
): TurnUsage | undefined {
  return createTurnUsage({
    enabled: settings?.usageStats,
    retentionDays: settings?.usageStatsRetentionDays,
    user,
    isResume,
    secret: settings?.usageStats ? getSecret() : undefined,
    write,
    minDoubt: getFixes(settings?.insights).minDoubt,
  });
}

/** Bind collection to the foreground turn, before any agents or tools are initialized. */
export function withTurnUsage<T extends { req: ServerRequest; isResume?: boolean }, R>(
  initialize: (params: T & { turnUsage?: TurnUsage }) => R,
  storage: { getSecret: () => string | Buffer | undefined; write?: UsageWriter },
): (params: T) => R {
  return (params: T) => {
    const { req, isResume } = params;
    const turnUsage = createConfiguredTurnUsage(
      req.config?.interfaceConfig,
      { user: req.user, isResume },
      storage,
    );
    return initialize({ ...params, turnUsage });
  };
}
