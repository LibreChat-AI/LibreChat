import { logger } from '@librechat/data-schemas';
import type { createMethods } from '@librechat/data-schemas';
import type { ServerRequest } from '~/types';

import { createAgentUsage } from './runs';

export type UsageWriter = ReturnType<typeof createMethods>['recordItemUsage'];

export type TurnUsage = {
  agents: ReturnType<typeof createAgentUsage>;
  skill(id: string): void;
  prompt(id: string): void;
  mcp(id: string, failed: boolean): void;
};

type Options = {
  enabled?: boolean;
  retentionDays?: number;
  user?: { id?: string; tenantId?: string } | null;
  isResume?: boolean;
  secret?: string;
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
  if (enabled !== true || isResume || !userId) {
    return;
  }
  if (!secret || !write) {
    logger.warn('[usage] Missing usage storage or key');
    return;
  }

  const tenantId = user?.tenantId;
  const skills = new Set<string>();
  const record = (kind: 'agent' | 'skill' | 'prompt' | 'mcp', itemId: string, failed = false) => {
    const at = new Date();
    setImmediate(() => {
      void Promise.resolve()
        .then(() => write({ kind, itemId, userId, tenantId, secret, at, retentionDays, failed }))
        .catch(() => logger.warn('[usage] Dropped item usage write', { kind }));
    });
  };

  return {
    agents: createAgentUsage((id, failed) => record('agent', id, failed)),
    skill(id) {
      if (!skills.has(id)) {
        skills.add(id);
        record('skill', id);
      }
    },
    mcp(id, failed) {
      record('mcp', id, failed);
    },
    prompt(id) {
      record('prompt', id);
    },
  };
}

/** Bind collection to the foreground turn, before any agents or tools are initialized. */
export function withTurnUsage<T extends { req: ServerRequest; isResume?: boolean }, R>(
  initialize: (params: T & { turnUsage?: TurnUsage }) => R,
  storage: Pick<Options, 'secret' | 'write'>,
): (params: T) => R {
  return (params: T) => {
    const { req, isResume } = params;
    const settings = req.config?.interfaceConfig;
    const turnUsage = createTurnUsage({
      ...storage,
      enabled: settings?.usageStats,
      retentionDays: settings?.usageStatsRetentionDays,
      user: req.user,
      isResume,
    });
    return initialize({ ...params, turnUsage });
  };
}
