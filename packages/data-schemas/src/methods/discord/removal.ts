import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { channelSnowflakeSchema, channelStorageConfigSchema } from 'librechat-data-provider';
import { createApplicationModel } from '~/models/discord/application';
import { createDiscordInstallModel } from '~/models/discord/flow';
import { createDiscordProofModel } from '~/models/discord/proof';
import { createDiscordInboxModel } from '~/models/discord/inbox';
import { createBindingModel } from '~/models/discord/binding';
import { createConsentModel } from '~/models/discord/consent';
import { createGuildModel } from '~/models/discord/guild';
import { discordInboxRelease } from './inbox';
import { tenant } from './authority';

const majority = { w: 'majority' as const, j: true };

/**
 * Queued prompts and prepared answers stop being readable. Unfinished rows also end, with their
 * leases, so a worker that already claimed one cannot write its answer back afterwards; their
 * reservations are recovered like those of any expired row.
 */
export function eraseDiscordInboxPayloads(
  db: typeof import('mongoose'),
  filter: {
    tenantId: string | null | { $in: Array<string | null> };
    applicationIds: string[];
    /** Leaves rows written after this time, which belong to a later registration of the id. */
    before?: Date;
  },
): Promise<unknown> {
  if (!filter.applicationIds.length) return Promise.resolve();
  const inbox = createDiscordInboxModel(db);
  const scope = {
    tenantId: filter.tenantId,
    applicationId: { $in: filter.applicationIds },
    ...(filter.before ? { createdAt: { $not: { $gt: filter.before } } } : {}),
  };
  const open = ['admitting', 'direct', 'queued', 'processing', 'reply'] as const;
  return inbox
    .updateMany(
      { ...scope, state: { $in: [...open] } },
      { $set: { state: 'expired' }, $unset: discordInboxRelease },
    )
    .then(() => inbox.updateMany(scope, { $unset: { encryptedPayload: '', encryptedReply: '' } }));
}

export type DiscordApplicationRemoval = (
  applicationId: string,
  revision: string,
  options?: { erasureBatchSize?: number },
) => Promise<{ ok: true } | { ok: false; code: 'application_changed' }>;

/**
 * Removes one published application at the revision the manager saw, with everything that only
 * it authorized: its servers with their channel bindings and member links, open connect attempts,
 * pending link proofs and queued payloads. It first moves the application to a fresh revision and
 * marks it as being removed, so no configure lands while the rest is deleted. The row goes last,
 * and an interrupted removal is finished by trying again at the revision it left. A removal that
 * resumes after another one finished, and the id was registered again, leaves the new
 * registration's rows.
 */
export function createDiscordApplicationRemoval(
  db: typeof import('mongoose'),
): DiscordApplicationRemoval {
  const applications = createApplicationModel(db);
  const guilds = createGuildModel(db);
  const consents = createConsentModel(db);
  const bindings = createBindingModel(db);
  return async (applicationId, revision, options = {}) => {
    const size = channelStorageConfigSchema.shape.erasureBatchSize.parse(options.erasureBatchSize);
    const tenantId = tenant() ?? null;
    const id = channelSnowflakeSchema.parse(applicationId);
    const current = {
      _id: id,
      tenantId,
      revision: z.uuid().parse(revision),
      pendingUntil: { $exists: false },
    };
    const started = new Date();
    const fence = { ...current, revision: randomUUID() };
    // Applications older than stored generations derive it from their revision; it is written
    // before the revision moves, so this removal and a retry both find their servers.
    const seen = await applications
      .findOne(current)
      .select('generation movedFrom')
      .read('primary')
      .lean();
    if (!seen) return { ok: false, code: 'application_changed' };
    const generation = seen.generation ?? current.revision;
    const app = await applications
      .findOneAndUpdate(
        current,
        { $set: { revision: fence.revision, removing: started, generation } },
        { projection: { _id: 1 }, writeConcern: majority, overwriteImmutable: true },
      )
      .lean();
    if (!app) return { ok: false, code: 'application_changed' };
    // A takeover still moving rows leaves servers on the generation it came from.
    const servers = {
      tenantId,
      applicationId: id,
      generation: seen.movedFrom ? { $in: [generation, seen.movedFrom] } : generation,
    };
    for (;;) {
      const rows = await guilds
        .find(servers)
        .select('_id')
        .sort({ _id: 1 })
        .limit(size)
        .read('primary')
        .lean();
      if (!rows.length) break;
      const installationId = { $in: rows.map((row) => row._id) };
      await consents.deleteMany({ tenantId, installationId }, { writeConcern: majority });
      await bindings.deleteMany({ tenantId, installationId });
      await guilds.deleteMany({ ...servers, _id: installationId });
    }
    // The id is unique, so a later registration's rows can only be written after this row is
    // gone. While it stands, every row so far is this registration's, including ones admitted
    // late; once another removal took it, only rows written before this one started are.
    const held = await applications.exists(fence).read('primary');
    const before = held ? new Date() : started;
    const owned = { tenantId, applicationId: id, createdAt: { $not: { $gt: before } } };
    await Promise.all([
      createDiscordInstallModel(db).deleteMany(owned),
      createDiscordProofModel(db).deleteMany(owned),
      eraseDiscordInboxPayloads(db, { tenantId, applicationIds: [id], before }),
    ]);
    const deleting = new Date();
    const removed = await applications.deleteOne(fence, { writeConcern: majority });
    if (removed.deletedCount !== 1) return { ok: false, code: 'application_changed' };
    // Ingress admitted before the removal may still have stored a prompt during the sweep. Rows
    // written before the row went are this registration's, and are erased now as well.
    await eraseDiscordInboxPayloads(db, { tenantId, applicationIds: [id], before: deleting });
    return { ok: true };
  };
}
