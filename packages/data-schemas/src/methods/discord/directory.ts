import { z } from 'zod';
import { channelSnowflakeSchema } from 'librechat-data-provider';
import type { DiscordApplicationSummary, DiscordGuildSummary } from 'librechat-data-provider';
import { createApplicationModel } from '~/models/discord/application';
import { createResponseScopeModel } from '~/models/responseScope';
import { createChannelIndexGate } from '../channelIndexes';
import { createGuildModel } from '~/models/discord/guild';
import { responseScopeKeys } from '../responseScope';
import { createUserModel } from '~/models/user';
import { tenant } from './authority';

interface Page<T> {
  items: T[];
  next?: string;
}
const pageSize = z.number().int().min(1).max(100);

export function createDiscordDirectoryStorage(db: typeof import('mongoose')) {
  const applications = createApplicationModel(db);
  const guilds = createGuildModel(db);
  const ready = createChannelIndexGate(() => [applications, guilds]);
  async function activeOwners(ids: string[], tenantId?: string): Promise<Set<string>> {
    const users = [...new Set(ids.filter((id) => db.isValidObjectId(id)))];
    if (!users.length) return new Set();
    const keys = new Map(
      users.map((userId) => [userId, responseScopeKeys({ userId, tenantId }, '')]),
    );
    const [active, closed] = await Promise.all([
      createUserModel(db)
        .find({
          _id: { $in: users },
          tenantId: tenantId ?? { $in: [null, ''] },
          agentTriggerDeletionStartedAt: { $exists: false },
        })
        .select('_id')
        .read('primary')
        .lean(),
      createResponseScopeModel(db)
        .find({
          _id: { $in: [...keys.values()].flat() },
          $or: [{ closed: true }, { expiredAt: { $lte: new Date() } }],
        })
        .select('_id')
        .read('primary')
        .lean(),
    ]);
    const denied = new Set(closed.map((row) => row._id));
    return new Set(
      active
        .map((row) => String(row._id))
        .filter((id) => !keys.get(id)?.some((key) => denied.has(key))),
    );
  }
  return {
    async applications(cursor?: string, limit = 50): Promise<Page<DiscordApplicationSummary>> {
      if (cursor !== undefined) channelSnowflakeSchema.parse(cursor);
      pageSize.parse(limit);
      await ready();
      const tenantId = tenant();
      const rows = await applications
        .find({
          tenantId: tenantId ?? null,
          pendingUntil: { $exists: false },
          ...(cursor ? { _id: { $gt: cursor } } : {}),
        })
        .sort({ _id: 1 })
        .limit(limit + 1)
        .read('primary')
        .lean();
      const page = rows.slice(0, limit);
      const owners = await activeOwners(
        page.map((row) => row.createdBy),
        tenantId,
      );
      return {
        items: page.flatMap((row) =>
          row.botUserId && row.publicKey && owners.has(row.createdBy)
            ? [
                {
                  applicationId: row._id,
                  revision: row.revision,
                  botUserId: row.botUserId,
                  publicKey: row.publicKey,
                  name: row.name,
                },
              ]
            : [],
        ),
        ...(rows.length > limit ? { next: page[page.length - 1]._id } : {}),
      };
    },
    async guilds(cursor?: string, limit = 50): Promise<Page<DiscordGuildSummary>> {
      if (cursor !== undefined) z.uuid().parse(cursor);
      pageSize.parse(limit);
      await ready();
      const tenantId = tenant();
      const rows = await guilds
        .find({
          tenantId: tenantId ?? null,
          state: { $in: ['active', 'disconnected'] },
          ...(cursor ? { _id: { $gt: cursor } } : {}),
        })
        .sort({ _id: 1 })
        .limit(limit + 1)
        .read('primary')
        .lean();
      const page = rows.slice(0, limit);
      const parents = await applications
        .find({
          tenantId: tenantId ?? null,
          _id: { $in: [...new Set(page.map((row) => row.applicationId))] },
          pendingUntil: { $exists: false },
        })
        .select('_id generation revision createdBy')
        .read('primary')
        .lean();
      const live = new Map(parents.map((parent) => [parent._id, parent]));
      const owners = await activeOwners(
        [...parents.map((parent) => parent.createdBy), ...page.map((row) => row.createdBy)],
        tenantId,
      );
      return {
        items: page.flatMap((row) => {
          const parent = live.get(row.applicationId);
          if (
            !parent ||
            (parent.generation ?? parent.revision) !== row.generation ||
            !owners.has(parent.createdBy) ||
            !owners.has(row.createdBy) ||
            row.state === 'pending' ||
            !row.name
          )
            return [];
          return [
            {
              installationId: row._id,
              applicationId: row.applicationId,
              guildId: row.guildId,
              revision: row.revision,
              state: row.state,
              name: row.name,
            },
          ];
        }),
        ...(rows.length > limit ? { next: page[page.length - 1]._id } : {}),
      };
    },
  };
}
