import type { SlackUserPreferenceRecord } from '~/models/slackUserPreference';
import { createSlackUserPreferenceModel } from '~/models/slackUserPreference';
import { assertChannelTenant, isChannelScopeClosed } from './channelScope';
import { isSlackWorkspaceActive } from './slackWorkspaceScope';
import { createChannelIndexGate } from './channelIndexes';
import { isChannelOwnerClosed } from './channelOwner';

export interface SlackUserPreferenceKey {
  tenantId: string;
  workspaceId: string;
  externalUserId: string;
}

export interface SlackUserPreferenceWrite extends SlackUserPreferenceKey {
  userId: string;
  channelId: string;
  now?: number;
}

export type SlackUserPreferenceWriteResult = 'stored' | 'closed';

export interface SlackUserPreferenceStorage {
  read(key: SlackUserPreferenceKey): Promise<SlackUserPreferenceRecord | null>;
  set(input: SlackUserPreferenceWrite): Promise<SlackUserPreferenceWriteResult>;
  clear(key: SlackUserPreferenceKey): Promise<boolean>;
}

export function createSlackUserPreferenceStorage(
  mongoose: typeof import('mongoose'),
): SlackUserPreferenceStorage {
  const model = createSlackUserPreferenceModel(mongoose);
  const ensureIndexes = createChannelIndexGate(() => [model]);

  return {
    async read(key) {
      assertChannelTenant(key.tenantId);
      return model
        .findOne({
          tenantId: key.tenantId,
          workspaceId: key.workspaceId,
          externalUserId: key.externalUserId,
        })
        .read('primary')
        .lean();
    },

    async set(input) {
      assertChannelTenant(input.tenantId);
      await ensureIndexes();
      const rawTenant = input.tenantId === '_' ? undefined : input.tenantId;
      const owner = { userId: input.userId, tenantId: rawTenant };
      const isClosed = async () => {
        const [channelClosed, ownerClosed, workspaceActive] = await Promise.all([
          isChannelScopeClosed(mongoose, input.tenantId, input.channelId),
          isChannelOwnerClosed(mongoose, owner),
          isSlackWorkspaceActive(mongoose, {
            workspaceId: input.workspaceId,
            tenantId: rawTenant,
          }),
        ]);
        return channelClosed || ownerClosed || !workspaceActive;
      };
      if (await isClosed()) return 'closed';
      const filter = {
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        externalUserId: input.externalUserId,
      };
      const now = input.now ?? Date.now();
      const write = () =>
        model.updateOne(
          filter,
          {
            $set: {
              userId: input.userId,
              channelId: input.channelId,
              updatedAtMs: now,
            },
          },
          { upsert: true },
        );
      try {
        await write();
      } catch (error) {
        if (!(error instanceof mongoose.mongo.MongoServerError) || error.code !== 11000)
          throw error;
        await write();
      }
      if (await isClosed()) {
        await model.deleteOne({ ...filter, channelId: input.channelId, updatedAtMs: now });
        return 'closed';
      }
      return 'stored';
    },

    async clear(key) {
      assertChannelTenant(key.tenantId);
      const deleted = await model.deleteOne({
        tenantId: key.tenantId,
        workspaceId: key.workspaceId,
        externalUserId: key.externalUserId,
      });
      return deleted.deletedCount > 0;
    },
  };
}
