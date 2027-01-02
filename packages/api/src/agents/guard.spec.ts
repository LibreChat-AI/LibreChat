import express from 'express';
import request from 'supertest';
import type { AllMethods, IConversation } from '@librechat/data-schemas';
import {
  CHILD_THREAD_READ_ONLY_ERROR,
  createBackgroundChildAbortGuard,
  createSubagentThreadTurnGuard,
  isSubagentThreadWriteBlocked,
} from './guard';
import { createSubagentThreadId } from './subagentThreadIds';
import { SubagentThreadTaskStore } from './subagentThreads';
import { readChatTurnState } from '~/agents/chat/state';
import { readEventBinding } from '~/agents/chat/origin';
import { setTurn } from '~/agents/chat/turn.helper';

function childConversation(): IConversation {
  return {
    conversationId: 'child-conversation',
    endpoint: 'agents',
    title: 'Child',
    agent_id: 'child-agent',
    subagentThread: {
      rootConversationId: 'parent-conversation',
      parentConversationId: 'parent-conversation',
      parentMessageId: 'parent-message',
      parentToolCallId: 'parent-tool-call',
      parentAgentId: 'parent-agent',
      subagentType: 'child-agent',
      subagentKind: 'agent',
      depth: 1,
    },
  } as IConversation;
}

function makeStore(): SubagentThreadTaskStore {
  const unused = jest.fn();
  return new SubagentThreadTaskStore({
    acquireSubagentThreadLease: unused as AllMethods['acquireSubagentThreadLease'],
    claimSubagentTaskResult: unused as AllMethods['claimSubagentTaskResult'],
    countActiveSubagentThreadLeases: unused as AllMethods['countActiveSubagentThreadLeases'],
    deleteConvos: unused as AllMethods['deleteConvos'],
    deleteMessages: unused as AllMethods['deleteMessages'],
    getConvo: unused as AllMethods['getConvo'],
    getSubagentTaskControlReplay: unused as AllMethods['getSubagentTaskControlReplay'],
    getMessages: unused as AllMethods['getMessages'],
    listActiveSubagentThreadLeases: unused as AllMethods['listActiveSubagentThreadLeases'],
    recordSubagentTaskControlReceipt: unused as AllMethods['recordSubagentTaskControlReceipt'],
    releaseSubagentThreadLease: unused as AllMethods['releaseSubagentThreadLease'],
    reserveSubagentThread: unused as AllMethods['reserveSubagentThread'],
    renewSubagentThreadLease: unused as AllMethods['renewSubagentThreadLease'],
    saveConvo: unused as AllMethods['saveConvo'],
    saveMessage: unused as AllMethods['saveMessage'],
  });
}

function createApp(
  getConvo: AllMethods['getConvo'],
  store: SubagentThreadTaskStore,
  getEventBinding?: AllMethods['getAgentEventBinding'],
  isHumanResumeAllowed?: () => Promise<boolean>,
  preResolved?: { conversation: IConversation | null },
  getOwnedEventBinding?: AllMethods['getOwnedAgentEventBinding'],
) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: 'user-1', tenantId: 'tenant-1' };
    setTurn(req, { triggered: req.get('x-test-trigger') === '1' });
    if (preResolved) {
      (req as typeof req & { resolvedConversation?: IConversation | null }).resolvedConversation =
        preResolved.conversation;
    }
    next();
  });
  const guard = createSubagentThreadTurnGuard({
    getConvo,
    store,
    getEventBinding,
    getOwnedEventBinding,
    isHumanResumeAllowed,
  });
  const handler = (req: express.Request, res: express.Response) => {
    res.json({
      ok: true,
      resolvedConversationId: (req as typeof req & { resolvedConversation?: IConversation | null })
        .resolvedConversation?.conversationId,
      parentConversationId: readEventBinding(req)?.parentConversationId,
      bindingId: readEventBinding(req)?.bindingId,
      retention: readChatTurnState(req).retention,
    });
  };
  app.post('/chat', guard, handler);
  app.post('/resume', guard, handler);
  return app;
}

describe('subagent child-thread write policy', () => {
  it('allows an ordinary conversation and new-conversation requests', async () => {
    const getConvo = jest.fn().mockResolvedValue({
      conversationId: 'ordinary-conversation',
      endpoint: 'agents',
    });
    const store = makeStore();
    const app = createApp(getConvo, store);

    const ordinary = await request(app)
      .post('/chat')
      .send({ conversationId: 'ordinary-conversation' });
    const fresh = await request(app).post('/chat').send({ conversationId: 'new' });

    expect(ordinary.status).toBe(200);
    expect(ordinary.body).toEqual({
      ok: true,
      resolvedConversationId: 'ordinary-conversation',
    });
    expect(fresh.status).toBe(200);
    expect(getConvo).toHaveBeenCalledTimes(1);
  });

  it('reuses a conversation an earlier middleware already read instead of re-reading it', async () => {
    const getConvo = jest.fn();
    const store = makeStore();

    const ordinary = await request(
      createApp(getConvo, store, undefined, undefined, {
        conversation: {
          conversationId: 'ordinary-conversation',
          endpoint: 'agents',
        } as IConversation,
      }),
    )
      .post('/chat')
      .send({ conversationId: 'ordinary-conversation' });
    const child = await request(
      createApp(getConvo, store, undefined, undefined, { conversation: childConversation() }),
    )
      .post('/chat')
      .send({ conversationId: 'child-conversation', agent_id: 'child-agent' });
    const absent = await request(
      createApp(getConvo, store, undefined, undefined, { conversation: null }),
    )
      .post('/chat')
      .send({ conversationId: 'missing-conversation' });

    expect(ordinary.status).toBe(200);
    expect(ordinary.body).toEqual({ ok: true, resolvedConversationId: 'ordinary-conversation' });
    expect(child.status).toBe(409);
    expect(child.body).toEqual({ error: CHILD_THREAD_READ_ONLY_ERROR });
    expect(absent.status).toBe(200);
    expect(getConvo).not.toHaveBeenCalled();
  });

  it.each(['/chat', '/resume'])(
    'rejects a retired target on %s without another read',
    async (route) => {
      const getConvo = jest.fn();
      const app = createApp(getConvo, makeStore(), undefined, undefined, {
        conversation: { conversationId: 'retired', endpoint: 'azureAssistants' } as IConversation,
      });
      const response = await request(app)
        .post(route)
        .send({ conversationId: 'retired', endpoint: 'openAI' });
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('CONVERSATION_ENDPOINT_RETIRED');
      expect(getConvo).not.toHaveBeenCalled();
    },
  );

  it('checks an overridden destination before starting a new chat', async () => {
    const getConvo = jest
      .fn()
      .mockResolvedValue({ conversationId: 'retired', endpoint: 'assistants' });
    const response = await request(createApp(getConvo, makeStore()))
      .post('/chat')
      .send({ conversationId: 'new', endpoint: 'openAI', overrideConvoId: 'retired' });
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('CONVERSATION_ENDPOINT_RETIRED');
    expect(getConvo).toHaveBeenCalledTimes(1);
  });

  it('rejects every model-bound human turn against a durable child conversation', async () => {
    const store = makeStore();
    const response = await request(
      createApp(jest.fn().mockResolvedValue(childConversation()), store),
    )
      .post('/chat')
      .send({ conversationId: 'child-conversation', agent_id: 'child-agent' });

    expect(response.status).toBe(409);
    expect(response.body).toEqual({ error: CHILD_THREAD_READ_ONLY_ERROR });
  });

  it('allows only the authenticated trigger bound to this child conversation', async () => {
    const store = makeStore();
    const getEventBinding = jest.fn(async () => ({
      conversationId: 'child-conversation',
      agentId: 'child-agent',
      tenantId: 'tenant-1',
      isTemporary: true,
      expiredAt: new Date('2099-08-22T00:00:00.000Z'),
      binding: {
        bindingId: `evtbind_${'a'.repeat(48)}`,
        sourceKeyId: 'source-key',
        actorId: 'player',
      },
      lineage: childConversation().subagentThread!,
    }));
    const app = createApp(
      jest.fn(async (_user, conversationId) =>
        conversationId === 'parent-conversation'
          ? ({
              conversationId,
              agent_id: 'parent-agent',
              tenantId: 'tenant-1',
            } as IConversation)
          : childConversation(),
      ),
      store,
      getEventBinding as AllMethods['getAgentEventBinding'],
    );

    const response = await request(app)
      .post('/chat')
      .set('x-test-trigger', '1')
      .set('x-lc-agent-event-binding', `evtbind_${'a'.repeat(48)}`)
      .set('x-lc-agent-event-source-key', 'source-key')
      .send({ conversationId: 'child-conversation' });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      bindingId: `evtbind_${'a'.repeat(48)}`,
      parentConversationId: 'parent-conversation',
      retention: { isTemporary: true, expiredAt: '2099-08-22T00:00:00.000Z' },
    });
    expect(getEventBinding).toHaveBeenCalledWith({
      user: 'user-1',
      tenantId: 'tenant-1',
      bindingId: `evtbind_${'a'.repeat(48)}`,
      sourceKeyId: 'source-key',
    });
  });

  describe('when the owner decides on the paused run of a bound child', () => {
    const conversationId = createSubagentThreadId('scope', 'bound-child');
    const binding = {
      bindingId: `evtbind_${'b'.repeat(48)}`,
      sourceKeyId: 'source-key',
      actorId: 'player',
    };
    /** As `getConvo` returns it: without the binding. */
    const child = {
      ...childConversation(),
      conversationId,
      tenantId: 'tenant-1',
      isTemporary: true,
    };
    const parent = {
      conversationId: 'parent-conversation',
      agent_id: 'parent-agent',
      tenantId: 'tenant-1',
    };

    function decide({
      path = '/resume',
      owned = child as IConversation | null,
      bound = true,
      paused = true,
    } = {}) {
      const getConvo = jest.fn(async (_user, id) =>
        id === parent.conversationId ? (parent as IConversation) : owned && { ...owned },
      );
      const getOwnedEventBinding = jest.fn(async () =>
        bound
          ? { conversationId, agentId: 'child-agent', binding, lineage: child.subagentThread! }
          : null,
      );
      const isHumanResumeAllowed = jest.fn(async () => paused);
      const app = createApp(
        getConvo as AllMethods['getConvo'],
        makeStore(),
        undefined,
        isHumanResumeAllowed,
        undefined,
        getOwnedEventBinding as AllMethods['getOwnedAgentEventBinding'],
      );
      const response = request(app).post(path).send({ conversationId, actionId: 'action-1' });
      return { response, getOwnedEventBinding, isHumanResumeAllowed };
    }

    it('lets the decision through, with the binding it looked up', async () => {
      const { response, getOwnedEventBinding, isHumanResumeAllowed } = decide();
      const { status, body } = await response;

      expect(status).toBe(200);
      expect(body).toMatchObject({
        resolvedConversationId: conversationId,
        parentConversationId: 'parent-conversation',
        bindingId: binding.bindingId,
        retention: { isTemporary: true },
      });
      const target = { tenantId: 'tenant-1', conversationId };
      expect(isHumanResumeAllowed).toHaveBeenCalledWith({ ...target, userId: 'user-1' });
      expect(getOwnedEventBinding).toHaveBeenCalledWith({ ...target, user: 'user-1' });
    });

    it.each([
      ['a person who does not own the child', { owned: null }],
      ['a child of another tenant', { owned: { ...child, tenantId: 'tenant-2' } as IConversation }],
      ['a child that no event is bound to', { bound: false }],
      ['a run that does not wait for this person', { paused: false }],
      ['a new message instead of a decision', { path: '/chat' }],
    ])('refuses %s', async (_label, input) => {
      const { status, body } = await decide(input).response;
      expect(status).toBe(409);
      expect(body).toEqual({ error: CHILD_THREAD_READ_ONLY_ERROR });
    });
  });

  it('rejects trigger continuations and human resumes after binding retention expires', async () => {
    const store = makeStore();
    const expiredChild = {
      ...childConversation(),
      tenantId: 'tenant-1',
      expiredAt: new Date(0),
      agentEventBinding: {
        bindingId: `evtbind_${'c'.repeat(48)}`,
        sourceKeyId: 'source-key',
        actorId: 'player',
      },
    } as unknown as IConversation;
    const getEventBinding = jest.fn(async () => ({
      conversationId: expiredChild.conversationId,
      agentId: expiredChild.agent_id,
      tenantId: 'tenant-1',
      expiredAt: expiredChild.expiredAt,
      binding: expiredChild.agentEventBinding,
      lineage: expiredChild.subagentThread!,
    }));
    const getConvo = jest.fn(async (_user, conversationId) =>
      conversationId === 'parent-conversation'
        ? ({ conversationId, agent_id: 'parent-agent', tenantId: 'tenant-1' } as IConversation)
        : expiredChild,
    );
    const isHumanResumeAllowed = jest.fn(async () => true);
    const testApp = createApp(
      getConvo,
      store,
      getEventBinding as AllMethods['getAgentEventBinding'],
      isHumanResumeAllowed,
      undefined,
      getEventBinding as AllMethods['getOwnedAgentEventBinding'],
    );

    const trigger = await request(testApp)
      .post('/chat')
      .set('x-test-trigger', '1')
      .set('x-lc-agent-event-binding', `evtbind_${'c'.repeat(48)}`)
      .set('x-lc-agent-event-source-key', 'source-key')
      .send({ conversationId: 'child-conversation' });
    const human = await request(testApp)
      .post('/resume')
      .send({ conversationId: 'child-conversation', actionId: 'action-1' });

    expect(trigger.status).toBe(409);
    expect(human.status).toBe(409);
  });

  it.each([
    ['is of another tenant', 'tenant-2'],
    ['has no tenant', undefined],
  ])('rejects a binding that %s while the signed-in user has one', async (_label, tenantId) => {
    const bindingId = `evtbind_${'d'.repeat(48)}`;
    const child = {
      ...childConversation(),
      ...(tenantId && { tenantId }),
      agentEventBinding: { bindingId, sourceKeyId: 'source-key', actorId: 'player' },
    } as unknown as IConversation;
    const getEventBinding = jest.fn(async () => ({
      conversationId: child.conversationId,
      agentId: child.agent_id,
      ...(tenantId && { tenantId }),
      binding: child.agentEventBinding,
      lineage: child.subagentThread!,
    }));
    /** The parent is the user's own, so only the binding's tenant can refuse the turn. */
    const getConvo = jest.fn(async (_user, conversationId) =>
      conversationId === 'parent-conversation'
        ? ({ conversationId, agent_id: 'parent-agent', tenantId: 'tenant-1' } as IConversation)
        : child,
    );
    const testApp = createApp(
      getConvo,
      makeStore(),
      getEventBinding as AllMethods['getAgentEventBinding'],
      async () => true,
      undefined,
      getEventBinding as AllMethods['getOwnedAgentEventBinding'],
    );

    const trigger = await request(testApp)
      .post('/chat')
      .set('x-test-trigger', '1')
      .set('x-lc-agent-event-binding', bindingId)
      .set('x-lc-agent-event-source-key', 'source-key')
      .send({ conversationId: 'child-conversation' });
    const human = await request(testApp)
      .post('/resume')
      .send({ conversationId: 'child-conversation', actionId: 'action-1' });

    expect(getEventBinding).toHaveBeenCalled();
    expect(trigger.status).toBe(409);
    expect(human.status).toBe(409);
  });

  it('rejects a provisional child before its conversation becomes durable', async () => {
    const store = makeStore();
    jest.spyOn(store, 'isThreadActiveForOwner').mockReturnValue(true);
    const getConvo = jest.fn().mockResolvedValue(null);

    const response = await request(createApp(getConvo, store))
      .post('/chat')
      .send({ conversationId: 'provisional-child' });

    expect(response.status).toBe(409);
    expect(response.body).toEqual({ error: CHILD_THREAD_READ_ONLY_ERROR });
    expect(store.isThreadActiveForOwner).toHaveBeenCalledWith(
      'user-1',
      'provisional-child',
      'tenant-1',
    );
    expect(getConvo).not.toHaveBeenCalled();
  });

  it('rejects a reserved provisional child on a different API worker', async () => {
    const store = makeStore();
    const getConvo = jest.fn().mockResolvedValue(null);
    const reservedThreadId = createSubagentThreadId('scope', 'attempt');

    const response = await request(createApp(getConvo, store))
      .post('/chat')
      .send({ conversationId: reservedThreadId });

    expect(response.status).toBe(409);
    expect(response.body).toEqual({ error: CHILD_THREAD_READ_ONLY_ERROR });
    expect(getConvo).toHaveBeenCalledWith('user-1', reservedThreadId, {
      omitMessages: true,
      titleDue: true,
    });
  });

  it('keeps the shared policy owner-scoped and treats child lineage as immutable', async () => {
    const store = makeStore();
    const getConvo = jest.fn().mockResolvedValue(childConversation());

    await expect(
      isSubagentThreadWriteBlocked(
        { getConvo, store },
        {
          userId: 'owner',
          conversationId: 'child-conversation',
          tenantId: 'tenant-1',
        },
      ),
    ).resolves.toBe(true);

    expect(getConvo).toHaveBeenCalledWith('owner', 'child-conversation', { omitMessages: true });
  });
});

describe('background child abort guard', () => {
  const childJob = { metadata: { userId: 'owner', subagentTaskId: 'task-1' } };

  function abortApp(
    getJob: (streamId: string) => Promise<unknown>,
    user: { id?: string; tenantId?: string } = { id: 'owner' },
  ) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as express.Request & { user?: typeof user }).user = user;
      next();
    });
    app.post(
      '/abort',
      createBackgroundChildAbortGuard({
        getJob: getJob as Parameters<typeof createBackgroundChildAbortGuard>[0]['getJob'],
      }),
      (_req, res) => {
        res.status(200).json({ reached: 'route' });
      },
    );
    return app;
  }

  it("answers 409 for the owner's background child job without reaching the route", async () => {
    const getJob = jest.fn(async () => childJob);

    const response = await request(abortApp(getJob)).post('/abort').send({ streamId: 'thread-1' });

    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      code: 'CHILD_THREAD_READ_ONLY',
      error: CHILD_THREAD_READ_ONLY_ERROR,
    });
    expect(getJob).toHaveBeenCalledWith('thread-1');
  });

  it.each([
    ['conversationId', { conversationId: 'thread-1' }],
    ['abortKey', { abortKey: 'thread-1:suffix' }],
    ['the first concrete id after a placeholder', { streamId: 'new', conversationId: 'thread-1' }],
  ])('reads the target from %s', async (_name, body) => {
    const getJob = jest.fn(async () => childJob);

    const response = await request(abortApp(getJob)).post('/abort').send(body);

    expect(response.status).toBe(409);
    expect(getJob).toHaveBeenCalledWith('thread-1');
  });

  it.each([
    ['an ordinary chat job', { metadata: { userId: 'owner' } }],
    ["another user's child job", { metadata: { userId: 'someone-else', subagentTaskId: 't' } }],
    [
      "another tenant's child job",
      { metadata: { userId: 'owner', tenantId: 'tenant-b', subagentTaskId: 't' } },
    ],
    ['a job with no owner', { metadata: { subagentTaskId: 't' } }],
    ['no job', undefined],
  ])('falls through to the route for %s', async (_name, job) => {
    const response = await request(abortApp(async () => job, { id: 'owner', tenantId: 'tenant-a' }))
      .post('/abort')
      .send({ streamId: 'thread-1' });

    expect(response.body).toEqual({ reached: 'route' });
  });

  it('falls through without reading a job for a placeholder, a missing id or no user', async () => {
    const getJob = jest.fn(async () => childJob);

    for (const body of [{ streamId: 'new' }, {}, { streamId: 42 }, { streamId: 'x'.repeat(513) }]) {
      const response = await request(abortApp(getJob)).post('/abort').send(body);
      expect(response.body).toEqual({ reached: 'route' });
    }
    const anonymous = await request(abortApp(getJob, {})).post('/abort').send({ streamId: 't' });
    expect(anonymous.body).toEqual({ reached: 'route' });
    expect(getJob).not.toHaveBeenCalled();
  });

  it('fails closed, without reaching the route, when the job lookup fails', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation();
    try {
      const response = await request(
        abortApp(async () => {
          throw new Error('store down');
        }),
      )
        .post('/abort')
        .send({ streamId: 'thread-1' });

      expect(response.status).toBe(500);
      expect(response.body).not.toEqual({ reached: 'route' });
    } finally {
      consoleError.mockRestore();
    }
  });
});
