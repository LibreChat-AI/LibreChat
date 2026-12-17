import { CALL, delegatedCases } from './delegated.mts';
import { golden, setup } from './harness.mts';
import { ask, Remote } from './remote.mts';

/** Runs of an API key that may use only the MCP servers its owner approved for it: none here. */
const harness = setup({ replicated: true, delegated: true });
const remote = new Remote(harness);

golden(harness, 'delegated/foreground', async (run) => {
  const agent = await run.agent('main', { tools: ['echo_mcp_plain'] });
  run.script('main', CALL, { text: ['Not allowed'] });
  return { answer: await remote.post('responses', ask('responses', agent, 'Use the tool')) };
});

delegatedCases(harness);
