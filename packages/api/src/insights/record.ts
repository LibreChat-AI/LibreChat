import { logger } from '@librechat/data-schemas';
import type { createMethods } from '@librechat/data-schemas';

export type UsageWriter = ReturnType<typeof createMethods>['recordItemUsage'];

export type TurnUsage = {
  skill(id: string): void;
  prompt(id: string): void;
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
  const record = (kind: 'skill' | 'prompt', itemId: string) => {
    const at = new Date();
    setImmediate(() => {
      void Promise.resolve()
        .then(() => write({ kind, itemId, userId, tenantId, secret, at, retentionDays }))
        .catch(() => logger.warn('[usage] Dropped item usage write', { kind }));
    });
  };

  return {
    skill(id) {
      if (!skills.has(id)) {
        skills.add(id);
        record('skill', id);
      }
    },
    prompt(id) {
      record('prompt', id);
    },
  };
}
