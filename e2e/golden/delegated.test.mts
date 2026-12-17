import { golden, setup } from './harness.mts';
import { ask, over, Remote } from './remote.mts';
import { at, text } from './json.mts';

/** Runs of an API key that may use only the MCP servers its owner approved for it: none here. */
const harness = setup({ replicated: true, delegated: true });
const remote = new Remote(harness);

const CALL = { tools: [{ name: 'echo_mcp_plain', args: { value: 'one' } }] };

golden(harness, 'delegated/foreground', async (run) => {
  const agent = await run.agent('main', { tools: ['echo_mcp_plain'] });
  run.script('main', CALL, { text: ['Not allowed'] });
  return { answer: await remote.post('responses', ask('responses', agent, 'Use the tool')) };
});

golden(harness, 'delegated/background', async (run) => {
  const agent = await run.agent('main', { tools: ['echo_mcp_plain'] });
  run.script('main', CALL, { text: ['Not allowed'] });
  const accepted = await remote.post(
    'responses',
    ask('responses', agent, 'Use the tool', { background: true }),
  );
  return { accepted, read: await remote.poll(text(accepted.body, 'id')) };
});

golden(harness, 'delegated/background-question', async (run) => {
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
  const paused = await remote.poll(id, (body) => at(body, 'required_action') != null || over(body));
  const decided = await harness.client.send(`/api/agents/responses/${id}/review`, {
    token: harness.owner.token,
    body: { actionId: text(paused.body, 'required_action', 'action_id'), answer: 'Blue' },
  });
  return { accepted, paused, decided, read: await remote.poll(id) };
});
