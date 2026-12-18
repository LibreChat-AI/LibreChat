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

const MAX_HOME_CHANNELS = 100;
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
      const rows = await runs
        .find({
          tenantId: input.tenantId || '_',
          'principal.userId': input.userId,
          ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
          ...(input.channelId ? { channelId: input.channelId } : {}),
        })
        .sort({ receivedAt: -1 })
        .limit(limit * 6)
        .select({
          runId: 1,
          channelId: 1,
          agentId: 1,
          state: 1,
          receivedAt: 1,
          'admission.externalChannelId': 1,
          'admission.externalThreadKey': 1,
          'execution.protocol': 1,
          'execution.responseId': 1,
          'execution.conversationId': 1,
        })
        .read('primary')
        .lean();

      const seen = new Set<string>();
      const threads: SlackRecentThreadRecord[] = [];
      for (const row of rows) {
        const key = row.admission?.externalThreadKey;
        const externalChannelId = row.admission?.externalChannelId;
        if (!key || !externalChannelId || seen.has(key)) continue;
        seen.add(key);
        threads.push({
          runId: row.runId,
          channelId: row.channelId,
          agentId: row.agentId,
          externalChannelId,
          externalThreadKey: key,
          state: row.state,
          receivedAt: row.receivedAt,
          ...(row.execution?.conversationId
            ? { conversationId: row.execution.conversationId }
            : {}),
          ...(row.execution?.responseId ? { responseId: row.execution.responseId } : {}),
          ...(row.execution?.protocol ? { protocol: row.execution.protocol } : {}),
        });
        if (threads.length >= limit) break;
      }
      return threads;
    },
  };
}
