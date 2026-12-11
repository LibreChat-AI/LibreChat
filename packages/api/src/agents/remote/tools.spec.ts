import { logger } from '@librechat/data-schemas';
import { ResourceType } from 'librechat-data-provider';
import { createRemoteAgentToolLoader } from './tools';

const agent = {
  agentId: 'agent-one',
  tools: ['search_mcp_catalog'],
  model: 'fixture',
  provider: 'custom',
  tool_options: undefined,
  tool_resources: undefined,
  accessibleMcpServerNames: ['catalog'],
  requestBody: { conversationId: 'conversation' },
  codeExecutionContext: {
    baseUrl: 'https://code.example.com',
    codeSessionKey: 'session',
    executionProfile: 'default' as const,
    statefulSessions: false,
  },
};

describe('createRemoteAgentToolLoader', () => {
  it.each([
    { streamId: null, jobCreatedAt: undefined, unattended: false },
    { streamId: 'background-run', jobCreatedAt: 42, unattended: true },
  ])('passes the host its authorized tool scope (stream $streamId)', async (run) => {
    const signal = new AbortController().signal;
    const result = { tools: [] };
    const load = jest.fn().mockResolvedValue(result);
    const loadTools = createRemoteAgentToolLoader({ ...run, signal }, load);

    await expect(loadTools(agent)).resolves.toBe(result);
    expect(load).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledWith({
      agent: {
        id: agent.agentId,
        model: agent.model,
        tools: agent.tools,
        provider: agent.provider,
        tool_options: undefined,
        repositoryInstructions: undefined,
      },
      agentResourceType: ResourceType.REMOTE_AGENT,
      definitionsOnly: true,
      requestBody: agent.requestBody,
      codeExecutionContext: agent.codeExecutionContext,
      accessibleMcpServerNames: agent.accessibleMcpServerNames,
      signal,
      ...run,
    });
  });

  it('propagates a canceled run without hiding the host error', async () => {
    const controller = new AbortController();
    const reason = new Error('stopped');
    controller.abort(reason);
    const load = jest.fn().mockRejectedValue(reason);
    const loadTools = createRemoteAgentToolLoader(
      { signal: controller.signal, unattended: false },
      load,
    );

    await expect(loadTools(agent)).rejects.toBe(reason);
  });

  it('retains optional-tool fallback and logs only safe error metadata', async () => {
    const error = jest.spyOn(logger, 'error').mockImplementation();
    try {
      const load = jest.fn().mockRejectedValue(new Error('private service response'));
      const loadTools = createRemoteAgentToolLoader(
        { signal: new AbortController().signal, unattended: false },
        load,
      );

      await expect(loadTools(agent)).resolves.toBeNull();
      expect(error).toHaveBeenCalledWith('Error loading tools for agent agent-one', {
        type: 'Error',
      });
    } finally {
      error.mockRestore();
    }
  });
});
