import type { ChannelIdentityRecord } from '~/models/channelIdentity';
import type { AgentChannelRecord } from '~/models/channel';
import { createChannelIdentityModel } from '~/models/channelIdentity';
import { createChannelRunModel } from '~/models/channelRun';
import { createAgentChannelModel } from '~/models/channel';
import { createChannelIndexGate } from './channelIndexes';
import { slackIdentityFilter } from './channelProvider';
import { assertChannelTenant } from './channelScope';

export interface SlackRecentThreadRecord {
  runId: string;
  channelId: string;
  agentId: string;
  externalChannelId: string;
  externalThreadKey: string;
  state: string;
  receivedAt: number;
  conversationId?: string;
  responseId?: string;
  protocol?: 'responses';
}

export interface SlackHomeStorage {
  listWorkspaceActiveChannels(
    tenantId: string,
    workspaceId: string,
    limit?: number,
  ): Promise<AgentChannelRecord[]>;
  listActorActiveIdentities(
    tenantId: string,
    teamId: string,
    externalUserId: string,
    now: number,
    limit?: number,
  ): Promise<ChannelIdentityRecord[]>;
  listRecentUserThreads(input: {
    tenantId: string;
    userId: string;
    workspaceId?: string;
    channelId?: string;
    limit?: number;
  }): Promise<SlackRecentThreadRecord[]>;
}

/** Matches Slack's Block Kit static_select 100-option ceiling. */
const MAX_HOME_CHANNELS = 100;
/** Internal App Home ceiling keeping view output well under Slack's 100-block limit. */
const MAX_RECENT_THREADS = 20;

export function createSlackHomeStorage(mongoose: typeof import('mongoose')): SlackHomeStorage {
  const channels = createAgentChannelModel(mongoose);
  const identities = createChannelIdentityModel(mongoose);
  const runs = createChannelRunModel(mongoose);
  const ensureIndexes = createChannelIndexGate(() => [channels, identities, runs]);

  return {
    async listWorkspaceActiveChannels(tenantId, workspaceId, limit = MAX_HOME_CHANNELS) {
      assertChannelTenant(tenantId);
      await ensureIndexes();
      const bounded = Math.min(Math.max(1, Math.trunc(limit)), MAX_HOME_CHANNELS);
      const partition = !tenantId || tenantId === '_' ? { $in: [null, ''] } : tenantId;
      return channels
        .find({
          tenantId: partition,
          workspaceId,
          type: 'slack',
          status: 'active',
          credentialMode: 'per_user',
        })
        .sort({ createdAt: 1, channelId: 1 })
        .limit(bounded)
        .select('-encryptedBotToken -encryptedSigningSecret')
        .read('primary')
        .lean();
    },

    async listActorActiveIdentities(
      tenantId,
      teamId,
      externalUserId,
      now,
      limit = MAX_HOME_CHANNELS,
    ) {
      assertChannelTenant(tenantId);
      await ensureIndexes();
      const bounded = Math.min(Math.max(1, Math.trunc(limit)), MAX_HOME_CHANNELS);
      return identities
        .find({
          tenantId: tenantId || '_',
          ...slackIdentityFilter,
          'identity.teamId': teamId,
          'identity.externalUserId': externalUserId,
          state: 'active',
          expiresAtMs: { $gt: now },
        })
        .limit(bounded)
        .read('primary')
        .lean();
    },

    async listRecentUserThreads(input) {
      assertChannelTenant(input.tenantId);
      await ensureIndexes();
      const limit = Math.min(Math.max(1, Math.trunc(input.limit ?? 5)), MAX_RECENT_THREADS);
      const match: Record<string, unknown> = {
        tenantId: input.tenantId || '_',
        'principal.userId': input.userId,
        'admission.externalThreadKey': { $exists: true, $ne: '' },
        'admission.externalChannelId': { $exists: true, $ne: '' },
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        ...(input.channelId ? { channelId: input.channelId } : {}),
      };
      const rows = await runs
        .aggregate<SlackRecentThreadRecord>([
          { $match: match },
          { $sort: { receivedAt: -1 } },
          {
            $project: {
              runId: 1,
              channelId: 1,
              agentId: 1,
              state: 1,
              receivedAt: 1,
              externalChannelId: '$admission.externalChannelId',
              externalThreadKey: '$admission.externalThreadKey',
              conversationId: '$execution.conversationId',
              responseId: '$execution.responseId',
              protocol: '$execution.protocol',
            },
          },
          {
            $group: {
              _id: '$externalThreadKey',
              runId: { $first: '$runId' },
              channelId: { $first: '$channelId' },
              agentId: { $first: '$agentId' },
              externalChannelId: { $first: '$externalChannelId' },
              externalThreadKey: { $first: '$externalThreadKey' },
              state: { $first: '$state' },
              receivedAt: { $first: '$receivedAt' },
              conversationId: { $first: '$conversationId' },
              responseId: { $first: '$responseId' },
              protocol: { $first: '$protocol' },
            },
          },
          { $sort: { receivedAt: -1 } },
          { $limit: limit },
        ])
        .read('primary');

      return rows.map((row) => ({
        runId: row.runId,
        channelId: row.channelId,
        agentId: row.agentId,
        externalChannelId: row.externalChannelId,
        externalThreadKey: row.externalThreadKey,
        state: row.state,
        receivedAt: row.receivedAt,
        ...(row.conversationId ? { conversationId: row.conversationId } : {}),
        ...(row.responseId ? { responseId: row.responseId } : {}),
        ...(row.protocol ? { protocol: row.protocol } : {}),
      }));
    },
  };
}
