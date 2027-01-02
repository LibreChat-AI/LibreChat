import { channelStorageConfigSchema } from 'librechat-data-provider';
import type { ChannelStorageConfig } from 'librechat-data-provider';
import type { ResponseOwner } from '~/models/response';
import { createChannelRunModel, createChannelLaneModel } from '~/models/channelRun';
import { createSlackAssistantContextModel } from '~/models/slackAssistantContext';
import { createSlackUserPreferenceModel } from '~/models/slackUserPreference';
import { eraseChannelFeedbackForChannel } from './channelFeedbackErasure';
import { createChannelIdentityModel } from '~/models/channelIdentity';
import { createApplicationModel } from '~/models/discord/application';
import { createSlackInstallModel } from '~/models/slackWorkspace';
import { createSlackThreadRouteModel } from '~/models/slackRoute';
import { createDiscordInstallModel } from '~/models/discord/flow';
import { createDiscordProofModel } from '~/models/discord/proof';
import { createAgentApiKeyModel } from '~/models/agentApiKey';
import { createBindingModel } from '~/models/discord/binding';
import { createConsentModel } from '~/models/discord/consent';
import { eraseDiscordInboxPayloads } from './discord/removal';
import { finishDiscordTransfer } from './discord/application';
import { createAgentChannelModel } from '~/models/channel';
import { createGuildModel } from '~/models/discord/guild';
import { retireAgentChannel } from './channelScope';
import { eraseBotManagers } from './slackBotAccess';
import { createIndexGate } from '~/utils/gate';
import logger from '~/config/winston';

const channelIndexGates = new WeakMap<object, ReturnType<typeof createIndexGate>>();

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
  const { erasureBatchSize: size } = resolveChannelErasureConfig(options);
  const scope = { tenantId: owner.tenantId || { $in: [null, ''] } };
  const applications = createApplicationModel(mongoose);
  // A takeover still moving rows finishes first, so the sweeps below reach only rows still theirs.
  const moving = await applications
    .find({ ...scope, movedFrom: { $exists: true } })
    .read('primary')
    .lean();
  for (const row of moving) await finishDiscordTransfer(mongoose, row);
  const created = { ...scope, createdBy: owner.userId };
  const applicationIds = (await applications.find(created).select('_id').lean()).map(
    (row) => row._id,
  );
  // Queued prompts and prepared answers go first, so a retried erasure still finds their apps.
  await eraseDiscordInboxPayloads(mongoose, { ...scope, applicationIds });
  await applications.deleteMany(created);
  const consents = createConsentModel(mongoose);
  /** Deletes exact read snapshots per batch; a row whose revision moved is read again. */
  async function sweep<T>(
    read: () => Promise<T[]>,
    remove: (rows: T[]) => Promise<number>,
  ): Promise<void> {
    let stalled: string | undefined;
    for (;;) {
      const rows = await read();
      if (!rows.length) return;
      const seen = JSON.stringify(rows);
      if (seen === stalled) throw new Error('Discord erasure made no progress');
      stalled = (await remove(rows)) ? undefined : seen;
    }
  }
  function purgeConsent(
    filter:
      | { userId: string }
      | { installationId: { $in: string[] } }
      | { installationOwner: string }
      | { applicationOwner: string },
  ) {
    const key = { ...scope, ...filter };
    return sweep(
      () =>
        consents
          .find(key)
          .select('_id revision installationId')
          .sort({ _id: 1 })
          .limit(size)
          .read('primary')
          .lean(),
      async (rows) => {
        const result = await consents.deleteMany(
          {
            ...key,
            $or: rows.map(({ _id, revision, installationId }) => ({
              _id,
              revision,
              installationId,
            })),
          },
          { writeConcern: { w: 'majority', j: true } },
        );
        return result.deletedCount;
      },
    );
  }
  await purgeConsent({ userId: owner.userId });
  await purgeConsent({ applicationOwner: owner.userId });
  await purgeConsent({ installationOwner: owner.userId });
  const guilds = createGuildModel(mongoose);
  const tenant = owner.tenantId || { $in: [null, ''] };
  const owned = { $or: [{ createdBy: owner.userId }, { applicationOwner: owner.userId }] };
  await sweep(
    () =>
      guilds
        .find({ tenantId: tenant, ...owned })
        .select('_id generation revision')
        .sort({ _id: 1 })
        .limit(size)
        .read('primary')
        .lean(),
    async (rows) => {
      // Keep the grants as the resume cursor until their dependent consents have been removed.
      await purgeConsent({ installationId: { $in: rows.map((row) => row._id) } });
      const result = await guilds.deleteMany({
        tenantId: tenant,
        $and: [
          owned,
          {
            $or: rows.map(({ _id, generation, revision }) => ({ _id, generation, revision })),
          },
        ],
      });
      return result.deletedCount;
    },
  );
  await createDiscordInstallModel(mongoose).deleteMany({
    userId: owner.userId,
    tenantId: owner.tenantId || { $in: [null, ''] },
  });
  await createDiscordProofModel(mongoose).deleteMany({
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
  await createSlackAssistantContextModel(mongoose).deleteMany({
    tenantId,
    userId: owner.userId,
  });
  await createSlackUserPreferenceModel(mongoose).deleteMany({
    tenantId,
    userId: owner.userId,
  });
  await eraseBotManagers(mongoose, { tenantId: owner.tenantId, userIds: [owner.userId] });
  const channels = createAgentChannelModel(mongoose);
  const gateKey = mongoose.connection.db ?? channels;
  let ensureChannels = channelIndexGates.get(gateKey);
  if (!ensureChannels) {
    ensureChannels = createIndexGate(() => channels);
    channelIndexGates.set(gateKey, ensureChannels);
  }
  /** Erasure only reads and removes channels, so an index never holds back an account deletion. */
  await ensureChannels().catch((error: Error) => {
    logger.error(
      `[eraseChannelPersistenceForUser] Erasing without the channel indexes: ${error.message}`,
    );
  });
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
