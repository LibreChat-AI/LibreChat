import type { LCTool } from '@librechat/agents';
import { getMCPSignInRunner, registerMCPSignInTools } from '~/mcp/signin';
import { createMCPSignInToolTracker } from './signin';

const added: LCTool = { name: 'read_mcp_Notes' };
const name = 'sign_in_mcp_Notes';

function agent(id: string) {
  const { toolDefinitions } = registerMCPSignInTools({
    signIns: [
      {
        serverName: 'Notes',
        attended: {
          signIn: async () => 'signed_in',
          reload: async () => ({
            toolDefinitions: [added],
            toolRegistry: new Map([[added.name, added]]),
          }),
        },
      },
    ],
    toolDefinitions: [{ name: 'web_search' }],
    toolRegistry: undefined,
  });
  return { id, toolDefinitions };
}

describe('createMCPSignInToolTracker', () => {
  it('covers the sign-in tool of the agent that holds it, and nothing else', () => {
    const tracker = createMCPSignInToolTracker(jest.fn());
    tracker.addAgent(agent('root'));
    tracker.addAgent({ id: 'other', toolDefinitions: [{ name }] });

    expect(tracker.covers({ executingAgentId: 'root', toolName: name })).toBe(true);
    expect(tracker.covers({ executingAgentId: 'root', toolName: 'web_search' })).toBe(false);
    expect(tracker.covers({ executingAgentId: 'other', toolName: name })).toBe(false);
    expect(tracker.covers({ executingAgentId: 'missing', toolName: name })).toBe(false);
    expect(tracker.covers({ toolName: name })).toBe(false);
  });

  it('does not cover a name that a second copy of the agent uses for a real tool', () => {
    const tracker = createMCPSignInToolTracker(jest.fn());
    tracker.addAgent(agent('root'));
    tracker.addAgent({ id: 'root', toolDefinitions: [{ name }] });
    expect(tracker.covers({ executingAgentId: 'root', toolName: name })).toBe(false);
  });

  it('reports the tools a sign-in added once, with the agent as it then stands', async () => {
    const onAdded = jest.fn();
    const tracker = createMCPSignInToolTracker(onAdded);
    const root = agent('root');
    tracker.addAgent(root);
    tracker.addAgent(root);
    const tool = root.toolDefinitions?.find((definition) => definition.name === name);
    await getMCPSignInRunner(tool)?.run({ toolCallId: 'call-1' });

    expect(onAdded).toHaveBeenCalledTimes(1);
    const [current, tools] = onAdded.mock.calls[0];
    expect(current.id).toBe('root');
    expect(current.toolDefinitions.map((definition: LCTool) => definition.name)).toEqual([
      'web_search',
      name,
      'read_mcp_Notes',
    ]);
    expect(tools.toolDefinitions).toHaveLength(1);
    expect(root.toolDefinitions).toHaveLength(2);
  });
});
