import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { ToolNode } from '@librechat/agents';
import { AIMessage } from '@langchain/core/messages';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels, tenantStorage } from '@librechat/data-schemas';
import { PermissionBits, PrincipalType, ResourceType } from 'librechat-data-provider';
import {
  Command,
  END,
  MemorySaver,
  MessagesAnnotation,
  START,
  StateGraph,
} from '@langchain/langgraph';
import type { Agents, TToolApprovalPolicy } from 'librechat-data-provider';
import type { SessionApproval } from './contract';
import { buildHITLRunWiring, buildToolApprovalExecutionConfig } from '../hitl/runtime';
import { isToolApprovalPauseCapable } from '../hitl/policy';
import { createSessionReadTools } from './tools';
import { createSessionSend } from './send';

type Call = { id: string; name: string; args: Record<string, unknown> };
type Payload = Agents.ToolApprovalInterruptPayload;

const { ObjectId } = mongoose.Types;
const db = createMethods(mongoose);
let mongo: MongoMemoryServer;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  createModels(mongoose);
  await mongoose.connect(mongo.getUri(), { monitorCommands: true, autoIndex: false });
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

describe.each([
  ['with a tenant', 'locked-tenant'],
  ['without tenants', undefined],
])('chats whose agent the owner may not use, %s', (_label, tenantId) => {
  const owned = tenantId ? { tenantId } : {};
  const models = mongoose.models;
  const hostAgent = 'agent_host';
  let _id: mongoose.Types.ObjectId;
  let userId: string;
  const within = <T>(fn: () => Promise<T>) => tenantStorage.run({ tenantId, userId }, fn);

  async function grant(id: string) {
    const agent = await models.Agent.collection.insertOne({ ...owned, id, name: id });
    await models.AclEntry.collection.insertOne({
      ...owned,
      principalId: _id,
      principalType: PrincipalType.USER,
      resourceId: agent.insertedId,
      resourceType: ResourceType.AGENT,
      permBits: PermissionBits.VIEW,
    });
  }

  beforeEach(async () => {
    _id = new ObjectId();
    userId = String(_id);
    await Promise.all(
      ['User', 'Role', 'Agent', 'AclEntry', 'Conversation', 'Message', 'Transaction'].map((name) =>
        models[name].collection.deleteMany({}),
      ),
    );
    await models.User.collection.insertOne({ _id, ...owned, role: 'USER', email: 'o@x.test' });
    await models.Role.collection.insertOne({
      ...owned,
      name: 'USER',
      permissions: { AGENTS: { USE: true } },
    });
    await grant('agent_open');
    /** One agent the owner has no grant for; `agent_deleted` has no record at all. */
    await models.Agent.collection.insertOne({ ...owned, id: 'agent_revoked', name: 'Revoked' });
  });

  async function chat(fields: Record<string, unknown> = {}) {
    const conversationId = randomUUID();
    const createdAt = new Date('2026-01-01');
    await models.Conversation.collection.insertOne({
      ...owned,
      conversationId,
      user: userId,
      endpoint: 'agents',
      agent_id: 'agent_revoked',
      title: 'Tax plans',
      isTemporary: false,
      createdAt,
      updatedAt: createdAt,
      ...fields,
    });
    await models.Message.collection.insertMany(
      ['older', 'newer'].map((text, index) => ({
        ...owned,
        conversationId,
        user: userId,
        messageId: `${text}-${conversationId}`,
        isCreatedByUser: false,
        createdAt: new Date(createdAt.getTime() + index),
        text,
      })),
    );
    return conversationId;
  }

  function session(agent = hostAgent, user = userId) {
    const reads = createSessionReadTools(
      {
        user: { id: user, tenantId, role: 'USER' },
        authStrategy: 'jwt',
        body: {},
        config: { endpoints: { agents: { sessionReads: true } } },
      } as Parameters<typeof createSessionReadTools>[0],
      agent,
      'fixture-key',
      db,
    );
    if (!reads) throw new Error('Missing session tools');
    return reads;
  }

  /** One turn of the agent's run, built by hand around the real tool node and policy hooks. */
  function start(policy: TToolApprovalPolicy = { enabled: true, mode: 'bypass' }) {
    const reads = session();
    const saver = new MemorySaver();
    const config = {
      configurable: {
        thread_id: randomUUID(),
        run_id: 'locked-test',
        ...buildToolApprovalExecutionConfig('response'),
      },
    };
    const build = (approval?: SessionApproval) => {
      const { tools, hook } = reads.forRun(approval, (name) =>
        isToolApprovalPauseCapable(policy, false, [name]),
      );
      const wiring = buildHITLRunWiring(policy, {}, [], [], undefined, hook);
      if (!wiring) throw new Error('Missing approval wiring');
      return new StateGraph(MessagesAnnotation)
        .addNode(
          'tools',
          new ToolNode<typeof MessagesAnnotation.State>({
            tools,
            executingAgentId: hostAgent,
            hookRegistry: wiring.hooks,
            humanInTheLoop: wiring.humanInTheLoop,
          }),
        )
        .addEdge(START, 'tools')
        .addEdge('tools', END)
        .compile({ checkpointer: saver });
    };
    let graph = build();
    const settle = async (result: typeof MessagesAnnotation.State) => {
      const interrupt = (await graph.getState(config)).tasks[0]?.interrupts[0];
      const outputs = new Map(
        result.messages.flatMap((message) =>
          'tool_call_id' in message
            ? [[String(message.tool_call_id), String(message.content)] as const]
            : [],
        ),
      );
      const payload = interrupt?.value as Payload | undefined;
      return {
        payload,
        request: payload?.action_requests[0],
        text: (id: string) => outputs.get(id),
        json: (id: string) => JSON.parse(outputs.get(id) ?? 'null'),
        async answer(decision: 'approve' | 'reject', evidence = payload) {
          if (!interrupt?.id || !payload || !evidence) throw new Error('Expected a question');
          const id = payload.action_requests[0].tool_call_id;
          graph = build({ payload: evidence, decisions: [{ tool_call_id: id, decision }] });
          return settle(
            await graph.invoke(
              new Command({ resume: { [interrupt.id]: { [id]: { type: decision } } } }),
              {
                configurable: {
                  ...config.configurable,
                  __librechat_tool_approval_review: { interruptId: interrupt.id, payload },
                },
              },
            ),
          );
        },
      };
    };
    return {
      async call(...calls: Call[]) {
        return settle(
          await graph.invoke(
            { messages: [new AIMessage({ id: randomUUID(), content: '', tool_calls: calls })] },
            config,
          ),
        );
      },
    };
  }

  const get = (conversation_id: string, id = 'get'): Call => ({
    id,
    name: 'inspect',
    args: { operation: 'get_session', conversation_id },
  });
  const usage = (conversation_id: string, id = 'usage'): Call => ({
    id,
    name: 'inspect',
    args: { operation: 'get_usage', conversation_id },
  });
  const events = (conversation_id: string, id = 'events', args = {}): Call => ({
    id,
    name: 'list_events',
    args: { conversation_id, ...args },
  });
  const unavailable = { error: 'not_available' };

  async function commands(fn: () => Promise<unknown>) {
    const seen: string[] = [];
    const listener = ({ commandName }: { commandName: string }) => seen.push(commandName);
    const client = mongoose.connection.getClient();
    client.on('commandStarted', listener);
    try {
      await fn();
    } finally {
      client.off('commandStarted', listener);
    }
    return seen;
  }

  it('asks with the title, shows no agent, and reads after the approval', () =>
    within(async () => {
      for (const [make, field] of [
        [get, 'session'],
        [usage, 'usage'],
        [events, 'events'],
      ] as const) {
        for (const agent_id of ['agent_revoked', 'agent_deleted']) {
          const id = await chat({ agent_id });
          const asked = await start().call(make(id, 'read'));
          expect(asked.request?.description).toMatch(/wants to read your chat "Tax plans"/);
          expect(asked.payload?.review_configs[0].allowed_decisions).toEqual(['approve', 'reject']);
          expect(JSON.stringify(asked.payload)).not.toContain(agent_id);
          const read = await asked.answer('approve');
          expect(read.payload).toBeUndefined();
          expect(read.json('read')).toHaveProperty(field);
        }
      }
    }));

  it('reads later pages without a question, until the run pauses again', () =>
    within(async () => {
      const [id, second] = [await chat(), await chat({ title: 'Second' })];
      const run = start();
      const first = await (await run.call(events(id, 'one', { limit: 1 }))).answer('approve');
      expect(first.json('one').events).toMatchObject([{ text: 'newer' }]);
      const page = await run.call(
        events(id, 'two', { limit: 1, cursor: first.json('one').cursor }),
        usage(id),
      );
      expect(page.payload).toBeUndefined();
      expect(page.json('two').events).toMatchObject([{ text: 'older' }]);
      expect(page.json('usage')).toHaveProperty('usage');

      const other = await run.call(get(second, 'three'));
      expect(other.request?.description).toContain('"Second"');
      expect((await other.answer('approve')).json('three')).toHaveProperty('session');
      expect((await run.call(get(id, 'four'))).request?.description).toContain('"Tax plans"');
      expect((await start().call(get(second, 'five'))).payload).toBeDefined();
    }));

  it('pages every list to its end with cursors a model can copy', () =>
    within(async () => {
      const agent_id = 'agent_open';
      const chats = [await chat({ agent_id }), await chat({ agent_id }), await chat({ agent_id })];
      await grant('agent_second');
      await grant('agent_third');
      const conversationId = chats[0];
      // Rows that share one date, and hidden ones on which a page ends.
      await models.Message.collection.insertMany(
        ['a', 'b', 'c', 'd', 'e'].map((messageId) => ({
          ...owned,
          conversationId,
          user: userId,
          messageId,
          isCreatedByUser: false,
          createdAt: new Date('2026-01-02'),
          text: messageId,
          ...(['b', 'c'].includes(messageId) && { unfinished: true }),
        })),
      );
      const all = async (index: number, args: object, field: string, name: string) => {
        const seen: string[] = [];
        let cursor: string | null = null;
        do {
          // Each page comes from new tools, as after a pause or on another replica.
          const page: Record<string, Array<Record<string, string>>> & { cursor: string | null } =
            JSON.parse(
              await session().tools[index].invoke({ ...args, limit: 1, ...(cursor && { cursor }) }),
            );
          seen.push(...page[field].map((row) => row[name]));
          cursor = page.cursor;
          if (cursor) expect(cursor).toMatch(/^[\w-]{22}$/);
        } while (cursor);
        return seen;
      };
      expect(await all(1, { conversation_id: conversationId }, 'events', 'text')).toEqual([
        'e',
        'd',
        'a',
        'newer',
        'older',
      ]);
      expect(await all(0, { operation: 'list_sessions' }, 'sessions', 'conversationId')).toEqual(
        [...chats].reverse(),
      );
      expect(await all(0, { operation: 'list_agents' }, 'agents', 'id')).toEqual([
        'agent_third',
        'agent_second',
        'agent_open',
      ]);
    }));

  it('refuses a cursor that was changed, belongs to another list or lost its row', () =>
    within(async () => {
      const [id, other] = [
        await chat({ agent_id: 'agent_open' }),
        await chat({ agent_id: 'agent_open' }),
      ];
      await grant('agent_second');
      const refused = {
        error: 'invalid_cursor',
        message: 'Call again without a cursor to start from the first page.',
      };
      const read = async (args: object, index = 1, tools = session().tools) =>
        JSON.parse(await tools[index].invoke({ limit: 1, ...args }));
      const { cursor } = await read({ conversation_id: id });
      const sessions = (await read({ operation: 'list_sessions' }, 0)).cursor;
      const agents = (await read({ operation: 'list_agents' }, 0)).cursor;
      for (const text of [cursor, sessions, agents]) expect(text).toMatch(/^[\w-]{22}$/);

      const swap = (text: string, at: number) =>
        text.slice(0, at) + (text[at] === 'A' ? 'B' : 'A') + text.slice(at + 1);
      for (const [index, args, text] of [
        [1, { conversation_id: id }, cursor],
        [0, { operation: 'list_sessions' }, sessions],
        [0, { operation: 'list_agents' }, agents],
      ] as const) {
        for (const changed of [text.slice(0, 12), text.slice(1), swap(text, 0), swap(text, 11)])
          expect(await read({ ...args, cursor: changed }, index)).toEqual(refused);
        expect(await read({ ...args, cursor: text }, index, session('agent_x').tools)).toEqual(
          refused,
        );
      }
      expect(await read({ conversation_id: other, cursor })).toEqual(refused);
      expect(await read({ conversation_id: id, cursor: sessions })).toEqual(refused);
      expect(await read({ operation: 'list_sessions', cursor: agents }, 0)).toEqual(refused);
      expect(await read({ operation: 'list_agents', cursor: sessions }, 0)).toEqual(refused);
      const person = String(new ObjectId());
      await tenantStorage.run({ tenantId, userId: person }, async () => {
        const { tools } = session(hostAgent, person);
        for (const [args, index] of [
          [{ conversation_id: id, cursor }, 1],
          [{ operation: 'list_sessions', cursor: sessions }, 0],
          [{ operation: 'list_agents', cursor: agents }, 0],
        ] as const)
          expect(await read(args, index, tools)).toEqual(refused);
      });

      expect((await read({ conversation_id: id, cursor })).events).toMatchObject([
        { text: 'older' },
      ]);
      await models.Message.collection.deleteOne({ messageId: `newer-${id}` });
      expect(await read({ conversation_id: id, cursor })).toEqual(refused);
      // The lists of chats and agents need no row to continue from.
      await models.Conversation.collection.deleteOne({ conversationId: other });
      expect((await read({ operation: 'list_sessions', cursor: sessions }, 0)).sessions).toEqual([
        expect.objectContaining({ conversationId: id }),
      ]);
    }));

  it('asks once for several simultaneous reads of one chat', () =>
    within(async () => {
      const id = await chat();
      const run = start();
      const asked = await run.call(get(id), events(id));
      const read = await asked.answer('approve');
      expect(read.payload).toBeUndefined();
      const results = [read.text('get'), read.text('events')];
      expect(results.filter((text) => text?.startsWith('Blocked:'))).toHaveLength(1);
      expect(results.filter((text) => text?.includes('"trust"'))).toHaveLength(1);
      const again = await run.call(events(id, 'again'));
      expect(again.payload).toBeUndefined();
      expect(again.json('again').events).toHaveLength(2);
    }));

  it('refuses a rejected read without naming the chat to the model', () =>
    within(async () => {
      const id = await chat();
      const rejected = await (await start().call(get(id))).answer('reject');
      expect(rejected.text('get')).toContain('did not approve');
      expect(rejected.text('get')).not.toContain('Tax plans');
    }));

  it('does not use an approval of one chat for another', () =>
    within(async () => {
      const [id, other] = [await chat(), await chat({ title: 'Other' })];
      const asked = await start().call(get(id));
      const { payload } = await start().call(get(other));
      const read = await asked.answer('approve', payload);
      expect(read.text('get')).toContain('did not approve');

      const run = start();
      await (await run.call(get(id))).answer('approve');
      expect((await run.call(get(other, 'other'))).request?.description).toContain('"Other"');
    }));

  it('checks everything again between the question and the read', () =>
    within(async () => {
      const { Conversation, User, Role } = models;
      const changes: Array<[string, (conversationId: string) => Promise<unknown>]> = [
        ...[
          { isArchived: true },
          { isTemporary: true, expiredAt: new Date('2099-01-01') },
          { expiredAt: new Date('2020-01-01') },
          { messageDeletionInProgress: 'deleting' },
          { user: String(new ObjectId()) },
          { tenantId: 'elsewhere' },
          { agent_id: 'agent_deleted' },
          { agent_id: 'agent_open' },
        ].map((fields): [string, (conversationId: string) => Promise<unknown>] => [
          JSON.stringify(fields),
          (conversationId) =>
            Conversation.collection.updateOne({ conversationId }, { $set: fields }),
        ]),
        ['deleted', (conversationId) => Conversation.collection.deleteOne({ conversationId })],
        [
          'owner being deleted',
          () =>
            User.collection.updateOne({}, { $set: { agentTriggerDeletionStartedAt: new Date() } }),
        ],
        [
          'owner in another tenant',
          () => User.collection.updateOne({}, { $set: { tenantId: 'x' } }),
        ],
        ['owner’s new role', () => User.collection.updateOne({}, { $set: { role: 'GUEST' } })],
        [
          'agents turned off',
          () => Role.collection.updateOne({}, { $set: { 'permissions.AGENTS.USE': false } }),
        ],
      ];
      const [user, role] = [await User.collection.findOne({}), await Role.collection.findOne({})];
      for (const [change, apply] of changes) {
        for (const make of [get, usage, events]) {
          const id = await chat();
          const asked = await start().call(make(id, 'read'));
          expect(asked.payload).toBeDefined();
          await apply(id);
          expect([change, (await asked.answer('approve')).json('read')]).toEqual([
            change,
            unavailable,
          ]);
          await User.collection.replaceOne({ _id }, user!);
          await Role.collection.replaceOne({ _id: role!._id }, role!);
        }
      }
    }));

  it('reads an approved chat whose agent the owner may use again', () =>
    within(async () => {
      const id = await chat({ agent_id: 'agent_back' });
      const asked = await start().call(get(id));
      await grant('agent_back');
      expect((await asked.answer('approve')).json('get')).toHaveProperty('session');
    }));

  it('answers a hidden, foreign or missing chat as before, without a question', () =>
    within(async () => {
      const targets = [
        randomUUID(),
        await chat({ user: String(new ObjectId()) }),
        await chat({ tenantId: 'elsewhere' }),
        await chat({ isArchived: true }),
        await chat({ isTemporary: true, expiredAt: new Date('2099-01-01') }),
        await chat({ messageDeletionInProgress: 'deleting' }),
      ];
      for (const id of targets) {
        for (const make of [get, usage, events]) {
          const answer = await start().call(make(id, 'read'));
          expect(answer.payload).toBeUndefined();
          expect(answer.json('read')).toEqual(unavailable);
        }
      }
      const invalid = await start().call(events(await chat(), 'read', { cursor: 'broken' }));
      expect(invalid.payload).toBeUndefined();
      expect(invalid.json('read')).toMatchObject({ error: 'invalid_cursor' });
    }));

  it('replaces a title that cannot be shown safely in full', () =>
    within(async () => {
      const titles = ['x'.repeat(1100), 'safe\u202egnp', '', ' \u200b', undefined];
      for (const title of titles) {
        const id = await chat({ title });
        const { request } = await start().call(get(id));
        expect(request?.description).toContain(`read your chat ${id}.`);
        if (title?.trim()) expect(request?.description).not.toContain(title);
      }
      const long = 'y'.repeat(600);
      const { request } = await start().call(get(await chat({ title: long })));
      expect(request?.description).toContain(long);
    }));

  it('lists a locked chat by its id only, and only where it can ask', () =>
    within(async () => {
      const [open, locked] = [await chat({ agent_id: 'agent_open', title: 'Open' }), await chat()];
      const list = { id: 'list', name: 'inspect', args: { operation: 'list_sessions' } };
      const listed = (await start().call(list)).json('list').sessions;
      const createdAt = '2026-01-01T00:00:00.000Z';
      expect(listed).toEqual([
        { conversationId: locked, createdAt, updatedAt: createdAt, needs_approval: true },
        expect.objectContaining({ conversationId: open, title: 'Open' }),
      ]);
      const [inspect, readEvents] = session().tools;
      expect(JSON.parse(await inspect.invoke(list.args)).sessions).toEqual([
        expect.objectContaining({ conversationId: open }),
      ]);
      expect(JSON.parse(await inspect.invoke(get(locked).args))).toEqual(unavailable);
      expect(JSON.parse(await inspect.invoke(usage(locked).args))).toEqual(unavailable);
      expect(JSON.parse(await readEvents.invoke(events(locked).args))).toEqual(unavailable);
      expect(await commands(() => start().call(list))).toEqual(
        await commands(() => inspect.invoke(list.args)),
      );
    }));

  it('reads an open chat with the same queries and no question', () =>
    within(async () => {
      const id = await chat({ agent_id: 'agent_open' });
      const [inspect, readEvents] = session().tools;
      for (const [make, tool] of [
        [get, inspect],
        [usage, inspect],
        [events, readEvents],
      ] as const) {
        let plain = '';
        const before = await commands(async () => (plain = await tool.invoke(make(id).args)));
        const after = await commands(async () => {
          const answer = await start().call(make(id, 'read'));
          expect(answer.payload).toBeUndefined();
          expect(answer.json('read')).toEqual(JSON.parse(plain));
        });
        expect(after).toEqual(before);
      }
      const [missing] = [randomUUID()];
      expect(await commands(() => start().call(get(missing)))).toEqual(
        await commands(() => inspect.invoke(get(missing).args)),
      );
    }));

  it('asks with its own card each time where the policy asks about every call', () =>
    within(async () => {
      const id = await chat();
      const run = start({ enabled: true });
      for (const call of ['one', 'two']) {
        const asked = await run.call(get(id, call));
        expect(asked.request?.description).toContain('"Tax plans"');
        expect((await asked.answer('approve')).json(call)).toHaveProperty('session');
      }
      const opened = await chat({ agent_id: 'agent_open' });
      const ordinary = await run.call(get(opened, 'three'));
      expect(ordinary.request?.description ?? '').not.toContain('wants to read');
      await models.Conversation.collection.updateOne(
        { conversationId: opened },
        { $set: { agent_id: 'agent_revoked' } },
      );
      expect((await ordinary.answer('approve')).json('three')).toEqual(unavailable);
    }));

  it('leaves send_message refusing a locked chat, even with an approval of its read', () =>
    within(async () => {
      const id = await chat({ lastResponseMessageId: 'parent' });
      const { payload } = await start().call(get(id));
      const createdAt = 1;
      const job = { createdAt, userId, tenantId, agent_id: hostAgent, status: 'running' };
      const appConfig = { config: {}, endpoints: { agents: { sessionSend: true } } };
      const source = randomUUID();
      const send = createSessionSend(
        {
          user: { id: userId, tenantId, role: 'USER' },
          body: {},
          authStrategy: 'jwt',
          config: appConfig,
        } as Parameters<typeof createSessionSend>[0],
        { agentId: hostAgent, conversationId: source, createdAt, selected: true, triggered: false },
        {
          db,
          jobs: {
            getJobStore: () => ({ getJob: async (key: string) => (key === source ? job : null) }),
            getGenerationEpoch: async () => 0,
          },
          getConfig: async () => appConfig,
          queue: {},
        } as unknown as Parameters<typeof createSessionSend>[2],
      );
      const decide = (conversation_id: string, approval?: SessionApproval) =>
        send!.forRun(approval).hook(
          {
            hook_event_name: 'PreToolUse',
            runId: 'run',
            executingAgentId: hostAgent,
            toolName: 'send_message',
            toolUseId: 'send',
            toolInput: { conversation_id, text: 'Hello' },
          },
          new AbortController().signal,
        );
      const decisions = [{ tool_call_id: 'get', decision: 'approve' as const }];
      for (const approval of [undefined, { payload: payload!, decisions }]) {
        expect(await decide(id, approval)).toMatchObject({
          decision: 'deny',
          reason: expect.stringContaining('unavailable'),
        });
      }
      const open = await chat({ agent_id: 'agent_open', lastResponseMessageId: 'parent' });
      expect(await decide(open)).toMatchObject({ decision: 'ask' });
    }));
});
