import { channelSnowflakeSchema } from 'librechat-data-provider';
import type { ApplicationRecord } from '~/models/discord/application';
import { getTenantId, SYSTEM_TENANT_ID } from '~/config/tenantContext';
import { createApplicationModel } from '~/models/discord/application';
import { createChannelIndexGate } from '../channelIndexes';
import { isResponseScopeClosed } from '../responseScope';
import { createUserModel } from '~/models/user';

interface Credentials {
  botUserId: string;
  publicKey: string;
  encryptedBotToken: string;
  encryptedClientSecret: string;
  name?: string;
}

interface Application {
  applicationId: string;
  createdBy: string;
  revision: string;
  botUserId: string;
  publicKey: string;
  name?: string;
}

type Write =
  | { ok: true; application: Application }
  | { ok: false; code: 'changed' | 'owner_unavailable' | 'claim_pending' | 'claim_expired' };

function metadata(record: ApplicationRecord): Application {
  if (!record.botUserId || !record.publicKey || record.pendingUntil) {
    throw new Error('Discord application is unpublished');
  }
  return {
    applicationId: record._id,
    createdBy: record.createdBy,
    revision: record.revision,
    botUserId: record.botUserId,
    publicKey: record.publicKey,
    ...(record.name == null ? {} : { name: record.name }),
  };
}

/** The caller verifies Discord credentials and management permissions before configuration. */
export function createDiscordApplicationStorage(db: typeof import('mongoose')) {
  const applications = createApplicationModel(db);
  const ready = createChannelIndexGate(() => [applications]);
  function tenant() {
    const id = getTenantId();
    if (id === SYSTEM_TENANT_ID) throw new TypeError('Discord application requires tenant scope');
    return id || undefined;
  }
  async function active(userId: string, tenantId?: string) {
    if (!db.isValidObjectId(userId)) return false;
    const [user, closed] = await Promise.all([
      createUserModel(db)
        .exists({
          _id: userId,
          tenantId: tenantId ?? { $in: [null, ''] },
          agentTriggerDeletionStartedAt: { $exists: false },
        })
        .read('primary'),
      isResponseScopeClosed(db, { userId, tenantId }, ''),
    ]);
    return user != null && !closed;
  }
  return {
    async read(applicationId: string): Promise<Application | null> {
      channelSnowflakeSchema.parse(applicationId);
      const row = await applications
        .findOne({
          _id: applicationId,
          tenantId: tenant() ?? null,
          pendingUntil: { $exists: false },
        })
        .read('primary')
        .lean();
      return row && (await active(row.createdBy, row.tenantId)) ? metadata(row) : null;
    },
    async configure(input: {
      applicationId: string;
      actorId: string;
      expectedRevision?: string;
      credentials: Credentials;
      operationId: string;
      claimTtlMs: number;
    }): Promise<Write> {
      const { applicationId, actorId, expectedRevision, credentials, claimTtlMs } = input;
      channelSnowflakeSchema.parse(applicationId);
      channelSnowflakeSchema.parse(credentials.botUserId);
      if (
        !/^[a-f\d]{64}$/i.test(credentials.publicKey) ||
        !credentials.encryptedBotToken ||
        !credentials.encryptedClientSecret ||
        (credentials.name?.length ?? 0) > 100
      )
        throw new TypeError('Invalid Discord application credentials');
      if (!Number.isSafeInteger(claimTtlMs) || claimTtlMs < 1000 || claimTtlMs > 3_600_000)
        throw new TypeError('Invalid Discord claim lifetime');
      const tenantId = tenant();
      const partition = { _id: applicationId, tenantId: tenantId ?? null };
      const revision = input.operationId;
      if (
        !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(revision) ||
        revision === expectedRevision
      )
        throw new TypeError('Invalid Discord publication token');
      const fields = {
        botUserId: credentials.botUserId,
        publicKey: credentials.publicKey,
        encryptedBotToken: credentials.encryptedBotToken,
        encryptedClientSecret: credentials.encryptedClientSecret,
        ...(credentials.name == null ? {} : { name: credentials.name }),
      };
      await ready();
      if (!(await active(actorId, tenantId))) return { ok: false, code: 'owner_unavailable' };
      if (expectedRevision !== undefined) {
        const current = await applications
          .findOne({ ...partition, revision: expectedRevision, pendingUntil: { $exists: false } })
          .select('createdBy')
          .read('primary')
          .lean();
        if (!current) {
          const prior = await applications
            .findOne({ ...partition, revision, pendingUntil: { $exists: false } })
            .read('primary')
            .lean();
          return prior && (await active(prior.createdBy, tenantId))
            ? { ok: true, application: metadata(prior) }
            : { ok: false, code: 'changed' };
        }
        if (current.createdBy !== actorId && !(await active(current.createdBy, tenantId)))
          return { ok: false, code: 'owner_unavailable' };
        const updated = await applications
          .findOneAndUpdate(
            {
              ...partition,
              revision: expectedRevision,
              createdBy: current.createdBy,
              botUserId: credentials.botUserId,
              pendingUntil: { $exists: false },
            },
            { $set: { ...fields, revision } },
            { new: true },
          )
          .lean();
        const accepted =
          updated ??
          (await applications
            .findOne({
              ...partition,
              createdBy: current.createdBy,
              revision,
              pendingUntil: { $exists: false },
            })
            .read('primary')
            .lean());
        return accepted
          ? { ok: true, application: metadata(accepted) }
          : { ok: false, code: 'changed' };
      }
      // Reserve without credentials before rechecking owner admission. Erasure deletes this
      // same record, so a delayed publisher can never recreate a removed owner's secrets.
      try {
        await applications.create({
          _id: applicationId,
          tenantId,
          createdBy: actorId,
          revision,
          pendingUntil: new Date(Date.now() + claimTtlMs),
        });
      } catch (error) {
        if (!(error instanceof db.mongo.MongoServerError && error.code === 11000)) throw error;
        const prior = await applications
          .findOne({ ...partition, createdBy: actorId })
          .read('primary')
          .lean();
        if (!prior) return { ok: false, code: 'changed' };
        if (!prior.pendingUntil)
          return prior.revision === revision
            ? { ok: true, application: metadata(prior) }
            : { ok: false, code: 'changed' };
        if (prior.pendingUntil.getTime() <= Date.now()) {
          const acquired = await applications.updateOne(
            {
              ...partition,
              createdBy: actorId,
              revision: prior.revision,
              pendingUntil: prior.pendingUntil,
            },
            { $set: { revision, pendingUntil: new Date(Date.now() + claimTtlMs) } },
          );
          if (acquired.matchedCount !== 1) return { ok: false, code: 'claim_expired' };
        } else if (prior.revision !== revision) return { ok: false, code: 'claim_pending' };
      }
      if (!(await active(actorId, tenantId))) {
        await applications.deleteOne({
          ...partition,
          createdBy: actorId,
          revision,
          pendingUntil: { $exists: true },
        });
        return { ok: false, code: 'owner_unavailable' };
      }
      const published = await applications
        .findOneAndUpdate(
          { ...partition, createdBy: actorId, revision, pendingUntil: { $gt: new Date() } },
          { $set: fields, $unset: { pendingUntil: '' } },
          { new: true },
        )
        .lean();
      const current =
        published ??
        (await applications
          .findOne({ ...partition, revision, createdBy: actorId, pendingUntil: { $exists: false } })
          .read('primary')
          .lean());
      if (current) return { ok: true, application: metadata(current) };
      return {
        ok: false,
        code: (await active(actorId, tenantId)) ? 'claim_expired' : 'owner_unavailable',
      };
    },
  };
}
