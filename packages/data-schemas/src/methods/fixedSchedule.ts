import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ClientSession, FilterQuery, Model } from 'mongoose';
import type { IConversation, IMessage } from '~/types';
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

const eligible: FilterQuery<IConversation> = {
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
  options?: { retention?: boolean; session?: ClientSession },
) => Promise<void>;

export function createFixedScheduleHold(mongoose: typeof import('mongoose')): {
  acquire: (scope: Scope, token: string) => Promise<boolean>;
  release: (scope: Scope, token: string) => Promise<void>;
  claim: FixedScheduleClaim;
} {
  const model = () => mongoose.models.Conversation as Model<IConversation>;
  const partition = (scope: Scope) => {
    if (getTenantId() === SYSTEM_TENANT_ID) throw new FixedScheduleConflict();
    return { ...scope, ...tenantPartitionFilter('Fixed schedule conversation') };
  };

  const release = async (scope: Scope, token: string) => {
    await withoutMeiliIndexing(
      model().updateOne(
        { ...partition(scope), fixedScheduleHold: token },
        { $unset: { fixedScheduleHold: 1 } },
        { timestamps: false },
      ),
    );
  };

  return {
    acquire: async (scope, token) => {
      if (!scope.user || !scope.conversationId || !token) return false;
      const filter = partition(scope);
      const held = await withoutMeiliIndexing(
        model().findOneAndUpdate(
          { ...filter, ...eligible, ...noFixedScheduleHold, playgroundPublication: null },
          { $set: { fixedScheduleHold: token } },
          { timestamps: false, projection: { _id: 1 } },
        ),
      ).lean();
      if (!held) return false;
      try {
        const Message = mongoose.models.Message as Model<IMessage>;
        const owner = { userId: scope.user, tenantId: getTenantId() };
        const checks = await Promise.all([
          Message.exists({ ...filter, expiredAt: { $ne: null } }).read('primary'),
          createStoredResponseModel(mongoose)
            .exists({
              ...responseOwnerFilter(owner),
              conversationId: scope.conversationId,
              expiredAt: { $ne: null },
            })
            .read('primary'),
          createResponseScopeModel(mongoose).exists({
            _id: responseScopeKeys(owner, scope.conversationId)[1],
            $or: [{ expiredAt: { $ne: null } }, { closed: true }],
          }),
        ]);
        if (!checks.some(Boolean)) return true;
      } catch (error) {
        await release(scope, token);
        throw error;
      }
      await release(scope, token);
      return false;
    },
    release,
    claim: async (scope, { retention, session } = {}) => {
      const occurrence = writer.getStore();
      const token =
        occurrence?.user === scope.user &&
        occurrence.conversationId === scope.conversationId &&
        occurrence.tenantId === getTenantId()
          ? occurrence.token
          : undefined;
      if (token != null && retention) throw new FixedScheduleConflict();
      const filter = partition(scope);
      const matched = await withoutMeiliIndexing(
        model().findOneAndUpdate(
          token == null
            ? { ...filter, ...noFixedScheduleHold }
            : { ...filter, ...eligible, fixedScheduleHold: token },
          { $set: { fixedScheduleClaim: randomUUID() } },
          { timestamps: false, projection: { _id: 1 }, session },
        ),
      ).lean();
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
      throw new FixedScheduleConflict();
    },
  };
}
