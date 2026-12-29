import express from 'express';
import request from 'supertest';
import {
  PermissionBits,
  PermissionTypes,
  Permissions,
  channelConfigSchema,
} from 'librechat-data-provider';
import type { AgentChannelRecord, SlackUserPreferenceRecord } from '@librechat/data-schemas';
import { createSlackWorkspaceHomeHandlers, createSlackChannelHomeHandlers } from './home';
import { createSlackDispatchHandlers } from './slackDispatch';
import { createChannelAuthority } from './authority';

jest.mock('~/crypto/credentials', () => ({
  decryptCredential: jest.fn(async (value: string) => value.replace(/^enc:/, '')),
}));

const SERVICE_TOKEN = 'test-service-token-32-characters-minimum';

function makeChannel(overrides: Partial<AgentChannelRecord> = {}): AgentChannelRecord {
  return {
    channelId: 'ch-1',
    tenantId: 'org-a',
    agentId: 'agent-1',
    createdBy: 'admin-1',
    type: 'slack',
    status: 'active',
    credentialMode: 'per_user',
    revision: 'rev-1',
    workspaceId: 'ws-1',
    slack: { teamId: 'T1', appId: 'A1', botUserId: 'UBOT', appIdVerified: true },
    ...overrides,
  };
}

describe('Slack App Home, resolveWorkspaceActor, and DM agent switching', () => {
  it('resolveWorkspaceActor fails closed when unlinked, ambiguous across users, or ineligible', async () => {
    const ch1 = makeChannel({ channelId: 'ch-1', agentId: 'agent-1', revision: 'rev-1' });
    const ch2 = makeChannel({ channelId: 'ch-2', agentId: 'agent-2', revision: 'rev-2' });
    let lookup:
      | { kind: 'none' }
      | { kind: 'conflict' }
      | {
          kind: 'workspace';
          record: {
            tenantId: string;
            linkId: string;
            revision: string;
            scope: 'workspace';
            userId: string;
            state: 'active';
            ticketHash: string;
            ticketExpiresAtMs: number;
            expiresAtMs: number;
            accountLabel?: string;
            identity: {
              tenantId: string;
              channelId: string;
              channelRevision: string;
              teamId: string;
              appId: string;
              externalUserId: string;
              agentId: string;
            };
          };
        } = { kind: 'none' };
    let principalActive = true;
    let workspaceAppId: string | null = 'A1';
    const readWorkspaceIdentity = jest.fn(async () => lookup);
    const touchChannelIdentityExpiry = jest.fn(async () => true);

    const authority = createChannelAuthority({
      channels: { getAgentChannelMetadata: jest.fn(async () => ch1) },
      getConfig: async () => ({ enabled: true }),
      identityStorage: {
        readSlackWorkspaceAppId: async () => workspaceAppId,
        readWorkspaceIdentity,
        touchChannelIdentityExpiry,
      } as never,
      homeStorage: {
        listWorkspaceActiveChannels: async () => [ch1, ch2],
      },
      findUser: async (id) =>
        ({ _id: id, role: 'USER', tenantId: 'org-a', name: 'Alice' }) as never,
      getRole: async () =>
        ({
          permissions: {
            [PermissionTypes.REMOTE_AGENTS]: { [Permissions.USE]: true },
            [PermissionTypes.AGENTS]: { [Permissions.USE]: true },
          },
        }) as never,
      isPrincipalActive: async () => principalActive,
      getAgentPermissions: async (agentId) => (agentId === 'agent-1' ? PermissionBits.VIEW : 0),
    });

    const query = {
      tenantId: 'org-a',
      workspaceId: 'ws-1',
      teamId: 'T1',
      externalUserId: 'U1',
      now: 1000,
    };

    // Unlinked -> null
    expect(await authority.resolveWorkspaceActor(query)).toBeNull();

    // Conflicting linked users across channels on the same workspace -> fail closed
    lookup = { kind: 'conflict' };
    expect(await authority.resolveWorkspaceActor(query)).toBeNull();

    // Single workspace-linked user -> resolves across all active workspace channels with live VIEW ACLs
    lookup = {
      kind: 'workspace',
      record: {
        tenantId: 'org-a',
        linkId: 'link-1',
        revision: 'lrev-1',
        scope: 'workspace',
        userId: 'user-a',
        state: 'active',
        ticketHash: 'hash',
        ticketExpiresAtMs: 5000,
        expiresAtMs: 5000,
        identity: {
          tenantId: 'org-a',
          channelId: 'workspace:A1:T1',
          channelRevision: 'rev-1',
          teamId: 'T1',
          appId: 'A1',
          externalUserId: 'U1',
          agentId: 'agent-1',
        },
      },
    };
    const resolved = await authority.resolveWorkspaceActor(query);
    expect(resolved?.userId).toBe('user-a');
    expect(readWorkspaceIdentity).toHaveBeenLastCalledWith('org-a', 'T1', 'A1', 'U1', 1000);
    expect(resolved?.linkedChannelIds.has('ch-1')).toBe(true);
    expect(resolved?.linkedChannelIds.has('ch-2')).toBe(true);
    expect(touchChannelIdentityExpiry).toHaveBeenCalled();
    expect(await authority.canViewAgent(resolved!, 'agent-1')).toBe(true);
    expect(await authority.canViewAgent(resolved!, 'agent-2')).toBe(false);

    // Missing or inactive Slack workspace appId fails closed
    workspaceAppId = null;
    expect(await authority.resolveWorkspaceActor(query)).toBeNull();
    workspaceAppId = 'A1';

    // Suspended user -> fail closed
    principalActive = false;
    expect(await authority.resolveWorkspaceActor(query)).toBeNull();
  });

  it('hides private agents and threads when unlinked, enforces VIEW ACLs, and switches/resets preferred agent', async () => {
    const ch1 = makeChannel({ channelId: 'ch-1', agentId: 'agent-1' });
    const ch2 = makeChannel({ channelId: 'ch-2', agentId: 'agent-2' });
    const chSecret = makeChannel({ channelId: 'ch-secret', agentId: 'agent-secret' });
    let pref: SlackUserPreferenceRecord | null = null;
    let linked = false;
    let linkedUser = 'user-1';
    let hasDefaultRoute = true;

    const getAgent = jest.fn(
      async (id: string) =>
        ({
          'agent-1': {
            id: 'agent-1',
            name: 'Research Assistant',
            description: 'Helps with research',
            conversation_starters: ['Summarize recent notes'],
          },
          'agent-2': {
            id: 'agent-2',
            name: 'Code Reviewer',
            conversation_starters: ['Review my PR'],
          },
          'agent-secret': { id: 'agent-secret', name: 'Private HR Agent' },
          'agent-revoked-historical': {
            id: 'agent-revoked-historical',
            name: 'Revoked Historical Agent',
          },
        })[id] ?? null,
    );
    let ownerPresent = true;
    let deleted: string | undefined;
    const handlers = createSlackWorkspaceHomeHandlers({
      hasAgent: async (id) => id !== deleted,
      owners: async (ids) => new Set(ownerPresent ? ids : []),
      readSettings: async () => ({
        channels: channelConfigSchema.parse({
          enabled: true,
          transport: 'webhook',
          nativeSessions: true,
          slackApp: { enabled: true },
        }),
        app: {
          appId: 'A1',
          clientId: '1.1',
          clientSecret: 'sec',
          signingSecret: 'sig',
          redirectUri: 'https://chat.example/cb',
          nativeSessions: true,
          flowLifetimeMs: 60_000,
          requestTimeoutMs: 5000,
          maxResponseBytes: 65536,
        },
      }),
      workspaces: {
        route: async () => ({
          tenantId: 'org-a',
          workspaceId: 'ws-1',
          appId: 'A1',
          teamId: 'T1',
          teamName: 'Acme',
          botUserId: 'UBOT',
          status: 'active',
          revision: 'r1',
          scopes: [],
        }),
        read: async () =>
          ({
            workspaceId: 'ws-1',
            status: 'active',
            encryptedBotToken: 'enc:xoxb-workspace-token',
          }) as never,
      } as never,
      routes: {
        read: async () =>
          hasDefaultRoute
            ? ({ channelId: 'ch-1', revision: 'rr1', workspaceId: 'ws-1' } as never)
            : null,
      } as never,
      preferences: {
        read: async () => pref,
        set: async (input) => {
          pref = {
            tenantId: input.tenantId,
            workspaceId: input.workspaceId,
            externalUserId: input.externalUserId,
            userId: input.userId,
            channelId: input.channelId,
            updatedAtMs: input.now ?? 1,
          };
          return 'stored';
        },
        clear: async () => {
          const had = pref != null;
          pref = null;
          return had;
        },
      },
      home: {
        listWorkspaceActiveChannels: async () => [ch1, ch2, chSecret],
        listActorActiveIdentities: async () => [],
        listRecentUserThreads: async () => [
          {
            runId: 'run-1',
            channelId: 'ch-1',
            agentId: 'agent-1',
            externalChannelId: 'D1',
            externalThreadKey: 'D1:1.001',
            state: 'delivered',
            receivedAt: 1700000000000,
            conversationId: 'conv-1',
            responseId: 'resp-1',
          },
          {
            runId: 'run-cancelled',
            channelId: 'ch-1',
            agentId: 'agent-1',
            externalChannelId: 'D1',
            externalThreadKey: 'D1:2.002',
            state: 'delivered',
            receivedAt: 1699999999000,
            conversationId: 'provisional',
          },
          {
            runId: 'run-secret',
            channelId: 'ch-secret',
            agentId: 'agent-secret',
            externalChannelId: 'D1',
            externalThreadKey: 'D1:999.001',
            state: 'delivered',
            receivedAt: 1700000005000,
            conversationId: 'conv-secret',
          },
          {
            runId: 'run-revoked',
            channelId: 'ch-old',
            agentId: 'agent-revoked-historical',
            externalChannelId: 'D1',
            externalThreadKey: 'D1:888.001',
            state: 'delivered',
            receivedAt: 1700000004000,
            conversationId: 'conv-revoked',
          },
        ],
      },
      resolveWorkspaceActor: async () =>
        linked
          ? {
              userId: linkedUser,
              role: 'USER',
              accountLabel: 'Alice',
              linkedChannelIds: new Set(['ch-1']),
              channels: [ch1, ch2, chSecret],
            }
          : null,
      canViewAgent: async (_actor, agentId) =>
        agentId !== deleted && agentId !== 'agent-secret' && agentId !== 'agent-revoked-historical',
      getAgent,
      serviceToken: () => SERVICE_TOKEN,
      publicBaseUrl: 'https://chat.example',
      logError: jest.fn(),
    });

    const app = express();
    app.use(express.json());
    app.post('/home', handlers.home);
    app.post('/agent', handlers.switchAgent);

    const base = { tenantId: 'org-a', appId: 'A1', teamId: 'T1', externalUserId: 'U1' };

    // Unlinked user sees zero agents or threads
    const unlinkedHome = await request(app)
      .post('/home')
      .set('Authorization', `Bearer ${SERVICE_TOKEN}`)
      .send(base);
    expect(unlinkedHome.status).toBe(200);
    expect(unlinkedHome.body).toEqual({
      linked: false,
      botToken: 'xoxb-workspace-token',
      nativeSessions: true,
      agents: [],
      recentThreads: [],
    });

    const unlinkedSwitch = await request(app)
      .post('/agent')
      .set('Authorization', `Bearer ${SERVICE_TOKEN}`)
      .send({ ...base, query: 'Code' });
    expect(unlinkedSwitch.body).toEqual({ ok: false, error: 'unlinked' });

    // Linked user sees only VIEW-authorized agents, never agent-secret
    linked = true;
    const homeRes = await request(app)
      .post('/home')
      .set('Authorization', `Bearer ${SERVICE_TOKEN}`)
      .send(base);
    expect(homeRes.status).toBe(200);
    expect(homeRes.body.linked).toBe(true);
    expect(homeRes.body.agents.map((a: { agentId: string }) => a.agentId)).toEqual([
      'agent-1',
      'agent-2',
    ]);
    expect(homeRes.body.activeChannelId).toBe('ch-1');
    expect(homeRes.body.suggestedPrompts).toEqual([
      { title: 'Summarize recent notes', message: 'Summarize recent notes' },
    ]);
    expect(homeRes.body.recentThreads).toHaveLength(2);
    expect(homeRes.body.recentThreads[1].url).toBeUndefined();
    expect(homeRes.body.recentThreads[0].url).toBe('https://chat.example/c/conv-1');
    expect(getAgent).not.toHaveBeenCalledWith('agent-secret');
    expect(getAgent).not.toHaveBeenCalledWith('agent-revoked-historical');

    // Attempt to switch to unauthorized channel is rejected
    const forbidden = await request(app)
      .post('/agent')
      .set('Authorization', `Bearer ${SERVICE_TOKEN}`)
      .send({ ...base, channelId: 'ch-secret' });
    expect(forbidden.body.ok).toBe(false);
    expect(forbidden.body.error).toBe('unauthorized');

    // Switch by query persists preference and changes active suggestedPrompts in App Home
    const switched = await request(app)
      .post('/agent')
      .set('Authorization', `Bearer ${SERVICE_TOKEN}`)
      .send({ ...base, query: 'code' });
    expect(switched.body.ok).toBe(true);
    expect(switched.body.selected.channelId).toBe('ch-2');

    const refreshedHome = await request(app)
      .post('/home')
      .set('Authorization', `Bearer ${SERVICE_TOKEN}`)
      .send(base);
    expect(refreshedHome.body.activeChannelId).toBe('ch-2');
    expect(refreshedHome.body.suggestedPrompts).toEqual([
      { title: 'Review my PR', message: 'Review my PR' },
    ]);

    linkedUser = 'user-2';
    const relinked = await request(app)
      .post('/home')
      .set('Authorization', `Bearer ${SERVICE_TOKEN}`)
      .send(base);
    expect(relinked.body.activeChannelId).toBe('ch-1');
    expect(relinked.body.suggestedPrompts).toEqual(homeRes.body.suggestedPrompts);
    linkedUser = 'user-1';

    deleted = 'agent-2';
    for (const path of ['/home', '/agent']) {
      const picker = await request(app)
        .post(path)
        .set('Authorization', `Bearer ${SERVICE_TOKEN}`)
        .send(base)
        .expect(200);
      expect(picker.body.activeChannelId).toBeUndefined();
      expect(picker.body.agents).toEqual([
        expect.objectContaining({ channelId: 'ch-1', selected: false, isDefault: true }),
      ]);
      if (path === '/agent') expect(picker.body.selected).toBeNull();
    }
    const restored = await request(app)
      .post('/agent')
      .set('Authorization', `Bearer ${SERVICE_TOKEN}`)
      .send({ ...base, channelId: 'ch-1' })
      .expect(200);
    expect(restored.body.selected.channelId).toBe('ch-1');
    deleted = undefined;

    // Reset restores workspace default
    const resetRes = await request(app)
      .post('/agent')
      .set('Authorization', `Bearer ${SERVICE_TOKEN}`)
      .send({ ...base, reset: true });
    expect(resetRes.body.ok).toBe(true);
    expect(resetRes.body.cleared).toBe(true);
    expect(resetRes.body.selected.channelId).toBe('ch-1');

    // Without a workspace default route, App Home and reset report no selected DM agent
    hasDefaultRoute = false;
    const noDefaultReset = await request(app)
      .post('/agent')
      .set('Authorization', `Bearer ${SERVICE_TOKEN}`)
      .send({ ...base, reset: true });
    expect(noDefaultReset.body.ok).toBe(true);
    expect(noDefaultReset.body.cleared).toBe(true);
    expect(noDefaultReset.body.selected).toBeNull();

    const noDefaultHome = await request(app)
      .post('/home')
      .set('Authorization', `Bearer ${SERVICE_TOKEN}`)
      .send(base);
    expect(noDefaultHome.body.activeChannelId).toBeUndefined();
    expect(noDefaultHome.body.agents.every((a: { selected: boolean }) => !a.selected)).toBe(true);
    expect(noDefaultHome.body.suggestedPrompts).toBeUndefined();

    ownerPresent = false;
    for (const path of ['/home', '/agent']) {
      const unavailable = await request(app)
        .post(path)
        .set('Authorization', `Bearer ${SERVICE_TOKEN}`)
        .send(base)
        .expect(200);
      expect(unavailable.body).toMatchObject({ agents: [], missingAgent: true });
    }
  });

  it('routes new DM threads via SlackUserPreference while keeping existing threads pinned and channels on SlackRoute', async () => {
    const ch1 = makeChannel({ channelId: 'ch-1', status: 'active' });
    const ch2 = makeChannel({ channelId: 'ch-2', status: 'active' });
    const channelsById: Record<string, AgentChannelRecord> = { 'ch-1': ch1, 'ch-2': ch2 };
    let existingThreadChannel: string | null = null;
    let prefChannel: string | null = 'ch-2';

    let canView = true;
    const handlers = createSlackDispatchHandlers({
      hasAgent: async () => true,
      owners: async (ids) => new Set(ids),
      authority: {
        resolveWorkspaceActor: async () => ({
          userId: 'user-1',
          role: 'USER',
          linkedChannelIds: new Set(['ch-1', 'ch-2']),
          channels: Object.values(channelsById),
        }),
        canViewAgent: async () => canView,
      },
      readSettings: async () => ({
        channels: channelConfigSchema.parse({
          enabled: true,
          transport: 'webhook',
          slackApp: { enabled: true },
        }),
        app: {
          appId: 'A1',
          clientId: '1.1',
          clientSecret: 'sec',
          signingSecret: 'sig',
          redirectUri: 'https://chat.example/cb',
          nativeSessions: true,
          flowLifetimeMs: 60_000,
          requestTimeoutMs: 5000,
          maxResponseBytes: 65536,
        },
      }),
      workspaces: {
        route: async () => ({
          tenantId: 'org-a',
          workspaceId: 'ws-1',
          appId: 'A1',
          teamId: 'T1',
          teamName: 'Acme',
          botUserId: 'UBOT',
          status: 'active',
          revision: 'r1',
          scopes: [],
        }),
        read: async () =>
          ({
            workspaceId: 'ws-1',
            status: 'active',
            encryptedBotToken: 'enc:xoxb-tok',
          }) as never,
      } as never,
      routes: {
        resolve: async () => ({ channelId: 'ch-1' }) as never,
      } as never,
      preferences: {
        read: async () =>
          prefChannel
            ? {
                tenantId: 'org-a',
                workspaceId: 'ws-1',
                externalUserId: 'U1',
                userId: 'user-1',
                channelId: prefChannel,
                updatedAtMs: 1000,
              }
            : null,
        set: async () => 'stored',
        clear: async () => true,
      },
      dispatch: {
        ready: async () => {},
        discover: async () => [],
        thread: async () => existingThreadChannel,
        run: async () => null,
        link: async () => null,
        message: async () => null,
      },
      channels: {
        getAgentChannelMetadata: async (id: string) => channelsById[id] ?? null,
      } as never,
      serviceToken: () => SERVICE_TOKEN,
      fetch: jest.fn(),
      logError: jest.fn(),
    });

    const app = express();
    app.use(express.json());
    app.post('/resolve', handlers.resolve);

    // New DM uses user preference (ch-2)
    const resolveDm = () =>
      request(app)
        .post('/resolve')
        .set('Authorization', `Bearer ${SERVICE_TOKEN}`)
        .send({
          tenantId: 'org-a',
          appId: 'A1',
          teamId: 'T1',
          target: {
            kind: 'thread',
            actorId: 'U1',
            externalChannelId: 'D123',
            externalThreadKey: 'D123:1.001',
          },
        });
    const newDm = await resolveDm();
    expect(newDm.body).toMatchObject({ kind: 'bound', channelId: 'ch-2' });

    canView = false;
    const revoked = await resolveDm();
    expect(revoked.body).toMatchObject({ kind: 'bound', channelId: 'ch-1' });
    canView = true;

    // Existing DM thread stays pinned to its original channel (ch-1)
    existingThreadChannel = 'ch-1';
    const existingDm = await request(app)
      .post('/resolve')
      .set('Authorization', `Bearer ${SERVICE_TOKEN}`)
      .send({
        tenantId: 'org-a',
        appId: 'A1',
        teamId: 'T1',
        target: {
          kind: 'thread',
          actorId: 'U1',
          externalChannelId: 'D123',
          externalThreadKey: 'D123:1.001',
        },
      });
    expect(existingDm.body).toMatchObject({ kind: 'bound', channelId: 'ch-1' });

    // Public channel mention ignores DM preference and uses SlackRoute (ch-1)
    existingThreadChannel = null;
    const channelMention = await request(app)
      .post('/resolve')
      .set('Authorization', `Bearer ${SERVICE_TOKEN}`)
      .send({
        tenantId: 'org-a',
        appId: 'A1',
        teamId: 'T1',
        target: {
          kind: 'thread',
          actorId: 'U1',
          externalChannelId: 'C123',
          externalThreadKey: 'C123:1.001',
        },
      });
    expect(channelMention.body).toMatchObject({ kind: 'bound', channelId: 'ch-1' });

    // Stale/disabled preference falls back cleanly to workspace default SlackRoute (ch-1)
    channelsById['ch-2'] = makeChannel({ channelId: 'ch-2', status: 'disabled' });
    const stalePref = await request(app)
      .post('/resolve')
      .set('Authorization', `Bearer ${SERVICE_TOKEN}`)
      .send({
        tenantId: 'org-a',
        appId: 'A1',
        teamId: 'T1',
        target: {
          kind: 'thread',
          actorId: 'U1',
          externalChannelId: 'D123',
          externalThreadKey: 'D123:2.001',
        },
      });
    expect(stalePref.body).toMatchObject({ kind: 'bound', channelId: 'ch-1' });
    prefChannel = null;
  });

  it('single-bot channelHome exposes agent and recent threads only when linked', async () => {
    const channel = makeChannel({ workspaceId: undefined });
    let linked = false;
    const { home } = createSlackChannelHomeHandlers({
      guard: (fn) => (req, res, next) =>
        void fn(req, res, channel, channelConfigSchema.parse({})).catch(next),
      home: {
        listRecentUserThreads: async () => [
          {
            runId: 'r1',
            channelId: 'ch-1',
            agentId: 'agent-1',
            externalChannelId: 'D1',
            externalThreadKey: 'D1:1.001',
            state: 'delivered',
            receivedAt: 1700000000000,
            conversationId: 'conv-single',
            responseId: 'resp-single',
          },
        ],
      },
      resolvePrincipal: async () =>
        linked
          ? { userId: 'u1', channelRevision: 'rev-1', linkId: 'l1', linkRevision: 'lr1' }
          : null,
      getAgent: async () => ({
        id: 'agent-1',
        name: 'Solo Bot',
        conversation_starters: ['Hello there'],
      }),
      getNativeSessions: async () => true,
      publicBaseUrl: 'https://chat.example',
    });

    const app = express();
    app.use(express.json());
    app.post('/home', home);

    const actor = { teamId: 'T1', appId: 'A1', externalUserId: 'U1' };
    const unlinked = await request(app).post('/home').send({ actor });
    expect(unlinked.body).toEqual({
      linked: false,
      nativeSessions: true,
      agents: [],
      recentThreads: [],
    });

    linked = true;
    const ok = await request(app).post('/home').send({ actor });
    expect(ok.body.linked).toBe(true);
    expect(ok.body.agents).toHaveLength(1);
    expect(ok.body.agents[0].name).toBe('Solo Bot');
    expect(ok.body.suggestedPrompts).toEqual([{ title: 'Hello there', message: 'Hello there' }]);
    expect(ok.body.recentThreads[0].url).toBe('https://chat.example/c/conv-single');
  });
});
