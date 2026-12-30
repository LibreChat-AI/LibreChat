import { formatAgentMessages } from '@librechat/agents';
import { Constants, ContentTypes } from 'librechat-data-provider';
import { ToolMessage } from '@librechat/agents/langchain/messages';
import type { FunctionCallItem, FunctionCallOutputItem } from './types';
import type { StoredResponseMessage } from './persistence';
import type { SubagentBuffer } from '../aggregation';
import {
  selectStoredResponse,
  selectResponseHistory,
  buildResponseInputChain,
  projectResponseMessage,
  projectResponseInputContent,
  resolveResponseContinuation,
} from './persistence';
import { responseForwards, responseInputs, responseSubagents } from './types';
import { buildRunToolSet } from '../tools';

describe('Responses assistant history projection', () => {
  it('distinguishes a completed client handoff from completed, failed and cancelled execution', () => {
    const call = {
      type: 'function_call' as const,
      id: 'fc_client',
      call_id: 'call_client',
      name: 'lookup',
      arguments: '{}',
      status: 'completed' as const,
    };
    const tools = [{ type: 'function' as const, name: 'lookup' }];
    const pending = projectResponseMessage({ status: 'completed', tools, output: [call] });
    expect(pending.content).toEqual([
      {
        type: ContentTypes.TOOL_CALL,
        tool_call: { id: call.call_id, name: call.name, args: '{}', clientToolCall: true },
      },
    ]);
    for (const status of ['failed', 'cancelled'] as const) {
      const terminal = projectResponseMessage({ status, tools, output: [call] });
      expect(terminal.content[0]).toMatchObject({ tool_call: { runStepStatus: status } });
      expect(terminal.content[0]).not.toHaveProperty('tool_call.clientToolCall');
    }
    const completed = projectResponseMessage({
      status: 'completed',
      tools,
      output: [
        call,
        {
          type: 'function_call_output',
          call_id: call.call_id,
          id: 'fco',
          output: '',
          status: 'completed',
        },
      ],
    });
    expect(completed.content[0]).toMatchObject({
      tool_call: { output: '', runStepStatus: 'completed', clientToolCall: true },
    });
  });

  it('stores a call that went through the dispatcher tool as the model made it', () => {
    const args = JSON.stringify({ name: 'lookup', arguments: '{"q":1}' });
    const dispatched = { name: 'lookup', args: '{"q":1}' };
    const ids = { call_id: 'call', status: 'completed' as const };
    const { content } = projectResponseMessage({
      status: 'completed',
      output: [
        { ...ids, type: 'function_call', id: 'fc', name: 'lookup', arguments: '{"q":1}' },
        { ...ids, type: 'function_call_output', id: 'fco', output: 'found' },
      ],
      [responseForwards]: new Map([['call', { args, dispatched }]]),
    });
    expect(content[0]).toMatchObject({
      tool_call: { id: 'call', name: 'call_tool', args, dispatched, output: 'found' },
    });
  });

  it('stores what a tool asked and what the owner answered under its call', () => {
    const inputs = [
      {
        actionId: 'action',
        form: { server: 'calendar', questions: [] },
        answer: { replies: { day: { action: 'accept' as const, content: { day: 'Monday' } } } },
      },
    ];
    const response = {
      status: 'completed' as const,
      output: [
        {
          type: 'function_call' as const,
          id: 'fc',
          call_id: 'call',
          name: 'book',
          arguments: '{}',
          status: 'completed' as const,
        },
        {
          type: 'function_call_output' as const,
          id: 'fco',
          call_id: 'call',
          output: 'booked',
          status: 'completed' as const,
        },
      ],
      [responseInputs]: new Map([['call', inputs]]),
    };
    expect(projectResponseMessage(response).content[0]).toMatchObject({
      tool_call: { id: 'call', inputs },
    });
    expect(JSON.stringify(response)).not.toContain('Monday');

    const below = {
      type: ContentTypes.TOOL_CALL,
      tool_call: { id: 'below', name: 'book', args: '{}', output: 'booked' },
    };
    const delegated = {
      ...response,
      output: [{ ...response.output[0], name: Constants.SUBAGENT }, response.output[1]],
      [responseInputs]: new Map([['below', inputs]]),
      [responseSubagents]: new Map([['call', { contentParts: [below] } as SubagentBuffer]]),
    } as Parameters<typeof projectResponseMessage>[0];
    const [saved] = projectResponseMessage(delegated).content;
    expect(saved).toMatchObject({
      tool_call: { id: 'call', subagent_content: [{ tool_call: { id: 'below', inputs } }] },
    });
    expect(saved).not.toHaveProperty('tool_call.inputs');
    expect(JSON.stringify(delegated)).not.toContain('Monday');
  });

  it('adds lifecycle metadata to stored replay pairs without changing provider input or text', () => {
    const pair = {
      type: ContentTypes.TOOL_CALL,
      tool_call: { id: 'call', name: 'lookup', args: '{}', output: '' },
    } as const;
    const content = [pair];
    expect(projectResponseInputContent(content)).toBe(content);
    expect(
      projectResponseInputContent(content, { responseId: 'resp_parent', callIds: ['call'] }),
    ).toEqual([
      {
        ...pair,
        tool_call: { ...pair.tool_call, clientToolCall: true, runStepStatus: 'completed' },
      },
    ]);
    expect(pair.tool_call).not.toHaveProperty('runStepStatus');
    expect(projectResponseInputContent([{ type: 'text', text: 'hello' }])).toEqual([
      { type: 'text', text: 'hello' },
    ]);
    expect(projectResponseInputContent(content, undefined, { call: 'Connector: Company' })).toEqual(
      [
        {
          ...pair,
          tool_call: { ...pair.tool_call, mcpServerName: 'Connector__Company' },
        },
      ],
    );
    expect(
      projectResponseInputContent(
        content,
        { responseId: 'resp_parent', callIds: ['call'] },
        { call: 'bar' },
      )[0],
    ).not.toHaveProperty('tool_call.mcpServerName');
  });

  it('stamps mcpServerName on projected server MCP calls so chat continuation preserves them', () => {
    const toolName = 'gitlab-get_mcp_server_version_mcp_bar';
    const projected = projectResponseMessage(
      {
        status: 'completed',
        tools: [{ type: 'function', name: 'caller_mcp_bar' }],
        output: [
          {
            type: 'function_call',
            id: 'fc_mcp',
            call_id: 'call_mcp',
            name: toolName,
            arguments: '{}',
            status: 'completed',
          },
          {
            type: 'function_call_output',
            id: 'fco_mcp',
            call_id: 'call_mcp',
            output: '17.0',
            status: 'completed',
          },
          {
            type: 'function_call',
            id: 'fc_client',
            call_id: 'call_client',
            name: 'caller_mcp_bar',
            arguments: '{}',
            status: 'completed',
          },
        ],
      },
      { call_mcp: 'bar', call_client: 'bar' },
    );

    expect(projected.content[0]).toMatchObject({
      type: ContentTypes.TOOL_CALL,
      tool_call: { id: 'call_mcp', name: toolName, mcpServerName: 'bar', output: '17.0' },
    });
    expect(projected.content[1]).not.toHaveProperty('tool_call.mcpServerName');

    const agent = {
      id: 'primary',
      accessibleMcpServerNames: ['bar'],
      toolDefinitions: [{ name: `${Constants.mcp_all}${Constants.mcp_delimiter}bar` }],
    };
    const history = [{ role: 'assistant', content: [projected.content[0]] }];
    const toolSet = buildRunToolSet(agent, null, null, history);
    expect(toolSet.has(toolName)).toBe(true);
    const formatted = formatAgentMessages(history, {}, toolSet);
    expect(formatted.messages.some((message) => message instanceof ToolMessage)).toBe(true);
  });
  it('marks paused output unfinished and explicitly clears that flag on terminal publication', () => {
    expect(projectResponseMessage({ output: [], status: 'in_progress' }).unfinished).toBe(true);
    expect(projectResponseMessage({ output: [], status: 'completed' }).unfinished).toBe(false);
    expect(projectResponseMessage({ output: [] })).not.toHaveProperty('unfinished');
  });
  const call: FunctionCallItem = {
    type: 'function_call',
    id: 'fc_server',
    call_id: 'call-server',
    name: 'lookup',
    arguments: '{"key":"a"}',
    status: 'completed',
  };
  const result: FunctionCallOutputItem = {
    type: 'function_call_output',
    id: 'fco_server',
    call_id: 'call-server',
    output: '{"result":"server-only-result"}',
    status: 'completed',
  };
  const response: Parameters<typeof projectResponseMessage>[0] = {
    output: [
      call,
      result,
      {
        type: 'function_call',
        id: 'fc_client',
        call_id: 'call-client',
        name: 'client_action',
        arguments: '{}',
        status: 'completed',
      },
      {
        type: 'message',
        id: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Done.', annotations: [], logprobs: [] }],
      },
    ],
  };
  it('retains exact server results, not unanswered client calls, in the normal browser message shape', () => {
    const projected = projectResponseMessage(response);
    expect(projected).toEqual({
      text: 'Done.',
      content: [
        {
          type: ContentTypes.TOOL_CALL,
          tool_call: {
            id: 'call-server',
            name: 'lookup',
            args: '{"key":"a"}',
            output: result.output,
            runStepStatus: 'completed',
          },
        },
        { type: ContentTypes.TEXT, text: 'Done.' },
      ],
    });
    expect(JSON.stringify(projected)).not.toContain('client_action');
  });
  it('round-trips stored content into an actual SDK ToolMessage on continuation', () => {
    const projected = projectResponseMessage(response);
    const { messages } = formatAgentMessages(
      [
        { role: 'user', content: 'Look up a key' },
        { role: 'assistant', content: projected.content },
        { role: 'user', content: 'What exactly did the lookup return?' },
      ],
      undefined,
      new Set(['lookup']),
    );
    const toolMessages = messages.filter((message) => message instanceof ToolMessage);
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0].content).toBe('{"result":"server-only-result"}');
  });
  it('marks a returned tool completed even when the response is still in progress', () => {
    const projected = projectResponseMessage({ output: [call, result], status: 'in_progress' });
    expect(projected.unfinished).toBe(true);
    expect(projected.content[0]).toHaveProperty('tool_call.runStepStatus', 'completed');
  });

  it.each([
    ['completed', ''],
    ['completed', 'Error budgets are documented here.'],
    ['failed', 'Error: [lookup] tool call failed: denied'],
    ['failed', 'Error processing tool: unavailable'],
    ['failed', 'Error: invalid input\n Please fix your mistakes.'],
  ])('persists %s for returned output %j without changing it', (runStepStatus, output) => {
    const projected = projectResponseMessage({ output: [call, { ...result, output }] });
    expect(projected.content).toHaveLength(1);
    expect(projected.content[0]).toMatchObject({ tool_call: { output, runStepStatus } });
  });

  it.each(['in_progress', 'incomplete'] as const)(
    'does not mark a %s tool pair completed',
    (status) => {
      for (const output of [
        [{ ...call, status }, result],
        [call, { ...result, status }],
      ]) {
        const projected = projectResponseMessage({ output, status: 'completed' });
        expect(projected.content).toHaveLength(1);
        expect(projected.content[0]).toMatchObject({ tool_call: { output: result.output } });
        expect(projected.content[0]).not.toHaveProperty('tool_call.runStepStatus');
      }
    },
  );
});

describe('Responses persistence references', () => {
  const messages: StoredResponseMessage[] = [
    { messageId: 'u1', parentMessageId: String(Constants.NO_PARENT), isCreatedByUser: true },
    { messageId: 'resp_first', parentMessageId: 'u1', text: 'first answer' },
    { messageId: 'u2', parentMessageId: 'resp_first', isCreatedByUser: true },
    { messageId: 'resp_second', parentMessageId: 'u2', text: 'second answer' },
    { messageId: 'branch-user', parentMessageId: 'resp_first', isCreatedByUser: true },
    { messageId: 'resp_branch', parentMessageId: 'branch-user', text: 'branch answer' },
  ];

  it('gives a new conversation a UI-compatible root parent', async () => {
    const getMessage = jest.fn();
    const result = await resolveResponseContinuation(undefined, 'owner', {
      getMessage,
    });
    expect(result.conversationId).toMatch(/^[a-f0-9-]{36}$/);
    expect(result.parentMessageId).toBe(Constants.NO_PARENT);
    expect(getMessage).not.toHaveBeenCalled();
  });

  it('resolves a returned response ID using an owner-scoped message lookup', async () => {
    const getMessage = jest.fn().mockResolvedValue({
      messageId: 'resp_first',
      conversationId: 'conversation',
      isCreatedByUser: false,
    });
    await expect(
      resolveResponseContinuation('resp_first', 'owner', { getMessage }),
    ).resolves.toEqual({
      conversationId: 'conversation',
      parentMessageId: 'resp_first',
    });
    expect(getMessage).toHaveBeenCalledWith({ user: 'owner', messageId: 'resp_first' });
  });

  it('does not resolve a foreign response into its conversation', async () => {
    const getMessage = jest.fn().mockResolvedValue(null);
    await expect(
      resolveResponseContinuation('resp_foreign', 'owner', { getMessage }),
    ).resolves.toEqual({
      conversationId: 'resp_foreign',
      parentMessageId: Constants.NO_PARENT,
    });
  });

  it('does not accept a user message as a response reference', async () => {
    const getMessage = jest.fn().mockResolvedValue({
      messageId: 'resp_user',
      conversationId: 'conversation',
      isCreatedByUser: true,
    });
    expect(await resolveResponseContinuation('resp_user', 'owner', { getMessage })).toEqual({
      conversationId: 'resp_user',
      parentMessageId: Constants.NO_PARENT,
    });
  });

  it('propagates database failures rather than starting a new conversation', async () => {
    const getMessage = jest.fn().mockRejectedValue(new Error('database unavailable'));
    await expect(
      resolveResponseContinuation('resp_first', 'owner', { getMessage }),
    ).rejects.toThrow('Response storage is unavailable');
  });

  it('links legacy conversation-ID continuation to its last assistant reply', async () => {
    const getMessage = jest.fn().mockResolvedValue(null);
    const continuation = await resolveResponseContinuation('conversation', 'owner', { getMessage });
    expect(continuation.conversationId).toBe('conversation');
    expect(
      buildResponseInputChain([], continuation.parentMessageId, messages).parentMessageId,
    ).toBe('resp_branch');
  });

  it('preserves old null-parent history when a new reply continues an old response', () => {
    const legacy = messages.slice(0, 2).map((message) => ({ ...message, parentMessageId: null }));
    expect(selectResponseHistory([...legacy, ...messages.slice(2, 4)], 'resp_second')).toEqual([
      ...legacy,
      ...messages.slice(2, 4),
    ]);
  });

  it('replays only the selected response ancestry, without subsequent or sibling turns', () => {
    expect(
      selectResponseHistory(messages, 'resp_second').map((message) => message.messageId),
    ).toEqual(['u1', 'resp_first', 'u2', 'resp_second']);
    expect(
      selectResponseHistory(messages, 'resp_first').map((message) => message.messageId),
    ).toEqual(['u1', 'resp_first']);
    expect(
      selectResponseHistory(messages, 'resp_branch').map((message) => message.messageId),
    ).toEqual(['u1', 'resp_first', 'branch-user', 'resp_branch']);
  });

  it('does not load history for an unknown response or user message', () => {
    expect(selectResponseHistory(messages, 'resp_missing')).toEqual([]);
    expect(
      selectResponseHistory([{ messageId: 'resp_user', isCreatedByUser: true }], 'resp_user'),
    ).toEqual([]);
  });

  it('does not treat caller-submitted assistant input as a generated response', () => {
    const imported = { messageId: 'resp_imported', isCreatedByUser: false, isUserSubmitted: true };
    expect(selectResponseHistory([imported], imported.messageId)).toEqual([]);
    expect(selectStoredResponse([imported], imported.messageId)).toEqual([]);
    expect(selectStoredResponse([messages[1], imported], 'legacy-conversation')).toEqual([
      messages[1],
    ]);
  });

  it('detects cyclic or incomplete message ancestry', () => {
    expect(() =>
      selectResponseHistory(
        [{ messageId: 'resp_cycle', parentMessageId: 'resp_cycle' }],
        'resp_cycle',
      ),
    ).toThrow('cycle');
    expect(() =>
      selectResponseHistory(
        [{ messageId: 'resp_broken', parentMessageId: 'missing' }],
        'resp_broken',
      ),
    ).toThrow('incomplete');
  });

  it('retains legacy conversation-ID history and bounds legacy null-parent response history', () => {
    expect(selectResponseHistory(messages, 'legacy-conversation')).toBe(messages);
    const legacy = messages.map((message) => ({ ...message, parentMessageId: null }));
    expect(selectResponseHistory(legacy, 'resp_first')).toEqual(legacy.slice(0, 2));
  });

  it('builds user and assistant parent links without mutating inputs', () => {
    const input = [
      { role: 'user', messageId: 'u1' },
      { role: 'user', messageId: 'u2' },
    ];
    expect(buildResponseInputChain(input, 'resp_previous')).toEqual({
      messages: [
        { role: 'user', messageId: 'u1', parentMessageId: 'resp_previous' },
        { role: 'user', messageId: 'u2', parentMessageId: 'u1' },
      ],
      parentMessageId: 'u2',
    });
    expect(input[0]).not.toHaveProperty('parentMessageId');
  });

  it('assigns missing IDs and preserves submitted roles in the parent chain', () => {
    const chain = buildResponseInputChain(
      [{ role: 'system' }, { role: 'user' }],
      String(Constants.NO_PARENT),
    );
    expect(chain.messages).toHaveLength(2);
    expect(chain.messages.map((message) => message.role)).toEqual(['system', 'user']);
    expect(chain.messages[0].parentMessageId).toBe(Constants.NO_PARENT);
    expect(chain.messages[1].parentMessageId).toBe(chain.messages[0].messageId);
    expect(chain.parentMessageId).toBe(chain.messages[1].messageId);
  });

  it('retrieves exactly the requested response rather than the entire conversation', () => {
    expect(selectStoredResponse(messages, 'resp_first')).toEqual([messages[1]]);
    expect(selectStoredResponse(messages, 'resp_missing')).toEqual([]);
    expect(selectStoredResponse(messages, 'legacy-conversation')).toEqual([messages[5]]);
  });
});
