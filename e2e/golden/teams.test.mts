import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Turn } from './provider.mts';
import { ask, over, Remote } from './remote.mts';
import { Case, setup } from './harness.mts';
import { Gate } from './timeline.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/**
 * A saved team of agents with tool approval on. One member's tool waits for a person, so the team
 * stops in the middle and goes on in a run that is built anew from what was stored.
 */
const harness = setup();
const chat = new Chat(harness);
const remote = new Remote(harness);
const timeout = 120_000;
/** Long enough for the time in the members' instructions to have moved on. */
const later = () => new Promise((resolve) => setTimeout(resolve, 1_500));
const instructions = 'It is {{current_datetime}}.';
const TOOL = 'guarded_mcp_plain';
const call = (value: string): Turn => ({ tools: [{ name: TOOL, args: { value } }] });
const TEAM: Turn = {
  tools: [{ name: 'subagent', args: { description: 'Look', subagent_type: 'team' } }],
};

/** What the tool was called with. */
const used = () => harness.mcp.toolCalls().map(({ args }) => at(args, 'value'));
/** What the model of an agent was sent last. */
const told = (model: string) =>
  JSON.stringify(
    harness.provider.attempts.filter((attempt) => JSON.stringify(attempt).includes(model)).at(-1),
  );

interface Team {
  run: Case;
  agent: string;
  finder: string;
  writer: string;
}

/** An agent with a team of two: one looks with a tool, the other one writes the result. */
async function build({ withMain = false } = {}): Promise<Team> {
  harness.provider.clear();
  harness.mcp.clear();
  const run = new Case(harness);
  const finder = await run.agent('finder', {
    model: 'child',
    description: 'Looks things up',
    instructions,
    tools: [TOOL],
  });
  const agent = await run.agent('main');
  const writer = withMain
    ? agent
    : await run.agent('writer', { model: 'other', description: 'Writes it down', instructions });
  await run.change(agent, {
    subagents: {
      enabled: true,
      graphsEnabled: true,
      allowSelf: false,
      graphs: [
        {
          type: 'team',
          name: 'Team',
          description: 'Looks things up',
          agent_ids: [finder, writer],
          edges: [{ from: finder, to: writer, edgeType: 'direct' }],
          entry_agent_id: finder,
          result_agent_id: writer,
        },
      ],
    },
  });
  run.script('child', call('one'), { text: ['It said one'] });
  if (withMain) run.script('main', TEAM, { text: ['Written: one'] }, { text: ['Done'] });
  else {
    run.script('main', TEAM, { text: ['Done'] });
    run.script('other', { text: ['Written: one'] });
  }
  return { run, agent, finder, writer };
}

/** Starts a chat, approves the one call it waits for, and lets it end. */
async function approved({ agent }: Team, during?: () => Promise<unknown>) {
  const started = await chat.start(chat.turn(agent, 'Ask the team'));
  const stream = await chat.follow(started);
  const pending = at((await chat.paused(started)).body, 'pendingAction');
  assert.deepEqual(used(), [], 'the tool waits');
  await during?.();
  await later();
  const reply = await chat.resume({
    endpoint: 'agents',
    agent_id: agent,
    conversationId: started.conversation,
    generationCreatedAt: started.createdAt,
    actionId: text(pending, 'actionId'),
    decisions: [
      {
        tool_call_id: text(pending, 'payload', 'action_requests', 0, 'tool_call_id'),
        decision: 'approve',
      },
    ],
  });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  await stream.ended;
  await harness.store.settled(() => chat.idle());
}

for (const withMain of [false, true]) {
  const title = withMain ? 'a team that the main agent is part of' : 'a team';
  test(`${title} goes on after an approval`, { timeout }, async () => {
    await approved(await build({ withMain }));
    assert.deepEqual(used(), ['one'], 'the tool ran once');
    assert.match(told('golden-main'), /Written: one/);
  });
}

test('a team does not go on once a member was changed', { timeout }, async () => {
  const team = await build();
  await approved(team, () => team.run.change(team.writer, { instructions: 'Write in French.' }));
  assert.deepEqual(used(), [], 'the tool did not run');
  assert.match(told('golden-main'), /Do not call it again in this answer/);
});

test(
  'a child still answers and reports its omitted team on each call after an edit',
  { timeout },
  async () => {
    const { run, agent: child, writer } = await build();
    harness.provider.clear();
    const parent = await run.agent('parent', {
      model: 'other',
      subagents: { enabled: true, allowSelf: false, agent_ids: [child] },
    });
    const gate = new Gate();
    const delegate = {
      tools: [{ name: 'subagent', args: { description: 'Look', subagent_type: child } }],
    };
    run.script('other', { ...delegate, wait: gate }, delegate, { text: ['Done'] });
    run.script('main', { text: ['First'] }, { text: ['Second'] });
    harness.timeline.clear();
    const pending = chat.run(chat.turn(parent, 'Ask twice'));
    try {
      await harness.timeline.reached('provider', 'golden-other');
      await run.change(writer, { description: 'Edited' });
    } finally {
      gate.open();
    }
    await pending;
    const results = harness.provider.attempts
      .filter(({ model }) => model === 'golden-other')
      .map(({ messages }) => at(messages.at(-1), 'content'));
    assert.match(String(results[1]), /First\s+A team was left out/);
    assert.match(String(results[2]), /Second\s+A team was left out/);
  },
);

test('background Responses: a team goes on after an approval', { timeout }, async () => {
  const { agent } = await build();
  const accepted = await remote.post(
    'responses',
    ask('responses', agent, 'Ask the team', { background: true }),
  );
  const id = text(accepted.body, 'id');
  const paused = await remote.poll(
    id,
    (body) => at(body, 'required_action', 'action_id') != null || over(body),
  );
  assert.deepEqual(used(), [], 'the tool waits');
  const path = `/api/agents/responses/${id}/review`;
  const { token } = harness.owner;
  const review = await harness.client.send(path, { token });
  await later();
  const reply = await harness.client.send(path, {
    token,
    body: {
      actionId: text(paused.body, 'required_action', 'action_id'),
      decisions: [
        {
          tool_call_id: text(
            review.body,
            'pendingAction',
            'payload',
            'action_requests',
            0,
            'tool_call_id',
          ),
          decision: 'approve',
        },
      ],
    },
  });
  assert.ok(reply.status < 300, JSON.stringify(reply));
  const { body } = await remote.poll(id);
  assert.equal(at(body, 'status'), 'completed', JSON.stringify(body));
  assert.deepEqual(used(), ['one']);
  assert.match(told('golden-main'), /Written: one/);
});
