import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { EModelEndpoint } from 'librechat-data-provider';
import type { ClientSession, QueryFilter, Model } from 'mongoose';
import type { IConversation, IMessage } from '~/types';
import { assertGenerationClaim, onceForGeneration } from './generationFence';
import { tenantPartitionFilter } from '~/models/plugins/tenantIsolation';
import { responseOwnerFilter, responseScopeKeys } from './responseScope';
import { getTenantId, SYSTEM_TENANT_ID } from '~/config/tenantContext';
import { withoutMeiliIndexing } from '~/models/plugins/mongoMeili';
import { createResponseScopeModel } from '~/models/responseScope';
import { createStoredResponseModel } from '~/models/response';

interface Scope {
  user: string;
  conversationId: string;
}

interface Target extends Scope {
  agentId: string;
  chatProjectId?: string | null;
}

interface Occurrence extends Scope {
  tenantId?: string;
  token: string;
}

export interface FixedOccurrence {
  scheduleId: string;
  scheduledFor: string | Date;
  userId: string;
  tenantId?: string;
  conversationId: string;
}

/** Equality fence, not a credential. Only trusted run/job records grant writer scope. */
export function fixedOccurrenceToken(ref: FixedOccurrence): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        ref.scheduleId,
        new Date(ref.scheduledFor).toISOString(),
        ref.userId,
        ref.tenantId ?? null,
        ref.conversationId,
      ]),
    )
    .digest('hex');
}

const writer = new AsyncLocalStorage<Occurrence>();
export const noFixedScheduleHold: { fixedScheduleHold: null } = { fixedScheduleHold: null };

const eligible: QueryFilter<IConversation> = {
  expiredAt: null,
  retentionDeadline: null,
  isTemporary: { $ne: true },
  subagentThread: { $exists: false },
};

export class FixedScheduleConflict extends Error {
  readonly code = 'fixed_schedule_conflict';

  constructor() {
    super('Conversation is unavailable for this write.');
  }
}

export function withFixedScheduleWriter<T>(
  occurrence: Occurrence,
  run: () => Promise<T>,
): Promise<T> {
  return writer.run(occurrence, run);
}

export type FixedScheduleClaim = (
  scope: Scope,
  options?: {
    retention?: boolean;
    session?: ClientSession;
    stamp?: boolean;
    /** The document that the caller creates itself if the conversation is new. Another attempt of
     * the same caller may have stored it already; it counts as new all the same. */
    created?: string;
  },
) => Promise<void>;

export interface FixedScheduleWrites {
  claimFixedScheduleWrite?: FixedScheduleClaim;
}

export function fixedScheduleClaim(deps?: FixedScheduleWrites): FixedScheduleClaim | undefined {
  return deps?.claimFixedScheduleWrite;
}

export function createFixedScheduleHold(mongoose: typeof import('mongoose')): {
  available: (target: Target) => Promise<boolean>;
  acquire: (
    scope: Scope,
    token: string,
    target?: Pick<Target, 'agentId' | 'chatProjectId'>,
  ) => Promise<boolean>;
  held: (scope: Scope, token: string) => Promise<boolean>;
  release: (scope: Scope, token: string) => Promise<void>;
  claim: FixedScheduleClaim;
} {
  const model = () => mongoose.models.Conversation as Model<IConversation>;
  const partition = (scope: Scope) => {
    if (getTenantId() === SYSTEM_TENANT_ID) throw new FixedScheduleConflict();
    return {
      user: scope.user,
      conversationId: scope.conversationId,
      ...tenantPartitionFilter('Fixed schedule conversation'),
    };
  };

  const destination = (target: Pick<Target, 'agentId' | 'chatProjectId'>) => ({
    endpoint: EModelEndpoint.agents,
    agent_id: target.agentId,
    chatProjectId: target.chatProjectId ?? null,
    agentEventBinding: null,
  });
  const childrenExpire = async (scope: Scope) => {
    const Message = mongoose.models.Message as Model<IMessage>;
    const owner = { userId: scope.user, tenantId: getTenantId() };
    const checks = await Promise.all([
      Message.exists({ ...partition(scope), expiredAt: { $ne: null } }).read('primary'),
      createStoredResponseModel(mongoose)
        .exists({
          ...responseOwnerFilter(owner),
          conversationId: scope.conversationId,
          expiredAt: { $ne: null },
        })
        .read('primary'),
      createResponseScopeModel(mongoose)
        .exists({
          _id: responseScopeKeys(owner, scope.conversationId)[1],
          $or: [{ expiredAt: { $ne: null } }, { closed: true }],
        })
        .read('primary'),
    ]);
    return checks.some(Boolean);
  };

  const durable = { timestamps: false, writeConcern: { w: 'majority' as const, j: true } };
  const release = async (scope: Scope, token: string) => {
    await withoutMeiliIndexing(
      model().updateOne(
        { ...partition(scope), fixedScheduleHold: token },
        { $unset: { fixedScheduleHold: 1 } },
        durable,
      ),
    );
  };

  return {
    available: async (target) => {
      const parent = await model()
        .exists({
          ...partition(target),
          ...eligible,
          ...destination(target),
          messageDeletionInProgress: null,
          playgroundPublication: null,
        })
        .read('primary');
      return parent != null && !(await childrenExpire(target));
    },
    acquire: async (scope, token, target) => {
      if (!scope.user || !scope.conversationId || !token) return false;
      const filter = partition(scope);
      const held = await withoutMeiliIndexing(
        model().findOneAndUpdate(
          {
            ...filter,
            ...eligible,
            ...noFixedScheduleHold,
            messageDeletionInProgress: null,
            playgroundPublication: null,
            ...(target && destination(target)),
          },
          { $set: { fixedScheduleHold: token } },
          { ...durable, projection: { _id: 1 } },
        ),
      ).lean();
      if (!held) return false;
      try {
        if (!(await childrenExpire(scope))) return true;
      } catch (error) {
        await release(scope, token);
        throw error;
      }
      await release(scope, token);
      return false;
    },
    held: async (scope, token) =>
      (await model()
        .exists({ ...partition(scope), fixedScheduleHold: token })
        .read('primary')
        .readConcern('majority')) != null,
    release,
    claim: async (scope, { retention, session, stamp, created } = {}) => {
      assertGenerationClaim({ ...scope, tenantId: getTenantId() });
      const occurrence = writer.getStore();
      const token =
        occurrence?.user === scope.user &&
        occurrence.conversationId === scope.conversationId &&
        occurrence.tenantId === getTenantId()
          ? occurrence.token
          : undefined;
      if (token != null && retention) throw new FixedScheduleConflict();
      const filter = { ...partition(scope), ...(created && { _id: { $ne: created } }) };
      if (token == null && session == null && !stamp) {
        /* Outside a transaction the claim is only a check, unless `stamp` asks for the write a
         * transaction makes: a held conversation refuses an ordinary writer. A bound chat
         * generation checks once, at its first write; a hold taken while it runs applies from the
         * conversation's next turn. */
        return onceForGeneration(scope, 'fixedScheduleClaim', async () => {
          const held = await model()
            .exists({ ...filter, fixedScheduleHold: { $ne: null } })
            .read('primary');
          if (held) throw new FixedScheduleConflict();
        });
      }
      const write = () =>
        withoutMeiliIndexing(
          model().findOneAndUpdate(
            token == null
              ? { ...filter, ...noFixedScheduleHold }
              : { ...filter, ...eligible, fixedScheduleHold: token },
            { $set: { fixedScheduleClaim: randomUUID() } },
            { timestamps: false, projection: { _id: 1 }, session },
          ),
        ).lean();
      const matched = await write();
      // New conversations still have no parent. A fixed writer must never recreate one.
      if (
        matched ||
        (token == null &&
          !(await model()
            .exists(filter)
            .read('primary')
            .session(session ?? null)))
      ) {
        return;
      }
      // Without a transaction, the conversation may have been created between the two steps.
      if (stamp && token == null && session == null && (await write())) return;
      throw new FixedScheduleConflict();
    },
  };
}
