import { logger } from '@librechat/data-schemas';
import type { createMethods } from '@librechat/data-schemas';
import type { ToolCause } from 'librechat-data-provider';
import type { ServerRequest } from '~/types';

import { createAgentUsage } from './runs';

export type UsageWriter = ReturnType<typeof createMethods>['recordItemUsage'];
type Uses = Parameters<UsageWriter>;

export type TurnUsage = {
  /** Absent on a resumed turn, whose first part already counted its agents. */
  agents?: ReturnType<typeof createAgentUsage>;
  skill(id: string): void;
  prompt(id: string): void;
  mcp(id: string, failed: boolean): void;
  /** One call of a tool, with the cause when it gave no result. */
  tool(name: string, cause?: ToolCause): void;
  /** The cause a background call ended with. The call itself was counted when it was sent. */
  settle(name: string, cause: ToolCause | undefined, sent: Date): void;
};

type Options = {
  enabled?: boolean;
  retentionDays?: number;
  user?: { id?: string; tenantId?: string } | null;
  isResume?: boolean;
  secret?: string | Buffer;
  write?: UsageWriter;
};

/** One recorder per turn, shared by every agent and tool in the turn. */
export function createTurnUsage({
  enabled,
  retentionDays,
  user,
  isResume,
  secret,
  write,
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
  /** Uses recorded in the same moment, such as an MCP call and its tool, share one write. */
  const flush = () => {
    const uses = due;
    due = [];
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
  /** Each call is made once, before or after an approval, so a resumed turn counts its own. */
  const calls = {
    mcp(id: string, failed: boolean) {
      record({ kind: 'mcp', itemId: id, failed });
    },
    tool(name: string, cause?: ToolCause) {
      record({ kind: 'tool', itemId: name, cause });
    },
    settle(name: string, cause: ToolCause | undefined, sent: Date) {
      if (cause) record({ kind: 'tool', itemId: name, cause, at: sent, uses: 0 });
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

type UsageSettings = { usageStats?: boolean; usageStatsRetentionDays?: number };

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
