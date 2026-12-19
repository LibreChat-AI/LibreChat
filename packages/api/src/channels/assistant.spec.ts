import express from 'express';
import request from 'supertest';
import { channelConfigSchema } from 'librechat-data-provider';
import type { AgentChannelRecord, SlackAssistantContextStorage } from '@librechat/data-schemas';
import type { ChannelRunPrincipal } from 'librechat-data-provider';
import { createSlackAssistantHandlers, formatSuggestedPrompts } from './assistant';

describe('Slack assistant thread lifecycle handler', () => {
  const channel: AgentChannelRecord = {
    tenantId: 'org-a',
    channelId: 'chan-1',
    agentId: 'agent-1',
    createdBy: 'owner-1',
    type: 'slack',
    status: 'active',
    revision: 'rev-1',
    credentialMode: 'per_user',
    slack: { teamId: 'T1', appId: 'A1', botUserId: 'B1' },
  };

  function setup(overrides?: {
    authorized?: boolean;
    upsertResult?: 'stored' | 'stale' | 'closed';
    starters?: string[];
  }) {
    const upsert = jest.fn(async () => overrides?.upsertResult ?? 'stored');
    const context: SlackAssistantContextStorage = {
      upsert,
      read: jest.fn(async () => null),
    };
    const resolvePrincipal = jest.fn(
      async (): Promise<ChannelRunPrincipal | null> =>
        overrides?.authorized === false
          ? null
          : {
              userId: 'user-1',
              channelRevision: 'rev-1',
            },
    );
    const getAgent = jest.fn(async () => ({
      id: 'agent-1',
      name: 'Support Bot',
      conversation_starters: overrides?.starters ?? [
        'Summarize recent incidents',
        'Draft a release note',
      ],
    }));
    const config = channelConfigSchema.parse({ enabled: true });
    const handlers = createSlackAssistantHandlers({
      guard: (handler) => (req, res, next) =>
        Promise.resolve(handler(req, res, channel, config)).catch(next),
      context,
      resolvePrincipal,
      getAgent,
      now: () => 1700000000000,
    });
    const app = express();
    app.use(express.json());
    app.post('/service/:channelId/assistant/thread', handlers.thread);
    return { app, upsert, resolvePrincipal, getAgent };
  }

  const basePayload = {
    kind: 'started' as const,
    actor: { teamId: 'T1', appId: 'A1', externalUserId: 'U1' },
    externalChannelId: 'D1',
    externalThreadKey: 'D1:1792999999.000100',
    eventAtUs: 1792999999000100,
    context: { channelId: 'C100', teamId: 'T1' },
  };

  it('sanitizes, bounds, and caps suggested prompts from agent conversation starters', () => {
    const longStarter = 'A'.repeat(2500);
    const prompts = formatSuggestedPrompts([
      '  ',
      'First\u0000\nstarter   here',
      longStarter,
      'Third starter',
      'Fourth starter',
      'Fifth starter should be dropped',
    ]);
    expect(prompts).toHaveLength(4);
    expect(prompts[0]).toEqual({ title: 'First starter here', message: 'First starter here' });
    expect([...prompts[1].title]).toHaveLength(50);
    expect(prompts[1].title.endsWith('…')).toBe(true);
    expect([...prompts[1].message]).toHaveLength(2000);
    expect(prompts[3]).toEqual({ title: 'Fourth starter', message: 'Fourth starter' });
  });

  it('enforces live ACLs before storing context or returning conversation starters', async () => {
    const { app, upsert, getAgent } = setup({ authorized: false });
    const res = await request(app)
      .post('/service/chan-1/assistant/thread')
      .send(basePayload)
      .expect(200);
    expect(res.body).toEqual({ authorized: false });
    expect(upsert).not.toHaveBeenCalled();
    expect(getAgent).not.toHaveBeenCalled();
  });

  it('rejects mismatched workspace actors and malformed thread keys', async () => {
    const { app } = setup();
    const mismatch = await request(app)
      .post('/service/chan-1/assistant/thread')
      .send({ ...basePayload, actor: { ...basePayload.actor, teamId: 'TOTHER' } })
      .expect(403);
    expect(mismatch.body).toEqual({ error: 'channel_actor_mismatch' });
    const badKey = await request(app)
      .post('/service/chan-1/assistant/thread')
      .send({ ...basePayload, externalThreadKey: 'D2:1792999999.000100' })
      .expect(400);
    expect(badKey.body).toEqual({ error: 'invalid_assistant_event' });
  });

  it('stores context and returns bounded starters on started, and skips agent lookup on context_changed', async () => {
    const { app, upsert, getAgent } = setup();
    const started = await request(app)
      .post('/service/chan-1/assistant/thread')
      .send(basePayload)
      .expect(200);
    expect(started.body).toEqual({
      authorized: true,
      agentName: 'Support Bot',
      suggestedPrompts: [
        { title: 'Summarize recent incidents', message: 'Summarize recent incidents' },
        { title: 'Draft a release note', message: 'Draft a release note' },
      ],
    });
    expect(upsert).toHaveBeenCalledWith({
      tenantId: 'org-a',
      channelId: 'chan-1',
      teamId: 'T1',
      externalUserId: 'U1',
      externalThreadKey: 'D1:1792999999.000100',
      userId: 'user-1',
      viewedChannelId: 'C100',
      viewedTeamId: 'T1',
      eventAtUs: 1792999999000100,
      now: 1700000000000,
    });

    getAgent.mockClear();
    const changed = await request(app)
      .post('/service/chan-1/assistant/thread')
      .send({ ...basePayload, kind: 'context_changed', context: { channelId: 'C200' } })
      .expect(200);
    expect(changed.body).toEqual({ authorized: true });
    expect(getAgent).not.toHaveBeenCalled();
  });

  it('withholds starters if the channel or user scope closed concurrently during upsert', async () => {
    const { app, getAgent } = setup({ upsertResult: 'closed' });
    const res = await request(app)
      .post('/service/chan-1/assistant/thread')
      .send(basePayload)
      .expect(200);
    expect(res.body).toEqual({ authorized: false });
    expect(getAgent).not.toHaveBeenCalled();
  });
});
