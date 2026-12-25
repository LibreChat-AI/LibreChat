import type { Case, Harness, Options, Seen } from './harness.mts';
import { ask, over, Remote } from './remote.mts';
import { golden } from './harness.mts';
import { at, text } from './json.mts';

/** What the worker of a background response refuses a run for, after it was accepted. */
export function workerCases(harness: Harness, options: Options = {}): void {
  const remote = new Remote(harness);
  const record = (name: string, run: (current: Case) => Promise<Seen>) =>
    golden(harness, name, run, options);

  /** Runs `work` while the owner has only `credits` left. */
  async function having<T>(credits: number, work: () => Promise<T>): Promise<T> {
    const balances = harness.store.db.collection('balances');
    const set = async (left: number) => {
      const { matchedCount } = await balances.updateMany({}, { $set: { tokenCredits: left } });
      if (matchedCount === 0) throw new Error('The owner has no balance yet');
    };
    await set(credits);
    try {
      return await work();
    } finally {
      await set(10_000_000);
    }
  }

  record('worker/low-balance', async (run) => {
    const agent = await run.agent('main');
    /* One credit is enough to be accepted and too little for any prompt. */
    return having(1, async () => {
      const body = ask('responses', agent, 'Take your time', { background: true });
      const accepted = await remote.post('responses', body);
      return { accepted, read: await remote.poll(text(accepted.body, 'id')) };
    });
  });

  record('worker/server-gone-strict', async (run) => {
    const agent = await run.agent('main', { tools: ['echo_mcp_gone', 'echo_mcp_plain'] });
    const strict = await remote.key({ mcpStrict: true });
    const body = ask('responses', agent, 'Use the tool', { background: true });
    const accepted = await remote.post('responses', body, strict);
    return { accepted, read: await remote.poll(text(accepted.body, 'id'), undefined, strict) };
  });

  record('worker/server-gone', async (run) => {
    const agent = await run.agent('main', { tools: ['echo_mcp_gone', 'echo_mcp_plain'] });
    run.script('main', { text: ['Done without it'] });
    const body = ask('responses', agent, 'Use the tool', { background: true });
    const accepted = await remote.post('responses', body);
    return { accepted, read: await remote.poll(text(accepted.body, 'id')) };
  });

  /* `bound` needs values of the run, so each part of a run connects to it anew. */
  for (const strict of [true, false]) {
    record(`worker/server-gone-while-paused${strict ? '-strict' : ''}`, async (run) => {
      const agent = await run.agent('main', { tools: ['guarded_mcp_plain', 'echo_mcp_bound'] });
      run.script(
        'main',
        { tools: [{ name: 'guarded_mcp_plain', args: { value: 'one' } }] },
        ...(strict ? [] : [{ text: ['Done without it'] }]),
      );
      const key = await remote.key({ mcpStrict: strict });
      const body = ask('responses', agent, 'Use the tool', { background: true });
      const accepted = await remote.post('responses', body, key);
      const id = text(accepted.body, 'id');
      const waiting = (read: unknown) => at(read, 'required_action') != null || over(read);
      const paused = await remote.poll(id, waiting, key);
      harness.mcp.down.add('bound');
      const decided = await harness.client.send(`/api/agents/responses/${id}/review`, {
        token: harness.owner.token,
        body: {
          actionId: at(paused.body, 'required_action', 'action_id'),
          decisions: [{ tool_call_id: 'call_golden_101_1', decision: 'approve' }],
        },
      });
      return { accepted, paused, decided, read: await remote.poll(id, over, key) };
    });
  }
}
