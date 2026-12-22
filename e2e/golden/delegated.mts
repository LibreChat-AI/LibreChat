import type { Case, Harness, Options, Seen } from './harness.mts';
import { ask, over, Remote } from './remote.mts';
import { golden } from './harness.mts';
import { at, text } from './json.mts';

export const CALL = { tools: [{ name: 'echo_mcp_plain', args: { value: 'one' } }] };

/** Background responses of a key that may use only the MCP servers approved for it: none here. */
export function delegatedCases(harness: Harness, options: Options = {}): void {
  const remote = new Remote(harness);
  const record = (name: string, run: (current: Case) => Promise<Seen>) =>
    golden(harness, name, run, options);

  record('delegated/background', async (run) => {
    const agent = await run.agent('main', { tools: ['echo_mcp_plain'] });
    run.script('main', CALL, { text: ['Not allowed'] });
    const accepted = await remote.post(
      'responses',
      ask('responses', agent, 'Use the tool', { background: true }),
    );
    return { accepted, read: await remote.poll(text(accepted.body, 'id')) };
  });

  record('delegated/background-question', async (run) => {
    const agent = await run.agent('main', { tools: ['ask_user_question', 'echo_mcp_plain'] });
    run.script(
      'main',
      { tools: [{ name: 'ask_user_question', args: { question: 'Which colour?' } }] },
      CALL,
      { text: ['Not allowed'] },
    );
    const accepted = await remote.post(
      'responses',
      ask('responses', agent, 'Paint it', { background: true }),
    );
    const id = text(accepted.body, 'id');
    const paused = await remote.poll(
      id,
      (body) => at(body, 'required_action') != null || over(body),
    );
    const decided = await harness.client.send(`/api/agents/responses/${id}/review`, {
      token: harness.owner.token,
      body: { actionId: text(paused.body, 'required_action', 'action_id'), answer: 'Blue' },
    });
    return { accepted, paused, decided, read: await remote.poll(id) };
  });
}
