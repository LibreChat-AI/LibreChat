import type { SubagentExecutionContext } from '@librechat/agents';
import type { AgentToolContext, ToolBatchHost } from './batch';
import { makeAgent } from './chat/__tests__/helpers/agents';
import { createBatchLoader } from './batch';

const context: AgentToolContext = {
  agent: makeAgent('child'),
  toolRegistry: new Map(),
  tool_resources: {},
  actionsEnabled: true,
  userMCPAuthMap: { mcp_docs: { token: 'fixture' } },
  intentToolNames: ['search'],
  mcpAvailableTools: {},
  backgroundToolNames: ['bash_tool'],
  accessibleMcpServerNames: ['docs'],
};
const execution: SubagentExecutionContext = {
  rootRunId: 'run-1',
  hookSessionId: 'run-1',
  depth: 1,
  ancestry: [],
};

function setup(overrides: Partial<ToolBatchHost<AgentToolContext>> = {}) {
  const result = { loadedTools: [] };
  const host = {
    contexts: new Map([['child', context]]),
    getContext: jest.fn(() => context),
    getFileSession: jest.fn(() => undefined),
    load: jest.fn(async () => result),
    enrich: jest.fn(async () => ({ loadedTools: [], configurable: { narrowed: true } })),
    ...overrides,
  };
  return { host, result, loadTools: createBatchLoader<AgentToolContext>(host) };
}

describe('createBatchLoader', () => {
  it('hands the loader all that the calling agent was given when it was set up', async () => {
    const { host, loadTools } = setup();
    const { signal } = new AbortController();

    await loadTools(['search'], 'child', undefined, undefined, signal, execution);

    expect(host.getContext).toHaveBeenCalledWith('child', execution);
    expect(host.getFileSession).toHaveBeenCalledWith('child', execution);
    expect(host.load).toHaveBeenCalledWith({
      ...context,
      signal,
      toolNames: ['search'],
      provisionContext: context,
      provisionContexts: host.contexts,
      requestScopedConnections: undefined,
      callerCapabilityProjection: undefined,
      runFileCodeExecutionContext: undefined,
    });
  });

  it('returns what is left once the batch is narrowed to the agent', async () => {
    const { host, result, loadTools } = setup();

    await expect(loadTools(['search'], 'child')).resolves.toEqual({
      loadedTools: [],
      configurable: { narrowed: true },
    });
    expect(host.enrich).toHaveBeenCalledWith({ result, ctx: context });
  });

  it('loads nothing for an agent whose context is refused', async () => {
    const refused = new Error('The shared-file execution has not been prepared.');
    const { host, loadTools } = setup({
      getContext: () => {
        throw refused;
      },
    });

    await expect(loadTools(['search'], 'child')).rejects.toBe(refused);
    expect(host.load).not.toHaveBeenCalled();
  });
});
