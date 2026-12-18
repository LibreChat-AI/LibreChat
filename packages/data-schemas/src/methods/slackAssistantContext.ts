import type { SlackAssistantContextRecord } from '~/models/slackAssistantContext';
import { createSlackAssistantContextModel } from '~/models/slackAssistantContext';
import { assertChannelTenant, isChannelScopeClosed } from './channelScope';
import { createChannelIndexGate } from './channelIndexes';
import { isChannelOwnerClosed } from './channelOwner';

/**
 * Fixed seven-day TTL for transient split-view channel pointers. Kept internal rather than
 * exposed in `librechat.yaml` to avoid an extra retention knob for ephemeral Slack view metadata
 * that is also deleted immediately on channel retirement or user erasure.
 */
export const SLACK_ASSISTANT_CONTEXT_TTL_MS: number = 7 * 24 * 60 * 60 * 1000;

export interface SlackAssistantContextKey {
  tenantId: string;
  channelId: string;
  teamId: string;
  externalUserId: string;
  externalThreadKey: string;
}

export interface SlackAssistantContextUpsert extends SlackAssistantContextKey {
  userId: string;
  viewedChannelId?: string;
  viewedTeamId?: string;
  eventAtUs?: number;
  now: number;
}

export type SlackAssistantContextUpsertResult = 'stored' | 'stale' | 'closed';

export interface SlackAssistantContextStorage {
  upsert(input: SlackAssistantContextUpsert): Promise<SlackAssistantContextUpsertResult>;
  /** Seam for downstream thread-context hydration; returns null when absent or expired. */
  read(key: SlackAssistantContextKey, now?: number): Promise<SlackAssistantContextRecord | null>;
}

export function createSlackAssistantContextStorage(
  mongoose: typeof import('mongoose'),
): SlackAssistantContextStorage {
  const model = createSlackAssistantContextModel(mongoose);
  const ensureIndexes = createChannelIndexGate(() => [model]);

  return {
    async upsert(input) {
      assertChannelTenant(input.tenantId);
      await ensureIndexes();
      const owner = {
        userId: input.userId,
        tenantId: input.tenantId === '_' ? undefined : input.tenantId,
      };
      const isClosed = async () =>
        (
          await Promise.all([
            isChannelScopeClosed(mongoose, input.tenantId, input.channelId),
            isChannelOwnerClosed(mongoose, owner),
          ])
        ).some(Boolean);
      if (await isClosed()) return 'closed';
      const baseFilter = {
        tenantId: input.tenantId,
        channelId: input.channelId,
        teamId: input.teamId,
        externalUserId: input.externalUserId,
        externalThreadKey: input.externalThreadKey,
      };
      const orderedFilter =
        input.eventAtUs == null
          ? baseFilter
          : {
              ...baseFilter,
              $or: [{ eventAtUs: { $exists: false } }, { eventAtUs: { $lte: input.eventAtUs } }],
            };
      const set: Record<string, unknown> = {
        userId: input.userId,
        updatedAtMs: input.now,
        expiresAt: new Date(input.now + SLACK_ASSISTANT_CONTEXT_TTL_MS),
        ...(input.eventAtUs == null ? {} : { eventAtUs: input.eventAtUs }),
      };
      const unset: Record<string, 1> = {};
      if (input.viewedChannelId) set.viewedChannelId = input.viewedChannelId;
      else unset.viewedChannelId = 1;
      if (input.viewedTeamId) set.viewedTeamId = input.viewedTeamId;
      else unset.viewedTeamId = 1;
      const write = () =>
        model.updateOne(
          orderedFilter,
          {
            $set: set,
            ...(Object.keys(unset).length ? { $unset: unset } : {}),
          },
          { upsert: true },
        );
      for (let attempt = 0; ; attempt++) {
        try {
          await write();
          break;
        } catch (error) {
          if (!(error instanceof mongoose.mongo.MongoServerError) || error.code !== 11000)
            throw error;
          if (input.eventAtUs != null) {
            const existing = await model
              .findOne(baseFilter)
              .select({ eventAtUs: 1 })
              .read('primary')
              .lean();
            if (existing?.eventAtUs != null && existing.eventAtUs > input.eventAtUs) return 'stale';
          }
          if (attempt >= 2) throw error;
        }
      }
      if (await isClosed()) {
        await model.deleteOne(baseFilter);
        return 'closed';
      }
      return 'stored';
    },

    async read(key, now = Date.now()) {
      assertChannelTenant(key.tenantId);
      const record = await model
        .findOne({
          tenantId: key.tenantId,
          channelId: key.channelId,
          teamId: key.teamId,
          externalUserId: key.externalUserId,
          externalThreadKey: key.externalThreadKey,
        })
        .read('primary')
        .lean();
      if (!record || record.expiresAt.getTime() <= now) return null;
      return record;
    },
  };
}
