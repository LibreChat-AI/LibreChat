import { channelStorageConfigSchema } from 'librechat-data-provider';
import type { ChannelStorageConfig } from 'librechat-data-provider';
import type { ResponseOwner } from '~/models/response';
import { createChannelRunModel, createChannelLaneModel } from '~/models/channelRun';
import { eraseChannelFeedbackForChannel } from './channelFeedbackErasure';
import { createChannelIdentityModel } from '~/models/channelIdentity';
import { createApplicationModel } from '~/models/discord/application';
import { createSlackInstallModel } from '~/models/slackWorkspace';
import { createSlackThreadRouteModel } from '~/models/slackRoute';
import { createDiscordInstallModel } from '~/models/discord/flow';
import { createAgentApiKeyModel } from '~/models/agentApiKey';
import { createBindingModel } from '~/models/discord/binding';
import { createConsentModel } from '~/models/discord/consent';
import { createAgentChannelModel } from '~/models/channel';
import { createGuildModel } from '~/models/discord/guild';
import { createIndexesWithRetry } from '~/utils/retry';
import { retireAgentChannel } from './channelScope';

/** Validate operation configuration before the caller closes irreversible admission fences. */
export function resolveChannelErasureConfig(
  options: Partial<ChannelStorageConfig> = {},
): ChannelStorageConfig {
  return channelStorageConfigSchema.parse(options);
}

/** The caller closes the response owner admission anchor before entering this cascade. */
export async function eraseChannelPersistenceForUser(
  mongoose: typeof import('mongoose'),
  owner: ResponseOwner,
  options: Pick<Partial<ChannelStorageConfig>, 'erasureBatchSize'> = {},
): Promise<void> {
  resolveChannelErasureConfig(options);
  await createApplicationModel(mongoose).deleteMany({
    createdBy: owner.userId,
    tenantId: owner.tenantId || { $in: [null, ''] },
  });
  const consents = createConsentModel(mongoose);
  const scope = { tenantId: owner.tenantId || { $in: [null, ''] } };
  async function purgeConsent(
    filter:
      | { userId: string }
      | { installationId: string }
      | { installationOwner: string }
      | { applicationOwner: string },
  ) {
    const key = { ...scope, ...filter };
    for (;;) {
      const row = await consents
        .findOne(key)
        .select('_id revision installationId')
        .read('primary')
        .lean();
      if (!row) return;
      await consents.deleteOne(
        { ...key, _id: row._id, revision: row.revision, installationId: row.installationId },
        { writeConcern: { w: 'majority', j: true } },
      );
    }
  }
  await purgeConsent({ userId: owner.userId });
  await purgeConsent({ applicationOwner: owner.userId });
  await purgeConsent({ installationOwner: owner.userId });
  const guilds = createGuildModel(mongoose);
  const guildOwner = {
    tenantId: owner.tenantId || { $in: [null, ''] },
    $or: [{ createdBy: owner.userId }, { applicationOwner: owner.userId }],
  };
  for (;;) {
    const row = await guilds
      .findOne(guildOwner)
      .select('_id generation revision')
      .read('primary')
      .lean();
    if (!row) break;
    // Keep the grant as the resume cursor until its dependent consents have been removed.
    await purgeConsent({ installationId: row._id });
    await guilds.deleteOne({
      ...guildOwner,
      _id: row._id,
      generation: row.generation,
      revision: row.revision,
    });
  }
  await createDiscordInstallModel(mongoose).deleteMany({
    userId: owner.userId,
    tenantId: owner.tenantId || { $in: [null, ''] },
  });
  const bindings = createBindingModel(mongoose);
  const partition = owner.tenantId || { $in: [null, ''] };
  await bindings.deleteMany({
    tenantId: partition,
    $or: [{ installationOwner: owner.userId }, { applicationOwner: owner.userId }],
  });
  // Cancel staged writes first: a publication that already won is then cleared by the
  // current-owner sweep. Keep its revision so an old first assignment cannot restore it.
  await bindings.updateMany(
    { tenantId: partition, 'pending.createdBy': owner.userId },
    { $unset: { pending: '' } },
  );
  await bindings.updateMany(
    { tenantId: partition, 'current.createdBy': owner.userId },
    { $unset: { current: '', pending: '' } },
  );
  const tenantId = owner.tenantId || '_';
  await createAgentApiKeyModel(mongoose).deleteMany({
    userId: owner.userId,
    tenantId: owner.tenantId || { $in: [null, ''] },
  });
  const runs = createChannelRunModel(mongoose);
  const lanes = createChannelLaneModel(mongoose);
  const filter = { tenantId, 'principal.userId': owner.userId };
  await lanes.deleteMany({ tenantId, userId: owner.userId });
  await runs.deleteMany(filter);
  await createChannelIdentityModel(mongoose).deleteMany({ tenantId, userId: owner.userId });
  await createSlackInstallModel(mongoose).deleteMany({
    tenantId: owner.tenantId || { $in: [null, ''] },
    userId: owner.userId,
  });
  await createSlackThreadRouteModel(mongoose).deleteMany({
    tenantId: owner.tenantId || { $in: [null, ''] },
    userId: owner.userId,
  });
  const channels = createAgentChannelModel(mongoose);
  await createIndexesWithRetry(channels);
  const connections = channels
    .find({ createdBy: owner.userId, tenantId: partition })
    .select('channelId tenantId')
    .lean()
    .cursor();
  try {
    for await (const connection of connections) {
      // Keep redacted deletion metadata while other principals' runs drain. The
      // deleted owner's credentials are erased immediately.
      await retireAgentChannel(mongoose, { ...connection, createdBy: owner.userId }, true);
      await eraseChannelFeedbackForChannel(mongoose, connection.tenantId, connection.channelId);
      if (
        !(await runs.exists({
          channelId: connection.channelId,
          tenantId,
          state: { $in: ['queued', 'executing', 'requires_action', 'delivering', 'blocked'] },
        }))
      )
        await channels.deleteOne({ _id: connection._id, status: 'deleting' });
    }
  } finally {
    await connections.close();
  }
}
