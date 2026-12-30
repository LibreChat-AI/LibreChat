import { nanoid } from 'nanoid';
import { Types } from 'mongoose';
import { slackAppNameSchema } from 'librechat-data-provider';
import type { SlackWorkspace, SlackAppRegistration } from 'librechat-data-provider';
import type { SlackBotManager } from 'librechat-data-provider';
import type {
  SlackInstallRecord,
  SlackWorkspaceRecord,
  SlackClaimedInstall,
  SlackInstallGeneration,
  SlackHeldCheck,
} from '~/models/slackWorkspace';
import type { BotManagerWriteResult, BotSharingUpdate, SlackBotSharing } from './slackBotAccess';
import type { SlackConnection } from './slackLinks';
import {
  SLACK_APP_OWNER_PARTITION,
  createSlackSetupModel,
  createSlackInstallModel,
  createSlackWorkspaceModel,
  createSlackInstallGenerationModel,
} from '~/models/slackWorkspace';
import {
  createSlackBotAccess,
  settleBotManagers,
  listedManagers,
  eraseBotShares,
  shareId,
} from './slackBotAccess';
import { isChannelOwnerClosed, isChannelOwnerOpen, openChannelOwner } from './channelOwner';
import { getTenantId, runAsSystem, SYSTEM_TENANT_ID } from '~/config/tenantContext';
import { LEGACY_SLACK_ACTIVE_APP_INDEX } from '~/migrations/slackWorkspaceIndexes';
import { createSlackUserPreferenceModel } from '~/models/slackUserPreference';
import { createChannelIndexGate } from './channelIndexes';
import { duplicateKeyFields } from '~/utils/duplicateKey';
import { CONTENTION_ATTEMPTS } from '~/utils/contention';
import { createAclEntryModel } from '~/models/aclEntry';
import { endSlackLinks } from './slackLinks';
import logger from '~/config/winston';

export type SlackWorkspaceMetadata = SlackWorkspace;
export type SlackWorkspaceInstallResult =
  | { ok: true; workspace: SlackWorkspaceMetadata }
  | {
      ok: false;
      code: 'invalid_install' | 'stale_install' | 'workspace_in_use' | 'workspace_changed';
    };

/** Audits the installer's first manager grant around the attempted activation. */
export type SlackInstallerGrant = (
  resourceId: string,
  userId: string,
  save: () => Promise<SlackWorkspaceInstallResult | null>,
) => Promise<SlackWorkspaceInstallResult | null>;

export interface SlackWorkspaceStorage {
  /** Cross-tenant ownership check: another tenant cannot activate the same Slack app. */
  appInUse(appId: string, workspaceId?: string): Promise<boolean>;
  /** Credentials and the OAuth installation fence share the same organization/app revision. */
  app(appId: string): Promise<SlackInstallGeneration | null>;
  apps(cursor?: string, limit?: number): Promise<{ apps: SlackAppRegistration[]; next?: string }>;
  /**
   * The saved signing secrets of the current organization, newest saved first: all, one app's, or
   * those of the apps active in one team.
   */
  signingSecrets(
    appId?: string,
    teamId?: string,
  ): Promise<Array<{ appId: string; encryptedSigningSecret: string }>>;
  /** Records Slack's address check, unless the secret it was signed with has been replaced. */
  markEventsVerified(appId: string, encryptedSigningSecret: string, at: Date): Promise<boolean>;
  /** Notes that the current organization is creating a Slack app, for an hour from `at`. */
  openSetup(at: Date): Promise<void>;
  /** Keeps an address check while setup is open, only the newest few. False when it is not. */
  holdAddressCheck(check: SlackHeldCheck): Promise<boolean>;
  /** The kept checks that are less than an hour old at `at`, oldest first. */
  heldAddressChecks(at: Date): Promise<SlackHeldCheck[]>;
  /** Takes kept checks out of the setup. True for only one of the callers that want the same ones. */
  claimAddressChecks(signatures: string[]): Promise<boolean>;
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
    grantInstaller?: SlackInstallerGrant,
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
  setBotManagers(input: BotSharingUpdate): Promise<BotManagerWriteResult>;
  botSharing(workspaceId: string): Promise<SlackBotSharing | null>;
  unshareBot(workspaceId: string): Promise<void>;
  disconnect(workspaceId: string, expectedRevision?: string): Promise<boolean>;
  /** Hide a retired installation while retaining its callback and ownership fences. */
  remove(workspaceId: string, expectedRevision: string): Promise<boolean>;
  /** Trusted routing metadata, read only after authenticating the Slack request. */
  route(appId: string, teamId: string): Promise<SlackWorkspaceMetadata | null>;
  /** Records that an event from this active team arrived, unless one was recorded within `intervalMs`. */
  markEvent(workspaceId: string, at: Date, intervalMs: number): Promise<void>;
  /** Records that Slack accepted a whole answer, unless one was recorded within `intervalMs`. */
  markAnswer(workspaceId: string, at: Date, intervalMs: number): Promise<void>;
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

const OWNER_CLAIM_LEASE_MS = 30_000;
/** An unsigned-in request can ask for every secret to be tried, so the newest apps bound it. */
const SIGNER_APP_LIMIT = 100;
/** How long after its last opening a setup still answers, and how long a check stays usable. */
const SETUP_WINDOW_MS = 60 * 60 * 1000;
/** Anybody can send a check while a setup is open, so only the newest are kept. */
const HELD_CHECK_LIMIT = 8;

/** The clashing fields when another installation holds the app's place in this Slack team, or legacy `slack_active_app` has not been retired yet. */
function occupiedFields(error: unknown): readonly string[] | null {
  const fields = duplicateKeyFields(error, [
    { name: LEGACY_SLACK_ACTIVE_APP_INDEX, fields: ['appId'] },
  ]);
  return fields?.includes('appId') && fields.every((key) => key === 'appId' || key === 'teamId')
    ? fields
    : null;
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
  const setups = createSlackSetupModel(mongoose);
  const ensureIndexes = createChannelIndexGate(() => [
    workspaces,
    flows,
    generations,
    setups,
    createAclEntryModel(mongoose),
  ]);

  function tenant(): string | undefined {
    const id = getTenantId();
    if (id === SYSTEM_TENANT_ID) throw new Error('Workspace mutation requires a tenant scope');
    return id || undefined;
  }

  /* The change to the workspace stands either way; the next connection ends whatever is left. */
  const endLinks = (connection: Omit<SlackConnection, 'tenantId'>) =>
    endSlackLinks(mongoose, { ...connection, tenantId: tenant() }).catch((error) =>
      logger.warn('[slackWorkspace] Account links of an ended workspace connection not ended', {
        workspaceId: connection.workspaceId,
        error: error instanceof Error ? error.name : 'unknown',
      }),
    );

  /* Filed under the ended connection's id, which no later one takes, so what stays counts for nothing. */
  const endShares = (tenantId: string | undefined, workspaceIds: string[]) =>
    eraseBotShares(mongoose, { tenantId, workspaceIds }).catch((error) =>
      logger.warn('[slackWorkspace] Bot shares of an ended workspace connection not removed', {
        workspaceIds,
        error: error instanceof Error ? error.name : 'unknown',
      }),
    );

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

  const setupKey = () => ({ partition: tenant() || '_', tenantId: tenant() ?? null });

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
        ...(record.lastAnswerAt ? { lastAnswerAt: record.lastAnswerAt.toISOString() } : {}),
      };
    });
  }

  const ownerKey = (appId: string) => ({ partition: SLACK_APP_OWNER_PARTITION, appId });

  /** When Slack last reached the bot and accepted its answer. Reconnecting keeps both. */
  const activity = ({
    lastEventAt,
    lastAnswerAt,
  }: Pick<SlackWorkspaceRecord, 'lastEventAt' | 'lastAnswerAt'>) => ({
    ...(lastEventAt && { lastEventAt }),
    ...(lastAnswerAt && { lastAnswerAt }),
  });

  /** Writes a time on an active workspace, leaving one younger than `intervalMs` as it is. */
  async function stamp(
    field: 'lastEventAt' | 'lastAnswerAt',
    workspaceId: string,
    at: Date,
    intervalMs: number,
  ): Promise<void> {
    await workspaces.updateOne(
      {
        workspaceId,
        tenantId: tenant() ?? null,
        status: 'active',
        $or: [
          { [field]: { $exists: false } },
          { [field]: { $lt: new Date(at.getTime() - intervalMs) } },
        ],
      },
      { $set: { [field]: at } },
      { timestamps: false },
    );
  }

  const hasForeignActive = async (appId: string, tenantId?: string, workspaceId?: string) =>
    (await workspaces
      .exists({
        appId,
        status: 'active',
        tenantId: { $ne: tenantId ?? null },
        ...(workspaceId ? { workspaceId: { $ne: workspaceId } } : {}),
      })
      .read('primary')) != null;

  /**
   * Claims single-tenant active ownership of `appId` without MongoDB transactions.
   * Multiple workspaces under the same tenant share this owner fence; another tenant is blocked
   * until all active workspaces under the current owner disconnect or a crashed claim expires.
   */
  async function claimAppOwner(
    appId: string,
    tenantId: string | undefined,
    now: Date,
  ): Promise<{ kind: 'claimed'; revision: string } | { kind: 'occupied' } | { kind: 'retry' }> {
    const myTenant = tenantId || '_';
    if (await hasForeignActive(appId, tenantId)) return { kind: 'occupied' };
    const existing = await generations.findOne(ownerKey(appId)).read('primary').lean();
    const revision = nanoid();
    const claimExpiresAt = new Date(now.getTime() + OWNER_CLAIM_LEASE_MS);
    if (!existing) {
      try {
        await generations.create({
          partition: SLACK_APP_OWNER_PARTITION,
          appId,
          ownerTenant: myTenant,
          revision,
          writes: 1,
          unchecked: true,
          claimExpiresAt,
        });
        return { kind: 'claimed', revision };
      } catch (error) {
        if (error instanceof mongoose.mongo.MongoServerError && error.code === 11000)
          return { kind: 'retry' };
        throw error;
      }
    }
    if (existing.ownerTenant === myTenant) {
      const updated = await generations.updateOne(
        { ...ownerKey(appId), ownerTenant: myTenant, revision: existing.revision },
        { $set: { revision, unchecked: true, claimExpiresAt }, $inc: { writes: 1 } },
      );
      return updated.matchedCount ? { kind: 'claimed', revision } : { kind: 'retry' };
    }
    if (existing.unchecked && (!existing.claimExpiresAt || existing.claimExpiresAt > now))
      return { kind: 'occupied' };
    const ownerFilter = existing.ownerTenant === '_' ? null : existing.ownerTenant;
    if (
      (await workspaces
        .exists({ appId, status: 'active', tenantId: ownerFilter })
        .read('primary')) != null
    )
      return { kind: 'occupied' };
    const taken = await generations.updateOne(
      { ...ownerKey(appId), revision: existing.revision },
      {
        $set: { ownerTenant: myTenant, revision, unchecked: true, claimExpiresAt },
        $inc: { writes: 1 },
      },
    );
    return taken.matchedCount ? { kind: 'claimed', revision } : { kind: 'retry' };
  }

  async function releaseAppOwner(
    appId: string,
    myTenant: string,
    expectedRevision?: string,
  ): Promise<void> {
    const tenantFilter = myTenant === '_' ? null : myTenant;
    const filter = {
      ...ownerKey(appId),
      ownerTenant: myTenant,
      ...(expectedRevision ? { revision: expectedRevision } : {}),
    };
    if (
      (await workspaces
        .exists({ appId, status: 'active', tenantId: tenantFilter })
        .read('primary')) != null
    ) {
      if (expectedRevision)
        await generations.updateOne(filter, { $unset: { unchecked: 1, claimExpiresAt: 1 } });
      return;
    }
    await generations.deleteOne(filter);
  }

  async function confirmAppOwner(
    appId: string,
    myTenant: string,
    expectedRevision: string,
  ): Promise<void> {
    await generations.updateOne(
      { ...ownerKey(appId), ownerTenant: myTenant, revision: expectedRevision },
      { $unset: { unchecked: 1, claimExpiresAt: 1 } },
    );
  }

  const isForeignOwned = async (
    appId: string,
    tenantId: string | undefined,
    now: Date,
    workspaceId?: string,
  ): Promise<boolean> => {
    const myTenant = tenantId || '_';
    if (await hasForeignActive(appId, tenantId, workspaceId)) return true;
    const owner = await generations
      .findOne(ownerKey(appId))
      .select({ ownerTenant: 1, unchecked: 1, claimExpiresAt: 1 })
      .read('primary')
      .lean();
    return Boolean(
      owner &&
        owner.ownerTenant !== myTenant &&
        owner.unchecked &&
        (!owner.claimExpiresAt || owner.claimExpiresAt > now),
    );
  };

  return {
    async appInUse(appId, workspaceId) {
      const tenantId = tenant();
      const now = new Date();
      return runAsSystem(() => isForeignOwned(appId, tenantId, now, workspaceId));
    },
    botManagers: botAccess.read,
    searchBotManagers: botAccess.search,
    setBotManagers: botAccess.set,
    botSharing: botAccess.sharing,
    unshareBot: botAccess.unshare,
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
      const apps = records
        .slice(0, limit)
        .map(({ appId, clientId, revision, name, eventsVerifiedAt }) => ({
          appId,
          clientId: clientId!,
          revision,
          ...(name ? { name } : {}),
          ...(eventsVerifiedAt ? { eventsVerifiedAt: eventsVerifiedAt.toISOString() } : {}),
        }));
      return { apps, ...(records.length > limit ? { next: apps[apps.length - 1].appId } : {}) };
    },
    async signingSecrets(appId, teamId) {
      const installed = teamId
        ? await workspaces
            .find({ tenantId: tenant() ?? null, teamId, status: 'active' })
            .select('appId')
            .read('primary')
            .lean()
        : undefined;
      const records = await generations
        .find({
          partition: tenant() || '_',
          tenantId: tenant() ?? null,
          encryptedSigningSecret: { $exists: true },
          ...(installed ? { appId: { $in: installed.map((record) => record.appId) } } : {}),
          ...(appId ? { appId } : {}),
        })
        /* The row outlives its secrets, so its own age does not say which one Slack checks next. */
        .sort({ secretSavedAt: -1, _id: -1 })
        .limit(SIGNER_APP_LIMIT)
        .select('+encryptedSigningSecret')
        .read('primary')
        .lean();
      return records.map((record) => ({
        appId: record.appId,
        encryptedSigningSecret: record.encryptedSigningSecret!,
      }));
    },
    async markEventsVerified(appId, encryptedSigningSecret, at) {
      const { matchedCount } = await generations.updateOne(
        { ...appKey(appId), encryptedSigningSecret },
        /* A kept check is older than a request that arrived while it waited. */
        { $max: { eventsVerifiedAt: at } },
      );
      return matchedCount > 0;
    },
    async openSetup(at) {
      await ensureIndexes();
      const write = () =>
        setups.updateOne(
          setupKey(),
          {
            $set: { expiresAt: new Date(at.getTime() + SETUP_WINDOW_MS) },
            $pull: { checks: { at: { $lte: new Date(at.getTime() - SETUP_WINDOW_MS) } } },
            $setOnInsert: { tenantId: tenant() },
          },
          { upsert: true },
        );
      try {
        await write();
      } catch (error) {
        // Another admin has just opened it.
        if (!(error instanceof mongoose.mongo.MongoServerError && error.code === 11000))
          throw error;
        await write();
      }
    },
    async holdAddressCheck(check) {
      const { matchedCount } = await setups.updateOne(
        { ...setupKey(), expiresAt: { $gt: check.at } },
        { $push: { checks: { $each: [check], $slice: -HELD_CHECK_LIMIT } } },
      );
      return matchedCount > 0;
    },
    async heldAddressChecks(at) {
      const setup = await setups
        .findOne({ ...setupKey(), expiresAt: { $gt: at } })
        .read('primary')
        .lean();
      const since = at.getTime() - SETUP_WINDOW_MS;
      return (setup?.checks ?? []).filter((check) => check.at.getTime() > since);
    },
    async claimAddressChecks(signatures) {
      const { modifiedCount } = await setups.updateOne(setupKey(), {
        $pull: { checks: { signature: { $in: signatures } } },
      });
      return modifiedCount > 0;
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
      const unset = {
        ...(name === '' ? { name: 1 as const } : {}),
        ...(encryptedSigningSecret ? { eventsVerifiedAt: 1 as const } : {}),
      };
      const changed = await generations.updateOne(
        { ...appKey(appId), revision: current.revision },
        {
          $set: {
            appId,
            clientId,
            revision,
            ...(name ? { name } : {}),
            ...(encryptedClientSecret ? { encryptedClientSecret } : {}),
            ...(encryptedSigningSecret
              ? { encryptedSigningSecret, secretSavedAt: new Date() }
              : {}),
          },
          ...(Object.keys(unset).length ? { $unset: unset } : {}),
          $inc: { writes: 1 },
        },
      );
      if (!changed.matchedCount) return null;
      /* Messages and answers under the old secret say nothing about the new one. */
      if (encryptedSigningSecret && current.clientId)
        await workspaces.updateMany(
          { appId, tenantId: tenantId ?? null },
          { $unset: { lastEventAt: 1, lastAnswerAt: 1 } },
        );
      const savedName = name === undefined ? current.name : name;
      const verifiedAt = encryptedSigningSecret ? undefined : current.eventsVerifiedAt;
      return {
        appId,
        clientId,
        revision,
        ...(savedName ? { name: savedName } : {}),
        ...(verifiedAt ? { eventsVerifiedAt: verifiedAt.toISOString() } : {}),
      };
    },
    async removeApp(appId, expectedRevision) {
      await ensureIndexes();
      const app = appKey(appId);
      if (!(await generations.exists({ ...app, revision: expectedRevision }).read('primary')))
        return 'conflict';
      if (await isActive(appId)) return 'workspace_in_use';
      const endedAt = new Date();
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
      const disconnected = await workspaces.find(inactive).select('workspaceId').lean();
      // One that was checked before either misses its row now, or is active already.
      await workspaces.updateMany(inactive, { $set: renew() });
      await endShares(
        tenant(),
        disconnected.map((workspace) => workspace.workspaceId),
      );
      if (await isActive(appId)) return 'workspace_in_use';
      // An installation that started since the fence counts as a write, and keeps the app.
      const removed = await generations.updateOne(
        { ...app, revision: fence, writes: fenced.writes },
        {
          $set: { revision: nanoid() },
          $unset: {
            clientId: 1,
            name: 1,
            encryptedClientSecret: 1,
            encryptedSigningSecret: 1,
            eventsVerifiedAt: 1,
          },
        },
      );
      if (!removed.matchedCount) return 'conflict';
      const myTenant = tenant() || '_';
      await workspaces.updateMany(inactive, { $set: { ...renew(), removedAt: new Date() } });
      /* What a disconnect could not end, or an older server left, goes with the app. */
      const left = await workspaces
        .find(inactive)
        .select('appId teamId workspaceId')
        .read('primary')
        .lean();
      for (const { appId, teamId, workspaceId } of left)
        await endLinks({ appId, teamId, workspaceId, endedAt });
      await runAsSystem(() => releaseAppOwner(appId, myTenant));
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
    async completeInstall(stateHash, callbackId, input, now, grantInstaller) {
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
        const myTenant = tenantId || '_';
        let ownerRevision: string | undefined;
        /** Earlier connections of this organization, which the new one replaces. */
        const ended = new Set<string>();
        const fail = async (
          code: 'stale_install' | 'workspace_in_use' | 'workspace_changed',
        ): Promise<SlackWorkspaceInstallResult> => {
          if (ownerRevision) await releaseAppOwner(appId, myTenant, ownerRevision);
          return { ok: false, code };
        };
        for (let attempt = 0; attempt < CONTENTION_ATTEMPTS; attempt++) {
          if (!(await isCurrent())) {
            return fail(
              (await isForeignOwned(appId, tenantId, now)) ? 'workspace_in_use' : 'stale_install',
            );
          }
          const endedAt = new Date();
          const current = await workspaces.findOne({ appId, teamId }).read('primary').lean();
          if (flow.workspaceId) {
            const target =
              current?.workspaceId === flow.workspaceId
                ? current
                : await workspaces
                    .findOne({ workspaceId: flow.workspaceId })
                    .read('primary')
                    .lean();
            const isTargetOwn = target != null && (target.tenantId || undefined) === tenantId;
            if (
              !isTargetOwn ||
              target.appId !== appId ||
              target.teamId !== teamId ||
              target.revision !== flow.workspaceRevision
            )
              return fail('workspace_changed');
          }
          /* Nothing of an earlier connection may work again once this one turns active. */
          if (current && current.status !== 'active')
            await endSlackLinks(mongoose, {
              tenantId,
              appId,
              teamId,
              workspaceId: current.workspaceId,
              endedAt,
            });
          const ownership = await claimAppOwner(appId, tenantId, now);
          if (ownership.kind === 'retry') continue;
          if (ownership.kind === 'occupied') return fail('workspace_in_use');
          ownerRevision = ownership.revision;
          const isOwn = current != null && (current.tenantId || undefined) === tenantId;
          if (current?.status === 'active' && !isOwn) return fail('workspace_in_use');
          if (isOwn && current.installOrder >= installOrder) return fail('stale_install');
          const active = current?.status === 'active' && isOwn ? current : null;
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
              ...(active.createdBy && { createdBy: active.createdBy }),
              ...(active.revoking?.length && { revoking: active.revoking }),
              ...(active.unchecked && { unchecked: true }),
              ...activity(active),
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
            await confirmAppOwner(appId, myTenant, ownerRevision);
            return { ok: true, workspace: metadata(workspace) };
          }

          // The row comes first, without credentials, so that every disconnect and removal from
          // here on finds it and makes the last write miss.
          const { encryptedBotToken, ...details } = input;
          // Whoever sets a workspace up manages it. Connecting it again is not setting it up, so
          // someone an administrator took off the list stays off. A disconnected row lists nobody,
          // so a list here is that of an attempt which never got as far as connecting.
          const added =
            !current || !isOwn || current.removedAt != null || !!listedManagers(current)?.length;
          const createdBy = added ? flow.userId : current.createdBy;
          const installer = Types.ObjectId.isValid(flow.userId) ? [flow.userId] : [];
          if (current && isOwn) ended.add(current.workspaceId);
          const claimed: SlackWorkspaceRecord = {
            ...details,
            tenantId,
            workspaceId: nanoid(),
            revision,
            status: 'disconnected',
            installOrder,
            ...(createdBy && { createdBy }),
            managers: { revision, userIds: added ? installer : [] },
            unchecked: true,
            ...(current && isOwn && current.removedAt == null && activity(current)),
          };
          const owner = ownership.revision;
          const activate = async (): Promise<SlackWorkspaceInstallResult | null> => {
            const own = { appId, teamId, workspaceId: claimed.workspaceId, revision };
            if (current) {
              const replaced = await workspaces.replaceOne(
                { _id: current._id, revision: current.revision },
                claimed,
              );
              if (!replaced.matchedCount) return null;
            } else {
              try {
                await workspaces.create(claimed);
              } catch (error) {
                if (occupiedFields(error)) return null;
                throw error;
              }
            }
            const refuse = async (
              code: 'stale_install' | 'workspace_in_use',
            ): Promise<SlackWorkspaceInstallResult> => {
              if (current) await workspaces.replaceOne(own, current);
              else await workspaces.deleteOne(own);
              await releaseAppOwner(appId, myTenant, owner);
              return { ok: false, code };
            };
            if (!(await isCurrent())) {
              return refuse(
                (await isForeignOwned(appId, tenantId, now)) ? 'workspace_in_use' : 'stale_install',
              );
            }
            if (await hasForeignActive(appId, tenantId)) return refuse('workspace_in_use');
            try {
              const installed = await workspaces
                .findOneAndUpdate(
                  { ...own, status: 'disconnected' },
                  { $set: { status: 'active', encryptedBotToken } },
                  { returnDocument: 'after' },
                )
                .lean();
              if (!installed) return null;
              // Fence older-release writers from other tenants that passed their active-workspace
              // check before this activation: bump their app generations so their pre-activation
              // generation check fails, then rotate their disconnected claim revisions so any write
              // past that check retries and observes this active workspace.
              await generations.updateMany(
                { appId, partition: { $nin: [SLACK_APP_OWNER_PARTITION, myTenant] } },
                { $set: { revision: nanoid() } },
              );
              await workspaces.updateMany(
                { appId, tenantId: { $ne: tenantId ?? null }, status: 'disconnected' },
                { $set: { revision: nanoid() } },
              );
              // Roll back immediately if another tenant activated before our fence landed.
              const [foreignAfter, currentOwner] = await Promise.all([
                hasForeignActive(appId, tenantId),
                generations
                  .findOne(ownerKey(appId))
                  .select({ ownerTenant: 1 })
                  .read('primary')
                  .lean(),
              ]);
              if (foreignAfter || (currentOwner && currentOwner.ownerTenant !== myTenant))
                return refuse('workspace_in_use');
              if (!currentOwner) {
                try {
                  await generations.create({
                    partition: SLACK_APP_OWNER_PARTITION,
                    appId,
                    ownerTenant: myTenant,
                    revision: owner,
                    writes: 1,
                  });
                } catch (error) {
                  if (error instanceof mongoose.mongo.MongoServerError && error.code === 11000) {
                    const raced = await generations
                      .findOne(ownerKey(appId))
                      .select({ ownerTenant: 1 })
                      .read('primary')
                      .lean();
                    if (raced?.ownerTenant !== myTenant) return refuse('workspace_in_use');
                  } else throw error;
                }
              }
              await confirmAppOwner(appId, myTenant, owner);
              await settleBotManagers(mongoose, installed._id);
              await endShares(tenantId, [...ended]);
              return { ok: true, workspace: metadata(installed) };
            } catch (error) {
              const occupied = occupiedFields(error);
              if (occupied) {
                if (!occupied.includes('teamId')) {
                  logger.warn(
                    `[slackWorkspace] Legacy slack_active_app index rejected activation for ${appId}; stop every older server, then run \`npm run migrate:slack-workspaces -- --writers-upgraded\` (see UPGRADING.md)`,
                  );
                }
                return refuse('workspace_in_use');
              }
              throw error;
            }
          };
          let installed: SlackWorkspaceInstallResult | null;
          if (added && installer.length && grantInstaller) {
            try {
              installed = await grantInstaller(
                shareId(claimed.workspaceId).toString(),
                flow.userId,
                activate,
              );
            } catch (error) {
              await releaseAppOwner(appId, myTenant, owner);
              throw error;
            }
          } else {
            installed = await activate();
          }
          if (installed) return installed;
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
        const fenced = await touchApp(current.appId, {
          $set: { revision: nanoid() },
          $inc: { writes: 1 },
        });
        const revision = nanoid();
        const endedAt = new Date();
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
        await endLinks({ appId: current.appId, teamId: current.teamId, workspaceId, endedAt });
        await endShares(tenant(), [workspaceId]);
        await settleBotManagers(mongoose, current._id);
        await createSlackUserPreferenceModel(mongoose).deleteMany({
          tenantId: tenant() || '_',
          workspaceId,
        });
        if (!(await isActive(current.appId))) {
          const stillFenced = await generations
            .exists({
              ...appKey(current.appId),
              revision: fenced.revision,
              writes: fenced.writes,
            })
            .read('primary');
          if (stillFenced) {
            const myTenant = tenant() || '_';
            await runAsSystem(() => releaseAppOwner(current.appId, myTenant));
          }
        }
        return true;
      }
      throw new Error('Slack workspace is contended');
    },
    async remove(workspaceId, expectedRevision) {
      const revision = nanoid();
      const endedAt = new Date();
      const removed = await workspaces
        .findOneAndUpdate(
          {
            workspaceId,
            tenantId: tenant() ?? null,
            revision: expectedRevision,
            status: 'disconnected',
            removedAt: { $exists: false },
          },
          { $set: { removedAt: new Date(), revision, managers: { revision, userIds: [] } } },
        )
        .select('appId teamId')
        .lean();
      if (!removed) return false;
      await endLinks({ appId: removed.appId, teamId: removed.teamId, workspaceId, endedAt });
      await endShares(tenant(), [workspaceId]);
      await createSlackUserPreferenceModel(mongoose).deleteMany({
        tenantId: tenant() || '_',
        workspaceId,
      });
      return true;
    },
    async route(appId, teamId) {
      return runAsSystem(async () => {
        const record = await workspaces
          .findOne({ appId, teamId, status: 'active' })
          .read('primary')
          .lean();
        if (!record) return null;
        const { lastEventAt } = record;
        return {
          ...metadata(record),
          ...(lastEventAt ? { lastEventAt: lastEventAt.toISOString() } : {}),
        };
      });
    },
    async markEvent(workspaceId, at, intervalMs) {
      await stamp('lastEventAt', workspaceId, at, intervalMs);
    },
    async markAnswer(workspaceId, at, intervalMs) {
      await stamp('lastAnswerAt', workspaceId, at, intervalMs);
    },
  };
}
