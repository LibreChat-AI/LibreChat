import { actionDelimiter } from 'librechat-data-provider';
import type { SubagentExecutionContext } from '@librechat/agents';
import type { AgentToolContext, ToolBatchHost } from './batch';
import { makeAgent } from './chat/__tests__/helpers/agents';
import { createBatchLoader } from './batch';

const context: AgentToolContext = {
  agent: makeAgent('child'),
  toolRegistry: new Map([['search', { name: 'search' }]]),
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

  it('loads only the tools the calling agent was given, and reports the others', async () => {
    const { host, loadTools } = setup();

    await expect(loadTools(['search', 'calculator'], 'child')).resolves.toEqual({
      loadedTools: [],
      configurable: { narrowed: true },
      refused: new Set(['calculator']),
    });
    expect(host.load).toHaveBeenCalledWith(expect.objectContaining({ toolNames: ['search'] }));
  });

  it("loads a tool offered to an agent that has no registry, but not another agent's", async () => {
    const skilled: AgentToolContext = {
      agent: makeAgent('skilled'),
      toolDefinitions: [{ name: 'skill' }],
    };
    const { host, loadTools } = setup({ getContext: jest.fn(() => skilled) });

    const loaded = await loadTools(['skill', 'search'], 'skilled');

    expect(loaded.refused).toEqual(new Set(['search']));
    expect(host.load).toHaveBeenCalledWith(expect.objectContaining({ toolNames: ['skill'] }));
  });

  it('loads an action function only for the agent that has it in its list', async () => {
    const own = `get_stock${actionDelimiter}shop_test`;
    const other = `set_stock${actionDelimiter}shop_test`;
    const contexts: Record<string, AgentToolContext> = {
      reader: { agent: makeAgent('reader'), toolDefinitions: [{ name: own }] },
      writer: { agent: makeAgent('writer'), toolDefinitions: [{ name: other }] },
    };
    const { host, loadTools } = setup({ getContext: jest.fn((id) => contexts[id ?? '']) });

    expect((await loadTools([own, other], 'reader')).refused).toEqual(new Set([other]));
    expect(host.load).toHaveBeenLastCalledWith(expect.objectContaining({ toolNames: [own] }));
    expect((await loadTools([own, other], 'writer')).refused).toEqual(new Set([own]));
    expect(host.load).toHaveBeenLastCalledWith(expect.objectContaining({ toolNames: [other] }));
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
