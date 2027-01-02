import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Harness, Options, Seen } from './harness.mts';
import type { Reply } from './client.mts';
import { ask, over, Remote } from './remote.mts';
import { Case, golden } from './harness.mts';
import { Gate } from './timeline.mts';
import { at, text } from './json.mts';

/** Background Responses, on a server of any kind. */
export function backgroundCases(harness: Harness, options: Options = {}): void {
  const remote = new Remote(harness);
  const record = (name: string, run: (current: Case) => Promise<Seen>) =>
    golden(harness, name, run, options);

  function start(agent: string, input: string): Promise<Reply> {
    return remote.post('responses', ask('responses', agent, input, { background: true }));
  }

  record('responses-background/plain', async (run) => {
    const agent = await run.agent('main');
    run.script('main', { text: ['Done later'] });
    const accepted = await start(agent, 'Take your time');
    return { accepted, read: await remote.poll(text(accepted.body, 'id')) };
  });

  record('responses-background/mcp-headers', async (run) => {
    const agent = await run.agent('main', { tools: ['echo_mcp_bound'] });
    run.script(
      'main',
      { tools: [{ name: 'echo_mcp_bound', args: { value: 'one' } }] },
      { text: ['Done'] },
    );
    const accepted = await start(agent, 'Use the tool');
    return { accepted, read: await remote.poll(text(accepted.body, 'id')) };
  });

  record('responses-background/provider-error', async (run) => {
    const agent = await run.agent('main');
    run.script('main', { refuse: { status: 400, message: 'The provider said no' } });
    const accepted = await start(agent, 'Hi');
    return { accepted, read: await remote.poll(text(accepted.body, 'id')) };
  });

  for (const decision of ['approve', 'reject']) {
    record(`responses-background/approval-${decision}`, async (run) => {
      const agent = await run.agent('main', { tools: ['guarded_mcp_plain'] });
      run.script(
        'main',
        { tools: [{ name: 'guarded_mcp_plain', args: { value: 'one' } }] },
        { text: ['Done'] },
      );
      const accepted = await start(agent, 'Use the tool');
      const id = text(accepted.body, 'id');
      const paused = await remote.poll(id, (body) => at(body, 'required_action') != null);
      const path = `/api/agents/responses/${id}/review`;
      const { token } = harness.owner;
      const review = await harness.client.send(path, { token });
      const decided = await harness.client.send(path, {
        token,
        body: {
          actionId: text(paused.body, 'required_action', 'action_id'),
          decisions: [{ tool_call_id: 'call_golden_101_1', decision }],
        },
      });
      return { accepted, paused, review, decided, read: await remote.poll(id) };
    });
  }

  record('responses-background/step-limit', async (run) => {
    const agent = await run.agent('main', {
      tools: ['guarded_mcp_plain', 'echo_mcp_plain'],
      recursion_limit: 3,
    });
    run.script(
      'main',
      { tools: [{ name: 'guarded_mcp_plain', args: { value: 'one' } }] },
      { tools: [{ name: 'echo_mcp_plain', args: { value: 'two' } }] },
      { tools: [{ name: 'echo_mcp_plain', args: { value: 'three' } }] },
    );
    const accepted = await start(agent, 'Look around');
    const id = text(accepted.body, 'id');
    const paused = await remote.poll(id, (body) => at(body, 'required_action') != null);
    await harness.client.send(`/api/agents/responses/${id}/review`, {
      token: harness.owner.token,
      body: {
        actionId: text(paused.body, 'required_action', 'action_id'),
        decisions: [{ tool_call_id: 'call_golden_101_1', decision: 'approve' }],
      },
    });
    return { accepted, read: await remote.poll(id) };
  });

  record('responses-background/question', async (run) => {
    const agent = await run.agent('main', { tools: ['ask_user_question'] });
    run.script(
      'main',
      { tools: [{ name: 'ask_user_question', args: { question: 'Which colour?' } }] },
      { text: ['Blue it is'] },
    );
    const accepted = await start(agent, 'Paint it');
    const id = text(accepted.body, 'id');
    const paused = await remote.poll(
      id,
      (body) => at(body, 'required_action') != null || over(body),
    );
    const decided = await harness.client.send(`/api/agents/responses/${id}/review`, {
      token: harness.owner.token,
      body: { actionId: at(paused.body, 'required_action', 'action_id'), answer: 'Blue' },
    });
    return { accepted, paused, decided, read: await remote.poll(id) };
  });

  /* The last turn no longer fits what was said before into the window, and sums it up first. What
   * the person answered to the question still goes to the model word for word. */
  record('responses-background/earlier-answer', async (run) => {
    const agent = await run.agent('main', { tools: ['ask_user_question'] });
    run.script(
      'main',
      { tools: [{ name: 'ask_user_question', args: { question: 'Which colour?' } }] },
      { text: ['Fine'] },
      { text: ['Noted'] },
      { text: ['So far'] },
      { text: ['Done'] },
    );
    const id = text((await start(agent, 'Paint it')).body, 'id');
    const paused = await remote.poll(id, (body) => at(body, 'required_action') != null);
    await harness.client.send(`/api/agents/responses/${id}/review`, {
      token: harness.owner.token,
      body: { actionId: at(paused.body, 'required_action', 'action_id'), answer: 'Blue' },
    });
    await remote.poll(id);
    const goOn = (input: string, previous: string) =>
      remote.post(
        'responses',
        ask('responses', agent, input, { store: true, previous_response_id: previous }),
      );
    const next = await goOn(`Take these. ${'More words. '.repeat(700)}`, id);
    await run.change(agent, { model_parameters: { maxContextTokens: 1500 } });
    return { answer: await goOn('And now?', text(next.body, 'id')) };
  });

  record('responses-background/cancel-after-approval', async (run) => {
    const agent = await run.agent('main', { tools: ['guarded_mcp_plain'] });
    run.script('main', { tools: [{ name: 'guarded_mcp_plain', args: { value: 'one' } }] });
    const id = text((await start(agent, 'Use the tool')).body, 'id');
    const paused = await remote.poll(id, (body) => at(body, 'required_action') != null);
    harness.mcp.holdTool = new Gate();
    const decided = await harness.client.send(`/api/agents/responses/${id}/review`, {
      token: harness.owner.token,
      body: {
        actionId: text(paused.body, 'required_action', 'action_id'),
        decisions: [{ tool_call_id: 'call_golden_101_1', decision: 'approve' }],
      },
    });
    await harness.timeline.reached('mcp', 'plain guarded');
    const cancelled = await harness.client.send(`/api/agents/v1/responses/${id}/cancel`, {
      token: harness.owner.key,
      body: {},
    });
    return { decided, cancelled, read: await remote.poll(id) };
  });

  record('responses-background/cancel', async (run) => {
    const agent = await run.agent('main');
    /* No text: the caller cannot see how much of it the app has read, and that much is charged. */
    run.script('main', { hold: new Gate() });
    const accepted = await start(agent, 'Take your time');
    const id = text(accepted.body, 'id');
    await harness.timeline.reached('provider', 'golden-main held');
    const cancelled = await harness.client.send(`/api/agents/v1/responses/${id}/cancel`, {
      token: harness.owner.key,
      body: {},
    });
    return { accepted, cancelled, read: await remote.poll(id) };
  });

  /**
   * `bound` needs values of the run, so each run opens a connection of its own to it. However the
   * run ends, that connection has to end with it.
   */
  const ENDINGS: Record<string, (run: Case, agent: string) => Promise<unknown>> = {
    finished: async (run, agent) => {
      run.script('main', { text: ['Done'] });
      return remote.poll(text((await start(agent, 'Hi')).body, 'id'));
    },
    failed: async (run, agent) => {
      run.script('main', { refuse: { status: 400, message: 'The provider said no' } });
      return remote.poll(text((await start(agent, 'Hi')).body, 'id'));
    },
    refused: async (run, agent) => {
      await run.change(agent, { tools: ['echo_mcp_bound', 'echo_mcp_gone'] });
      const key = await remote.key({ mcpStrict: true });
      const body = ask('responses', agent, 'Hi', { background: true });
      return remote.poll(text((await remote.post('responses', body, key)).body, 'id'), over, key);
    },
    cancelled: async (run, agent) => {
      run.script('main', { text: ['Half an answer'], hold: new Gate() });
      const id = text((await start(agent, 'Hi')).body, 'id');
      await harness.timeline.reached('provider', 'golden-main held');
      assert.equal(harness.mcp.open('bound'), 1, 'the run holds its connection while it works');
      await harness.client.send(`/api/agents/v1/responses/${id}/cancel`, {
        token: harness.owner.key,
        body: {},
      });
      return remote.poll(id);
    },
    paused: (run, agent) => pause(run, agent),
    'paused and resumed': async (run, agent) => {
      const { id, action } = await pause(run, agent);
      await ended();
      run.script('main', { text: ['Done'] });
      await harness.client.send(`/api/agents/responses/${id}/review`, {
        token: harness.owner.token,
        body: {
          actionId: action,
          decisions: [{ tool_call_id: 'call_golden_101_1', decision: 'approve' }],
        },
      });
      return remote.poll(id);
    },
  };

  async function pause(run: Case, agent: string): Promise<{ id: string; action: string }> {
    run.script('main', { tools: [{ name: 'guarded_mcp_plain', args: { value: 'one' } }] });
    const id = text((await start(agent, 'Use the tool')).body, 'id');
    const paused = await remote.poll(
      id,
      (body) => at(body, 'required_action') != null || over(body),
    );
    return { id, action: text(paused.body, 'required_action', 'action_id') };
  }

  async function ended(): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (harness.mcp.open('bound') > 0) {
      assert.ok(Date.now() < deadline, `${harness.mcp.open('bound')} connections are still open`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  for (const [ending, drive] of Object.entries(ENDINGS)) {
    test(`a background run that is ${ending} leaves no connection open`, async () => {
      harness.provider.clear();
      harness.mcp.clear();
      harness.timeline.clear();
      const run = new Case(harness);
      const agent = await run.agent('main', { tools: ['echo_mcp_bound', 'guarded_mcp_plain'] });
      await ended();
      harness.timeline.clear();
      await drive(run, agent);
      const opened = harness.mcp.calls.filter(
        ({ server, method }) => server === 'bound' && method === 'initialize',
      );
      assert.equal(opened.length, ending === 'paused and resumed' ? 2 : 1);
      await ended();
    });
  }
}
