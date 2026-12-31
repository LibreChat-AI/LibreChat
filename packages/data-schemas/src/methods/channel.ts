import { channelStorageConfigSchema } from 'librechat-data-provider';
import type { ChannelRunAdmission, ChannelStorageConfig } from 'librechat-data-provider';
import type { SlackWorkspaceRecord } from '~/models/slackWorkspace';
import type { AgentChannelRecord } from '~/models/channel';
import {
  createSlackWorkspaceModel,
  createSlackInstallGenerationModel,
} from '~/models/slackWorkspace';
import { retireAgentChannel, initializeChannelScope, isChannelScopeClosed } from './channelScope';
import { eraseChannelFeedbackForChannel } from './channelFeedbackErasure';
import { isChannelOwnerClosed, openChannelOwner } from './channelOwner';
import { getTenantId, SYSTEM_TENANT_ID } from '~/config/tenantContext';
import { isSlackWorkspaceActive } from './slackWorkspaceScope';
import { createChannelRunModel } from '~/models/channelRun';
import { createChannelIndexGate } from './channelIndexes';
import { CONTENTION_ATTEMPTS } from '~/utils/contention';

export type { AgentChannelRecord } from '~/models/channel';
export type AgentChannelMetadata = Pick<
  AgentChannelRecord,
  | 'channelId'
  | 'tenantId'
  | 'agentId'
  | 'createdBy'
  | 'type'
  | 'status'
  | 'credentialMode'
  | 'threadContext'
  | 'revision'
  | 'workspaceId'
  | 'slack'
>;

export type AgentChannelDeletionResult =
  | { status: 'deleted' }
  | { status: 'pending_drain' }
  | { status: 'not_found' };

export interface AgentChannelMethods {
  /** The admission of the channel run bound to this response, or null if it is gone. */
  getChannelMessage(scope: {
    tenantId?: string;
    userId: string;
    agentId: string;
    channelId: string;
    runId: string;
    keyId: string;
  }): Promise<Pick<ChannelRunAdmission, 'eventId' | 'input'> | null>;
  createAgentChannel(input: AgentChannelRecord): Promise<AgentChannelRecord>;
  /** Lists an agent's connections, each with when its newest message arrived. */
  listAgentChannels(agentId: string): Promise<AgentChannelRecord[]>;
  /** One page of a shared Slack workspace's active agent connections, oldest first. */
  listWorkspaceAgentChannels(
    workspaceId: string,
    cursor: string | undefined,
    limit: number,
  ): Promise<{
    channels: Array<Pick<AgentChannelRecord, 'channelId' | 'agentId' | 'revision'>>;
    next?: string;
  }>;
  /**
   * Records that a gateway bound to this active connection finished starting. A shared-workspace
   * connection has no bound gateway and is left as it is. Returns whether the connection matched.
   */
  recordAgentChannelStart(channelId: string, at: number): Promise<boolean>;
  /**
   * Takes one active channel with its own bot token whose app Slack has not named yet, with that
   * token. Nobody else gets it before `retryAt`.
   */
  claimSlackAppCheck(now: number, retryAt: number): Promise<AgentChannelRecord | null>;
  /**
   * Stores Slack's answer for the claimed token, unless the channel changed since. The revision
   * stays: account links and runs are bound to it.
   */
  settleSlackAppCheck(channel: AgentChannelRecord, appIdVerified: boolean): Promise<boolean>;
  listAgentChannelTenants(
    cursor: string | undefined,
    limit: number,
  ): Promise<{ channels: Array<{ tenantId?: string }>; next?: string }>;
  getAgentChannel(channelId: string): Promise<AgentChannelRecord | null>;
  /** Resolve workspace credentials and current installation status for service execution. */
  getActiveAgentChannel(channelId: string): Promise<AgentChannelRecord | null>;
  getAgentChannelMetadata(channelId: string): Promise<AgentChannelMetadata | null>;
  listDeletingAgentChannels(
    cursor: string | undefined,
    limit: number,
  ): Promise<{
    channels: Array<{ tenantId?: string; channelId: string }>;
    next?: string;
  }>;
  updateAgentChannel(
    channelId: string,
    createdBy: string,
    update: Partial<Omit<AgentChannelRecord, 'channelId' | 'tenantId' | 'agentId' | 'createdBy'>>,
    expectedStatus?: AgentChannelRecord['status'],
    expectedRevision?: string,
  ): Promise<AgentChannelRecord | null>;
  /** Close admission and retire links before external credential cleanup. */
  beginAgentChannelDeletion(
    channelId: string,
    createdBy: string,
  ): Promise<AgentChannelRecord | null>;
  deleteAgentChannel(channelId: string, createdBy: string): Promise<AgentChannelDeletionResult>;
}

export function createAgentChannelMethods(
  mongoose: typeof import('mongoose'),
  getStorageConfig: () => Promise<Partial<ChannelStorageConfig>> = async () => ({}),
): AgentChannelMethods {
  const channel = () => mongoose.model<AgentChannelRecord>('AgentChannel');
  const ensureIndexes = createChannelIndexGate(() => [channel()]);
  const secrets = '+encryptedBotToken +encryptedSigningSecret';
  const uncheckedApp = {
    type: 'slack' as const,
    status: 'active' as const,
    workspaceId: { $exists: false },
    'slack.appId': { $exists: true },
    'slack.appIdVerified': { $exists: false },
  };

  function withInstallation(
    record: AgentChannelRecord,
    workspace?: SlackWorkspaceRecord | null,
  ): AgentChannelRecord {
    if (
      record.type !== 'slack' ||
      !workspace ||
      record.credentialMode !== 'per_user' ||
      (workspace.tenantId || undefined) !== (record.tenantId || undefined)
    )
      return { ...record, status: 'disabled' };
    return {
      ...record,
      slack: { teamId: workspace.teamId, appId: workspace.appId, botUserId: workspace.botUserId },
      ...(workspace.encryptedBotToken ? { encryptedBotToken: workspace.encryptedBotToken } : {}),
    };
  }

  async function installed(
    record: AgentChannelRecord | null,
    includeCredentials: boolean,
  ): Promise<AgentChannelRecord | null> {
    if (!record?.workspaceId || record.status !== 'active') return record;
    const query = createSlackWorkspaceModel(mongoose)
      .findOne({
        workspaceId: record.workspaceId,
        tenantId: record.tenantId ?? null,
        status: 'active',
      })
      .read('primary');
    const workspace = await (
      includeCredentials ? query.select('+encryptedBotToken') : query
    ).lean();
    const resolved = withInstallation(record, workspace);
    if (!includeCredentials || !workspace || resolved.status !== 'active') return resolved;
    const app = await createSlackInstallGenerationModel(mongoose)
      .findOne({
        partition: record.tenantId || '_',
        tenantId: record.tenantId ?? null,
        appId: workspace.appId,
        clientId: { $exists: true },
      })
      .select('+encryptedSigningSecret')
      .read('primary')
      .lean();
    return app?.encryptedSigningSecret
      ? { ...resolved, encryptedSigningSecret: app.encryptedSigningSecret }
      : { ...resolved, status: 'disabled' };
  }

  function validWorkspaceBinding(record: AgentChannelRecord): void {
    if (
      record.workspaceId &&
      (record.credentialMode !== 'per_user' ||
        record.encryptedBotToken ||
        record.encryptedSigningSecret)
    )
      throw new TypeError(
        'Workspace channels require personal identities and installation-owned credentials',
      );
  }

  /** A connection whose workspace is disconnected later stays active, without any authority. */
  async function isInstalled(record: AgentChannelRecord): Promise<boolean> {
    const { workspaceId, tenantId, status } = record;
    if (!workspaceId || status !== 'active') return true;
    return isSlackWorkspaceActive(mongoose, { workspaceId, tenantId });
  }

  async function validateMetadataPage(cursor: string | undefined, limit: number): Promise<void> {
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      (cursor !== undefined && (typeof cursor !== 'string' || !mongoose.isValidObjectId(cursor)))
    )
      throw new Error('Invalid channel metadata page');
    const limits = channelStorageConfigSchema.parse(await getStorageConfig());
    if (limit > limits.maxMetadataPageSize) throw new Error('Invalid channel metadata page');
  }

  async function beginDeletion(channelId: string, createdBy: string) {
    const parent = await channel().findOne({ channelId, createdBy }).select('tenantId').lean();
    if (!parent) return null;
    return retireAgentChannel(mongoose, { channelId, createdBy, tenantId: parent.tenantId });
  }

  return {
    async getChannelMessage({ tenantId, userId, agentId, channelId, runId, keyId }) {
      const run = await createChannelRunModel(mongoose)
        .findOne({
          tenantId: tenantId || '_',
          channelId,
          runId,
          agentId,
          'principal.userId': userId,
          'execution.apiKeyId': keyId,
          'execution.protocol': 'responses',
        })
        .select({ 'admission.input': 1, 'admission.eventId': 1 })
        .read('primary')
        .lean();
      return run?.admission ?? null;
    },
    async createAgentChannel(input: AgentChannelRecord): Promise<AgentChannelRecord> {
      const currentTenant = getTenantId();
      input = {
        ...input,
        tenantId:
          input.tenantId ?? (currentTenant === SYSTEM_TENANT_ID ? undefined : currentTenant),
      };
      validWorkspaceBinding(input);
      if (input.status === 'deleting') throw new TypeError('Channel deletion requires retirement');
      await ensureIndexes();
      const { tenantId, channelId } = input;
      const creator = { userId: input.createdBy, tenantId };
      if (!(await openChannelOwner(mongoose, creator)))
        throw new Error('Channel owner unavailable');
      await initializeChannelScope(mongoose, tenantId, channelId);
      if (await isChannelScopeClosed(mongoose, tenantId, channelId))
        throw new Error('Channel admission closed');
      if (!(await isInstalled(input))) throw new Error('Slack installation unavailable');
      const created = await channel().create({ ...input, unchecked: true });
      const { unchecked: _, ...record } = created.toObject();
      // Deletion closes its scope before it looks for rows: it found this one, or this finds it.
      const [abandoned, closed] = await Promise.all([
        isChannelOwnerClosed(mongoose, creator),
        isChannelScopeClosed(mongoose, tenantId, channelId),
      ]);
      if (abandoned || closed) {
        await channel().deleteOne({ _id: created._id });
        throw new Error(abandoned ? 'Channel owner unavailable' : 'Channel admission closed');
      }
      await channel().updateOne({ _id: created._id }, { $unset: { unchecked: 1 } });
      return record;
    },
    async listAgentChannels(agentId: string): Promise<AgentChannelRecord[]> {
      const records = await channel()
        .find({ agentId })
        .sort({ createdAt: 1 })
        .read('primary')
        .lean();
      const workspaceIds = [
        ...new Set(
          records
            .filter((record) => record.status === 'active')
            .flatMap((record) => (record.workspaceId ? [record.workspaceId] : [])),
        ),
      ];
      const runs = createChannelRunModel(mongoose);
      const [workspaces, latest] = await Promise.all([
        workspaceIds.length
          ? createSlackWorkspaceModel(mongoose)
              .find({ workspaceId: { $in: workspaceIds }, status: 'active' })
              .read('primary')
              .lean()
          : [],
        Promise.all(
          records.map((record) =>
            runs
              .findOne({ tenantId: record.tenantId || '_', channelId: record.channelId })
              .sort({ receivedAt: -1 })
              .select({ _id: 0, receivedAt: 1 })
              .read('primary')
              .lean(),
          ),
        ),
      ]);
      const byId = new Map(workspaces.map((workspace) => [workspace.workspaceId, workspace]));
      return records.map((stored, index) => {
        const receivedAt = latest[index]?.receivedAt;
        const record = receivedAt === undefined ? stored : { ...stored, lastMessageAt: receivedAt };
        return record.workspaceId && record.status === 'active'
          ? withInstallation(record, byId.get(record.workspaceId))
          : record;
      });
    },
    async listWorkspaceAgentChannels(workspaceId, cursor, limit) {
      await validateMetadataPage(cursor, limit);
      const records = await channel()
        .find({
          workspaceId,
          type: 'slack',
          status: 'active',
          credentialMode: 'per_user',
          ...(cursor ? { _id: { $gt: cursor } } : {}),
        })
        .select({ _id: 1, channelId: 1, agentId: 1, revision: 1 })
        .sort({ _id: 1 })
        .limit(limit + 1)
        .read('primary')
        .lean();
      const page = records.slice(0, limit);
      return {
        channels: page.map(({ channelId, agentId, revision }) => ({
          channelId,
          agentId,
          revision,
        })),
        ...(records.length > limit ? { next: String(page[page.length - 1]._id) } : {}),
      };
    },
    async recordAgentChannelStart(channelId: string, at: number): Promise<boolean> {
      const result = await channel().updateOne(
        { channelId, status: 'active', workspaceId: { $exists: false } },
        { $max: { gatewayStartedAt: at } },
        { timestamps: false },
      );
      return result.matchedCount > 0;
    },
    async claimSlackAppCheck(now, retryAt) {
      return channel()
        .findOneAndUpdate(
          {
            ...uncheckedApp,
            encryptedBotToken: { $exists: true },
            $or: [{ appCheckAt: { $exists: false } }, { appCheckAt: { $lte: now } }],
          },
          { $set: { appCheckAt: retryAt } },
          { returnDocument: 'after', timestamps: false },
        )
        .select('+encryptedBotToken')
        .lean();
    },
    async settleSlackAppCheck({ channelId, revision, encryptedBotToken }, appIdVerified) {
      const result = await channel().updateOne(
        { ...uncheckedApp, channelId, revision: revision ?? null, encryptedBotToken },
        { $set: { 'slack.appIdVerified': appIdVerified }, $unset: { appCheckAt: 1 } },
        { timestamps: false },
      );
      return result.modifiedCount > 0;
    },
    async listAgentChannelTenants(cursor, limit) {
      await validateMetadataPage(cursor, limit);
      const records = await channel()
        .find(cursor ? { _id: { $gt: cursor } } : {})
        .select({ _id: 1, tenantId: 1 })
        .sort({ _id: 1 })
        .limit(limit + 1)
        .lean();
      const page = records.slice(0, limit);
      return {
        channels: page.map(({ tenantId }) => ({ tenantId })),
        ...(records.length > limit ? { next: String(page[page.length - 1]._id) } : {}),
      };
    },
    async getAgentChannel(channelId: string): Promise<AgentChannelRecord | null> {
      return channel().findOne({ channelId }).select(secrets).lean();
    },
    async getActiveAgentChannel(channelId) {
      const record = await installed(
        await channel().findOne({ channelId }).select(secrets).read('primary').lean(),
        true,
      );
      return record?.status === 'active' ? record : null;
    },
    async getAgentChannelMetadata(channelId) {
      const record = await channel()
        .findOne({ channelId })
        .select({
          _id: 0,
          channelId: 1,
          tenantId: 1,
          agentId: 1,
          createdBy: 1,
          type: 1,
          status: 1,
          credentialMode: 1,
          threadContext: 1,
          revision: 1,
          workspaceId: 1,
          'slack.teamId': 1,
          'slack.appId': 1,
          'slack.botUserId': 1,
          'slack.appIdVerified': 1,
        })
        .read('primary')
        .lean();
      return installed(record, false);
    },
    async listDeletingAgentChannels(cursor, limit) {
      await validateMetadataPage(cursor, limit);
      await ensureIndexes();
      const records = await channel()
        .find({ status: 'deleting', ...(cursor ? { _id: { $gt: cursor } } : {}) })
        .select({ _id: 1, tenantId: 1, channelId: 1 })
        .sort({ _id: 1 })
        .limit(limit + 1)
        .lean();
      const page = records.slice(0, limit);
      return {
        channels: page.map(({ tenantId, channelId }) => ({ tenantId, channelId })),
        ...(records.length > limit ? { next: String(page[page.length - 1]._id) } : {}),
      };
    },
    async updateAgentChannel(
      channelId: string,
      createdBy: string,
      update: Partial<Omit<AgentChannelRecord, 'channelId' | 'tenantId' | 'agentId' | 'createdBy'>>,
      expectedStatus?: AgentChannelRecord['status'],
      expectedRevision?: string,
    ): Promise<AgentChannelRecord | null> {
      // Deleting is an irreversible lifecycle operation, never a generic metadata patch.
      if (expectedStatus === 'deleting' || update.status === 'deleting') return null;
      for (let attempt = 0; attempt < CONTENTION_ATTEMPTS; attempt++) {
        const current = await channel()
          .findOne({ channelId, createdBy })
          .select(secrets)
          .read('primary')
          .lean();
        if (!current || current.status === 'deleting') return null;
        if (expectedStatus && current.status !== expectedStatus) return null;
        if (expectedRevision !== undefined && current.revision !== expectedRevision) return null;
        const { tenantId } = current;
        if (!(await openChannelOwner(mongoose, { userId: createdBy, tenantId })))
          throw new Error('Channel owner unavailable');
        if (await isChannelScopeClosed(mongoose, tenantId, channelId)) return null;
        const next = { ...current, ...update };
        validWorkspaceBinding(next);
        if (!(await isInstalled(next))) return null;
        // The result was validated against exactly these values. Deletion changes the status.
        const updated = await channel()
          .findOneAndUpdate(
            {
              channelId,
              createdBy,
              status: current.status,
              revision: current.revision ?? null,
              workspaceId: current.workspaceId ?? null,
              credentialMode: current.credentialMode ?? null,
              encryptedBotToken: current.encryptedBotToken ?? null,
              encryptedSigningSecret: current.encryptedSigningSecret ?? null,
            },
            { $set: update },
            { returnDocument: 'after', runValidators: true },
          )
          .select(secrets)
          .lean();
        if (updated) return updated;
      }
      throw new Error('Channel is contended');
    },
    beginAgentChannelDeletion: beginDeletion,
    async deleteAgentChannel(
      channelId: string,
      createdBy: string,
    ): Promise<AgentChannelDeletionResult> {
      const deleting = await beginDeletion(channelId, createdBy);
      if (!deleting) return { status: 'not_found' };
      if (
        await mongoose.models.ChannelRun.exists({
          channelId,
          tenantId: deleting.tenantId || '_',
          state: { $in: ['queued', 'executing', 'requires_action', 'delivering', 'blocked'] },
        })
      )
        return { status: 'pending_drain' };
      // Keep the deleting parent available for a retry if dependent cleanup fails.
      await eraseChannelFeedbackForChannel(mongoose, deleting.tenantId, channelId);
      const result = await channel().deleteOne({
        channelId,
        createdBy,
        status: 'deleting',
      });
      return { status: result.deletedCount > 0 ? 'deleted' : 'not_found' };
    },
  };
}
