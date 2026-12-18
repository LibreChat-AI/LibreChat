import { nanoid } from 'nanoid';
import { slackAppNameSchema } from 'librechat-data-provider';
import type { SlackWorkspace, SlackAppRegistration } from 'librechat-data-provider';
import type { SlackBotManager } from 'librechat-data-provider';
import type {
  SlackInstallRecord,
  SlackWorkspaceRecord,
  SlackClaimedInstall,
  SlackInstallGeneration,
} from '~/models/slackWorkspace';
import type { BotManagerWriteResult, BotManagerUpdate } from './slackBotAccess';
import {
  createSlackInstallModel,
  createSlackWorkspaceModel,
  createSlackInstallGenerationModel,
} from '~/models/slackWorkspace';
import { isChannelOwnerClosed, isChannelOwnerOpen, openChannelOwner } from './channelOwner';
import { createSlackBotAccess, listedManagers, settleBotManagers } from './slackBotAccess';
import { getTenantId, runAsSystem, SYSTEM_TENANT_ID } from '~/config/tenantContext';
import { createChannelIndexGate } from './channelIndexes';
import { CONTENTION_ATTEMPTS } from '~/utils/contention';
import { createAclEntryModel } from '~/models/aclEntry';

export type SlackWorkspaceMetadata = SlackWorkspace;
export type SlackWorkspaceInstallResult =
  | { ok: true; workspace: SlackWorkspaceMetadata }
  | {
      ok: false;
      code: 'invalid_install' | 'stale_install' | 'workspace_in_use' | 'workspace_changed';
    };

export interface SlackWorkspaceStorage {
  /** Global ownership check: another tenant cannot install the same app elsewhere. */
  appInUse(appId: string, workspaceId?: string): Promise<boolean>;
  /** Credentials and the OAuth installation fence share the same organization/app revision. */
  app(appId: string): Promise<SlackInstallGeneration | null>;
  apps(cursor?: string, limit?: number): Promise<{ apps: SlackAppRegistration[]; next?: string }>;
  configureApp(
    input: Required<Pick<SlackInstallGeneration, 'appId' | 'clientId'>> &
      Pick<SlackInstallGeneration, 'name' | 'encryptedClientSecret' | 'encryptedSigningSecret'>,
    userId: string,
    expectedRevision?: string,
  ): Promise<SlackAppRegistration | null>;
  removeApp(
    appId: string,
    expectedRevision: string,
  ): Promise<'removed' | 'conflict' | 'workspace_in_use'>;
  startInstall(
    input: Omit<SlackInstallRecord, 'tenantId' | 'generation' | 'installOrder' | 'callbackId'>,
  ): Promise<SlackInstallRecord>;
  /** Internal callback lookup only; an opaque state alone does not authorize completion. */
  findInstall(stateHash: string): Promise<SlackInstallRecord | null>;
  claimInstall(stateHash: string, userId: string, now: Date): Promise<SlackClaimedInstall | null>;
  retireInstall(stateHash: string, callbackId: string): Promise<void>;
  cancelInstall(stateHash: string, userId: string): Promise<void>;
  completeInstall(
    stateHash: string,
    callbackId: string,
    input: Required<
      Pick<
        SlackWorkspaceRecord,
        'appId' | 'teamId' | 'teamName' | 'botUserId' | 'scopes' | 'encryptedBotToken'
      >
    >,
    now: Date,
  ): Promise<SlackWorkspaceInstallResult>;
  list(
    cursor?: string,
    limit?: number,
    userId?: string,
  ): Promise<{
    workspaces: SlackWorkspaceMetadata[];
    next?: string;
  }>;
  read(workspaceId: string): Promise<SlackWorkspaceRecord | null>;
  metadata(workspaceId: string, userId?: string): Promise<SlackWorkspaceMetadata | null>;
  botManagers(
    workspaceId: string,
  ): Promise<{ revision: string; managers: SlackBotManager[] } | null>;
  searchBotManagers(
    workspaceId: string,
    query: string,
    limit: number,
  ): Promise<SlackBotManager[] | null>;
  setBotManagers(input: BotManagerUpdate): Promise<BotManagerWriteResult>;
  disconnect(workspaceId: string, expectedRevision?: string): Promise<boolean>;
  /** Hide a retired installation while retaining its callback and ownership fences. */
  remove(workspaceId: string, expectedRevision: string): Promise<boolean>;
  /** Trusted routing metadata, read only after authenticating the Slack request. */
  route(appId: string, teamId: string): Promise<SlackWorkspaceMetadata | null>;
  /** Records that an event from this active team arrived, unless one was recorded within `intervalMs`. */
  markEvent(workspaceId: string, at: Date, intervalMs: number): Promise<void>;
}

function metadata(record: SlackWorkspaceRecord): SlackWorkspaceMetadata {
  return {
    tenantId: record.tenantId,
    workspaceId: record.workspaceId,
    appId: record.appId,
    teamId: record.teamId,
    teamName: record.teamName,
    botUserId: record.botUserId,
    status: record.status,
    revision: record.revision,
    scopes: record.scopes,
  };
}

/** Another installation holds the app, or the app's place in this Slack team. */
function isOccupied(mongoose: typeof import('mongoose'), error: unknown): boolean {
  return (
    error instanceof mongoose.mongo.MongoServerError &&
    error.code === 11000 &&
    error.keyPattern?.appId === 1 &&
    Object.keys(error.keyPattern).every((key) => key === 'appId' || key === 'teamId')
  );
}

/** Tenant-owned installations and one-use attempts share the app's generation, which a disconnect
 * renews before it changes the workspace. */
export function createSlackWorkspaceStorage(
  mongoose: typeof import('mongoose'),
): SlackWorkspaceStorage {
  const workspaces = createSlackWorkspaceModel(mongoose);
  const botAccess = createSlackBotAccess(mongoose);
  const flows = createSlackInstallModel(mongoose);
  const generations = createSlackInstallGenerationModel(mongoose);
  const ensureIndexes = createChannelIndexGate(() => [
    workspaces,
    flows,
    generations,
    createAclEntryModel(mongoose),
  ]);

  function tenant(): string | undefined {
    const id = getTenantId();
    if (id === SYSTEM_TENANT_ID) throw new Error('Workspace mutation requires a tenant scope');
    return id || undefined;
  }

  const appKey = (appId: string) => ({
    partition: tenant() || '_',
    appId,
    tenantId: tenant() ?? null,
  });

  /** Changes the app's record, which exists for an app without credentials too. */
  async function touchApp(
    appId: string,
    change: { $inc?: { writes: number }; $set?: { revision: string } },
  ): Promise<SlackInstallGeneration> {
    const write = () =>
      generations
        .findOneAndUpdate(
          appKey(appId),
          {
            ...change,
            $setOnInsert: {
              tenantId: tenant(),
              ...(!change.$set && { revision: nanoid() }),
              ...(!change.$inc && { writes: 0 }),
            },
          },
          { upsert: true, returnDocument: 'after' },
        )
        .lean();
    try {
      return await write();
    } catch (error) {
      // Another server has just created it.
      if (error instanceof mongoose.mongo.MongoServerError && error.code === 11000) return write();
      throw error;
    }
  }

  const isActive = async (appId: string) =>
    (await workspaces
      .exists({ appId, tenantId: tenant() ?? null, status: 'active' })
      .read('primary')) != null;

  async function browserMetadata(
    records: SlackWorkspaceRecord[],
  ): Promise<SlackWorkspaceMetadata[]> {
    if (records.length === 0) return [];
    const tenantId = tenant();
    const apps = await generations
      .find({
        partition: tenantId || '_',
        tenantId: tenantId ?? null,
        appId: { $in: [...new Set(records.map((record) => record.appId))] },
        name: { $exists: true },
      })
      .select({ appId: 1, name: 1, _id: 0 })
      .read('primary')
      .lean();
    const names = new Map(apps.map((app) => [app.appId, app.name]));
    return records.map((record) => {
      const appName = names.get(record.appId);
      return {
        ...metadata(record),
        ...(appName ? { appName } : {}),
        ...(record.lastEventAt ? { lastEventAt: record.lastEventAt.toISOString() } : {}),
      };
    });
  }

  return {
    async appInUse(appId, workspaceId) {
      return runAsSystem(async () =>
        Boolean(
          await workspaces
            .exists({
              appId,
              status: 'active',
              ...(workspaceId ? { workspaceId: { $ne: workspaceId } } : {}),
            })
            .read('primary'),
        ),
      );
    },
    botManagers: botAccess.read,
    searchBotManagers: botAccess.search,
    setBotManagers: botAccess.set,
    async app(appId) {
      return generations
        .findOne({
          appId,
          partition: tenant() || '_',
          tenantId: tenant() ?? null,
          encryptedClientSecret: { $exists: true },
        })
        .select('+encryptedClientSecret +encryptedSigningSecret')
        .read('primary')
        .lean();
    },
    async apps(cursor, limit = 100) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100)
        throw new TypeError('Invalid Slack app page');
      const records = await generations
        .find({
          partition: tenant() || '_',
          tenantId: tenant() ?? null,
          encryptedClientSecret: { $exists: true },
          ...(cursor ? { appId: { $gt: cursor } } : {}),
        })
        .sort({ appId: 1 })
        .limit(limit + 1)
        .read('primary')
        .lean();
      const apps = records.slice(0, limit).map(({ appId, clientId, revision, name }) => ({
        appId,
        clientId: clientId!,
        revision,
        ...(name ? { name } : {}),
      }));
      return { apps, ...(records.length > limit ? { next: apps[apps.length - 1].appId } : {}) };
    },
    async configureApp(input, userId, expectedRevision) {
      const parsedName = slackAppNameSchema.optional().safeParse(input.name);
      if (!parsedName.success) return null;
      const name = parsedName.data;
      if (
        (input.encryptedClientSecret !== undefined && !input.encryptedClientSecret) ||
        (input.encryptedSigningSecret !== undefined && !input.encryptedSigningSecret)
      )
        return null;
      const tenantId = tenant();
      await ensureIndexes();
      if (!(await openChannelOwner(mongoose, { userId, tenantId }))) return null;
      const current = await touchApp(input.appId, {});
      if (current.clientId ? current.revision !== expectedRevision : expectedRevision != null)
        return null;
      if (
        (!current.clientId && (!input.encryptedClientSecret || !input.encryptedSigningSecret)) ||
        (current.clientId && current.clientId !== input.clientId && !input.encryptedClientSecret)
      )
        return null;
      const { appId, clientId, encryptedClientSecret, encryptedSigningSecret } = input;
      const revision = nanoid();
      const changed = await generations.updateOne(
        { ...appKey(appId), revision: current.revision },
        {
          $set: {
            appId,
            clientId,
            revision,
            ...(name ? { name } : {}),
            ...(encryptedClientSecret ? { encryptedClientSecret } : {}),
            ...(encryptedSigningSecret ? { encryptedSigningSecret } : {}),
          },
          ...(name === '' ? { $unset: { name: 1 } } : {}),
          $inc: { writes: 1 },
        },
      );
      if (!changed.matchedCount) return null;
      const savedName = name === undefined ? current.name : name;
      return { appId, clientId, revision, ...(savedName ? { name: savedName } : {}) };
    },
    async removeApp(appId, expectedRevision) {
      await ensureIndexes();
      const app = appKey(appId);
      if (!(await generations.exists({ ...app, revision: expectedRevision }).read('primary')))
        return 'conflict';
      if (await isActive(appId)) return 'workspace_in_use';
      // No installation that starts or is checked from here on can complete.
      const fence = nanoid();
      const fenced = await generations
        .findOneAndUpdate(
          { ...app, revision: expectedRevision },
          { $set: { revision: fence }, $inc: { writes: 1 } },
          { returnDocument: 'after' },
        )
        .lean();
      if (!fenced) return 'conflict';
      const inactive = { appId, tenantId: tenant() ?? null, status: 'disconnected' as const };
      const renew = () => {
        const revision = nanoid();
        return { revision, managers: { revision, userIds: [] } };
      };
      // One that was checked before either misses its row now, or is active already.
      await workspaces.updateMany(inactive, { $set: renew() });
      if (await isActive(appId)) return 'workspace_in_use';
      // An installation that started since the fence counts as a write, and keeps the app.
      const removed = await generations.updateOne(
        { ...app, revision: fence, writes: fenced.writes },
        {
          $set: { revision: nanoid() },
          $unset: { clientId: 1, name: 1, encryptedClientSecret: 1, encryptedSigningSecret: 1 },
        },
      );
      if (!removed.matchedCount) return 'conflict';
      await workspaces.updateMany(inactive, { $set: { ...renew(), removedAt: new Date() } });
      return 'removed';
    },
    async startInstall(input) {
      await ensureIndexes();
      const tenantId = tenant();
      const installer = { userId: input.userId, tenantId };
      if (!(await openChannelOwner(mongoose, installer)))
        throw new Error('Slack installer is no longer active');
      const { revision, writes } = await touchApp(input.appId, { $inc: { writes: 1 } });
      const record = { ...input, tenantId, generation: revision, installOrder: writes };
      await flows.create(record);
      if (await isChannelOwnerClosed(mongoose, installer)) {
        await flows.deleteOne({ stateHash: input.stateHash, tenantId: tenantId ?? null });
        throw new Error('Slack installer is no longer active');
      }
      return record;
    },
    async findInstall(stateHash) {
      return runAsSystem(async () =>
        flows.findOne({ stateHash }).select('+stateHash').read('primary').lean(),
      );
    },
    async cancelInstall(stateHash, userId) {
      await flows.deleteOne({ stateHash, userId, tenantId: tenant() ?? null });
    },
    async claimInstall(stateHash, userId, now) {
      const callbackId = nanoid();
      const record = await flows
        .findOneAndUpdate(
          {
            stateHash,
            userId,
            tenantId: tenant() ?? null,
            expiresAt: { $gt: now },
            callbackId: { $exists: false },
          },
          { $set: { callbackId } },
          { returnDocument: 'after' },
        )
        .select('+stateHash')
        .lean();
      return record ? { ...record, callbackId } : null;
    },
    async retireInstall(stateHash, callbackId) {
      await flows.deleteOne({ stateHash, callbackId, tenantId: tenant() ?? null });
    },
    async completeInstall(stateHash, callbackId, input, now) {
      if (typeof callbackId !== 'string' || !callbackId)
        return { ok: false, code: 'invalid_install' };
      await ensureIndexes();
      const tenantId = tenant();
      const flow = await flows
        .findOneAndDelete({ stateHash, callbackId, tenantId: tenantId ?? null })
        .lean();
      if (!flow || flow.appId !== input.appId || flow.expiresAt <= now)
        return { ok: false, code: 'invalid_install' };
      if (!(await isChannelOwnerOpen(mongoose, { userId: flow.userId, tenantId })))
        return { ok: false, code: 'invalid_install' };
      // A disconnect ends the generation first and changes the workspace afterwards. Whoever finds
      // the generation current and then writes on the revision it has read was therefore in time.
      const started = { ...appKey(input.appId), revision: flow.generation };
      const isCurrent = async () => (await generations.exists(started).read('primary')) != null;
      const { appId, teamId } = input;
      const { installOrder } = flow;
      return runAsSystem(async () => {
        for (let attempt = 0; attempt < CONTENTION_ATTEMPTS; attempt++) {
          if (!(await isCurrent())) return { ok: false, code: 'stale_install' };
          const active = await workspaces
            .findOne({ appId, status: 'active' })
            .read('primary')
            .lean();
          if (active && (active.teamId !== teamId || (active.tenantId || undefined) !== tenantId))
            return {
              ok: false,
              code:
                flow.workspaceId === active.workspaceId && active.teamId !== teamId
                  ? 'workspace_changed'
                  : 'workspace_in_use',
            };
          const current =
            active ?? (await workspaces.findOne({ appId, teamId }).read('primary').lean());
          // Somebody activated it between the two reads, so it needs the checks above.
          if (!active && current?.status === 'active') continue;
          const isOwn = current != null && (current.tenantId || undefined) === tenantId;
          if (isOwn && current.installOrder >= installOrder)
            return { ok: false, code: 'stale_install' };
          if (
            flow.workspaceId &&
            (!isOwn ||
              current.workspaceId !== flow.workspaceId ||
              current.revision !== flow.workspaceRevision)
          )
            return { ok: false, code: 'workspace_changed' };
          const revision = nanoid();
          if (active) {
            const userIds = listedManagers(active);
            const workspace: SlackWorkspaceRecord = {
              ...input,
              tenantId,
              workspaceId: active.workspaceId,
              revision,
              status: 'active',
              installOrder,
              ...(userIds && { managers: { revision, userIds } }),
              ...(active.unchecked && { unchecked: true }),
            };
            // A disconnect that comes later finds the new revision and starts over.
            const replaced = await workspaces.replaceOne(
              {
                _id: active._id,
                revision: active.revision,
                // The deletion of an account takes it off this list without a new revision.
                ...(userIds && { 'managers.userIds': userIds }),
              },
              workspace,
            );
            if (!replaced.matchedCount) continue;
            return { ok: true, workspace: metadata(workspace) };
          }

          // The row comes first, without credentials, so that every disconnect and removal from
          // here on finds it and makes the last write miss.
          const { encryptedBotToken, ...details } = input;
          const claimed: SlackWorkspaceRecord = {
            ...details,
            tenantId,
            workspaceId: nanoid(),
            revision,
            status: 'disconnected',
            installOrder,
            managers: { revision, userIds: [] },
            unchecked: true,
          };
          const own = { appId, teamId, workspaceId: claimed.workspaceId, revision };
          if (current) {
            const replaced = await workspaces.replaceOne(
              { _id: current._id, revision: current.revision },
              claimed,
            );
            if (!replaced.matchedCount) continue;
          } else {
            try {
              await workspaces.create(claimed);
            } catch (error) {
              if (isOccupied(mongoose, error)) continue;
              throw error;
            }
          }
          const refuse = async (
            code: 'stale_install' | 'workspace_in_use',
          ): Promise<SlackWorkspaceInstallResult> => {
            if (current) await workspaces.replaceOne(own, current);
            else await workspaces.deleteOne(own);
            return { ok: false, code };
          };
          if (!(await isCurrent())) return refuse('stale_install');
          try {
            const installed = await workspaces
              .findOneAndUpdate(
                { ...own, status: 'disconnected' },
                { $set: { status: 'active', encryptedBotToken } },
                { returnDocument: 'after' },
              )
              .lean();
            if (!installed) continue;
            await settleBotManagers(mongoose, installed._id);
            return { ok: true, workspace: metadata(installed) };
          } catch (error) {
            if (isOccupied(mongoose, error)) return refuse('workspace_in_use');
            throw error;
          }
        }
        throw new Error('Slack workspace is contended');
      });
    },
    async list(cursor, limit = 50, userId) {
      const tenantId = tenant();
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
        throw new TypeError('Invalid Slack workspace page size');
      const allowed = userId ? await botAccess.allowedResources(userId) : undefined;
      const records = await workspaces
        .find({
          tenantId: tenantId ?? null,
          removedAt: { $exists: false },
          ...(allowed ? { _id: { $in: [...allowed] } } : {}),
          ...(cursor ? { workspaceId: { $gt: cursor } } : {}),
        })
        .sort({ workspaceId: 1 })
        .limit(limit + 1)
        .read('primary')
        .lean();
      const page = records.slice(0, limit);
      const views = await browserMetadata(page);
      return {
        workspaces: views.map((record) => ({
          ...record,
          ...(userId ? { canManageBot: true } : {}),
        })),
        ...(records.length > limit ? { next: page[page.length - 1].workspaceId } : {}),
      };
    },
    async metadata(workspaceId, userId) {
      const record = await workspaces
        .findOne({ workspaceId, tenantId: tenant() ?? null })
        .read('primary')
        .lean();
      if (!record) return null;
      const [views, canManageBot] = await Promise.all([
        browserMetadata([record]),
        userId ? botAccess.allows(record, userId) : undefined,
      ]);
      return { ...views[0], ...(userId ? { canManageBot } : {}) };
    },
    async read(workspaceId) {
      return workspaces
        .findOne({ workspaceId, tenantId: tenant() ?? null })
        .select('+encryptedBotToken')
        .read('primary')
        .lean();
    },
    async disconnect(workspaceId, expectedRevision) {
      await ensureIndexes();
      for (let attempt = 0; attempt < CONTENTION_ATTEMPTS; attempt++) {
        const current = await workspaces
          .findOne({
            workspaceId,
            tenantId: tenant() ?? null,
            ...(expectedRevision ? { revision: expectedRevision } : {}),
          })
          .read('primary')
          .lean();
        if (!current) return false;
        // All pending installs for this tenant/app must restart after a disconnect.
        await touchApp(current.appId, { $set: { revision: nanoid() }, $inc: { writes: 1 } });
        const revision = nanoid();
        const disconnected = await workspaces.updateOne(
          { _id: current._id, revision: current.revision },
          {
            $set: {
              status: 'disconnected',
              revision,
              managers: { revision, userIds: [] },
              unchecked: true,
            },
            $unset: { encryptedBotToken: 1 },
          },
        );
        if (!disconnected.matchedCount) continue;
        await settleBotManagers(mongoose, current._id);
        return true;
      }
      throw new Error('Slack workspace is contended');
    },
    async remove(workspaceId, expectedRevision) {
      const revision = nanoid();
      const removed = await workspaces.updateOne(
        {
          workspaceId,
          tenantId: tenant() ?? null,
          revision: expectedRevision,
          status: 'disconnected',
          removedAt: { $exists: false },
        },
        { $set: { removedAt: new Date(), revision, managers: { revision, userIds: [] } } },
      );
      return removed.matchedCount === 1;
    },
    async route(appId, teamId) {
      return runAsSystem(async () => {
        const record = await workspaces
          .findOne({ appId, teamId, status: 'active' })
          .read('primary')
          .lean();
        return record ? metadata(record) : null;
      });
    },
    async markEvent(workspaceId, at, intervalMs) {
      await workspaces.updateOne(
        {
          workspaceId,
          tenantId: tenant() ?? null,
          status: 'active',
          $or: [
            { lastEventAt: { $exists: false } },
            { lastEventAt: { $lt: new Date(at.getTime() - intervalMs) } },
          ],
        },
        { $set: { lastEventAt: at } },
        { timestamps: false },
      );
    },
  };
}
