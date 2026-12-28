import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ask } from './remote.mts';
import { Case, pair } from './harness.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/**
 * A server dies after it created or resumed one run of each kind, and before any of them started.
 * Another server of the same installation has to end them, and the model is never asked.
 */
const { harness, second, log, join } = pair({ redis: true, holds: true }, { late: true });
const chat = new Chat(harness);
const SAVED = 'Before the tool';
/** 75 seconds without a start, a look every 15, and what a busy machine adds. */
const LIMIT_MS = 120_000;

const token = () => harness.owner.token;
const key = () => harness.owner.key;

async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + LIMIT_MS;
  for (;;) {
    const value = await read();
    if (ready(value)) return value;
    if (Date.now() > deadline)
      throw new Error(`Still waiting: ${JSON.stringify(value)}\nThe other server said:\n${log()}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

test(
  'another server ends the runs of one that died before they started',
  { timeout: 400_000 },
  async () => {
    harness.provider.clear();
    const run = new Case(harness);
    const agent = await run.agent('main');
    const guarded = await run.agent('guarded', { tools: ['guarded_mcp_plain'] });
    run.script('main', {
      text: [SAVED],
      tools: [{ name: 'guarded_mcp_plain', args: { value: 'one' } }],
    });
    const resumed = await chat.start(chat.turn(guarded, 'Use the tool'));
    await chat.follow(resumed);
    const action = at((await chat.paused(resumed)).body, 'pendingAction');
    const schedule = text(
      await harness.client.expect('/api/schedules', {
        token: token(),
        body: {
          name: 'Golden schedule',
          prompt: 'What is new?',
          agent_id: agent,
          cadence: { frequency: 'daily', hour: 8, minute: 0 },
          timezone: 'America/New_York',
          target: 'new',
          enabled: true,
          clientRequestId: 'golden-unstarted',
        },
      }),
      'id',
    );
    const asked = harness.provider.attempts.length;

    harness.server.hold();
    let runs = 0;
    /** Asks for a run and waits until it is held. Its caller gets no answer before the server dies. */
    async function held(ask: () => Promise<unknown>): Promise<void> {
      void ask().catch(() => undefined);
      const wanted = ++runs;
      await until(
        async () => harness.server.held,
        (count) => count === wanted,
      );
    }
    await held(() =>
      harness.client.send(`/api/schedules/${schedule}/run`, { token: token(), body: {} }),
    );
    let queued = '';
    await held(async () => {
      const body = ask('responses', agent, 'Hi', { background: true, store: true });
      const reply = await harness.client.expect('/api/agents/v1/responses', { token: key(), body });
      queued = text(reply, 'id');
    });
    await held(() => chat.start(chat.turn(agent, 'A question')));
    await held(() =>
      harness.client.stream('/api/agents/v1/chat/completions', {
        token: key(),
        body: ask('completions', agent, 'Hi', { stream: true }),
      }),
    );
    await held(() =>
      chat.resume({
        endpoint: 'agents',
        agent_id: guarded,
        conversationId: resumed.conversation,
        generationCreatedAt: resumed.createdAt,
        actionId: text(action, 'actionId'),
        decisions: [
          {
            tool_call_id: text(action, 'payload', 'action_requests', 0, 'tool_call_id'),
            decision: 'approve',
          },
        ],
      }),
    );
    assert.notEqual(queued, '', 'the background response was accepted');
    await join();
    await harness.server.kill();

    const ended = await until(
      () => second.expect(`/api/schedules/${schedule}`, { token: token() }),
      (body) => ![undefined, 'started'].includes(at(body, 'lastRun', 'status') as string),
    );
    assert.equal(at(ended, 'lastRun', 'status'), 'error');
    const response = await until(
      () => second.expect(`/api/agents/v1/responses/${queued}`, { token: key() }),
      (body) => !['queued', 'in_progress'].includes(text(body, 'status')),
    );
    assert.equal(at(response, 'status'), 'failed');
    await until(
      () => second.expect('/api/agents/chat/active', { token: token() }),
      (body) => at(body, 'activeJobIds', 0) === undefined,
    );

    /* The resumed chat keeps what was saved before the approval, and says that it failed. */
    const rows = await harness.store.db
      .collection('messages')
      .find({ conversationId: resumed.conversation, isCreatedByUser: false })
      .toArray();
    assert.equal(rows.length, 1);
    assert.equal(at(rows[0].content, 0, 'text'), SAVED);
    assert.match(JSON.stringify(rows[0].content), /run_process_lost/);

    assert.equal(harness.provider.attempts.length, asked, 'the model was not asked');
    assert.deepEqual(harness.mcp.toolCalls(), [], 'the approved tool did not run');

    /* The chat goes on. No browser follows it, so the provider need not wait for one. */
    harness.provider.followed = undefined;
    run.script('main', { text: ['Whole'] });
    const reply = await second.send('/api/agents/chat/agents', {
      token: token(),
      headers: { 'X-LibreChat-Generation-Protocol': '2' },
      body: chat.turn(guarded, 'Again', {
        conversationId: resumed.conversation,
        parentMessageId: String(rows[0].messageId),
      }),
    });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    await until(
      () => harness.store.db.collection('messages').find({ isCreatedByUser: false }).toArray(),
      (all) => all.some((row) => JSON.stringify(row).includes('Whole')),
    );
  },
);
