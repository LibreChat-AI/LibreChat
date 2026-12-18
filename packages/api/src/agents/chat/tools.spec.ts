import type { ChatToolsRun, ChatToolsDeps, ChatToolContext } from './tools';
import type { ChatRunFileBindings } from '~/agents/files/binding';
import type { RunFileSession } from '~/agents/files/session';
import type { ToolEndCallbackData } from '~/agents/handlers';
import type { InitializedAgent } from '~/agents/initialize';
import type { TurnScope } from '~/agents/scope';
import { user, config, makeAgent, makeConfig } from './__tests__/helpers/agents';
import { createChatTools } from './tools';

function makeSession(): RunFileSession {
  return {
    activate: jest.fn(),
    prepare: jest.fn(),
    complete: jest.fn(),
    list: jest.fn(),
    capture: jest.fn(),
    withCodeExecution: (_agentId, _context, _signal, execute) => execute(),
    publish: jest.fn(),
    prepareTools: jest.fn(),
    actorFor: jest.fn(),
    close: jest.fn(),
    isActive: () => false,
  };
}

function makeRunFiles(contexts: Map<string, ChatToolContext>) {
  const wrapped = jest.fn(async () => undefined);
  const deliverToolEnd = jest.fn<
    ReturnType<ChatRunFileBindings['deliverToolEnd']>,
    Parameters<ChatRunFileBindings['deliverToolEnd']>
  >(async () => undefined);
  const wrapProvision = jest.fn<
    ReturnType<ChatRunFileBindings['wrapProvision']>,
    Parameters<ChatRunFileBindings['wrapProvision']>
  >(() => wrapped);
  const bindings: ChatRunFileBindings = {
    session: makeSession(),
    getContext: (agentId) => contexts.get(agentId),
    provision: jest.fn(),
    provisionPrepared: jest.fn(),
    deliverToolEnd,
    getCodeExecutionContext: () => undefined,
    wrapProvision,
    wrapToolEnd: (fallback) => fallback,
  };
  return { bindings, wrapped, deliverToolEnd, wrapProvision };
}

const toolEndData: ToolEndCallbackData = {
  output: { name: 'execute_code', tool_call_id: 'call-1', content: 'done' },
};

function setup() {
  const req: TurnScope = { user, config, body: { conversationId: 'convo-1' } };
  const state: {
    body: unknown;
    primary?: InitializedAgent;
    observer?: (data: ToolEndCallbackData) => void;
  } = { body: req.body };
  const provision = jest.fn(async () => undefined);
  const loaded = { loadedTools: [] };
  const run: ChatToolsRun<ChatToolContext> = {
    req,
    signal: new AbortController().signal,
    streamId: 'stream-1',
    conversationId: 'convo-1',
    appConfig: config,
    requestBody: () => state.body,
    primaryConfig: () => {
      if (state.primary == null) {
        throw new Error('primary read before it exists');
      }
      return state.primary;
    },
    codeRouting: () => undefined,
  };
  let runFiles: ReturnType<typeof makeRunFiles> | undefined;
  const deps: ChatToolsDeps<ChatToolContext> = {
    createArtifactToolEnd: () => jest.fn(async () => undefined),
    loadForExecution: jest.fn(async () => loaded),
    enrichLoaded: jest.fn(({ result }) => result),
    getActionObserver: () => state.observer,
    getDetachedActions: () => undefined,
    createProvisionFiles: () => provision,
    persistBackgroundCodeResult: undefined,
    backgroundCompletion: {
      persist: jest.fn(async () => true),
      claim: jest.fn(),
    },
    emitAttachment: jest.fn(),
    emitPtcProgress: jest.fn(),
    skillTools: {},
    primer: {
      getAuthHeaders: jest.fn(async () => ({})),
      digestFile: jest.fn(async () => null),
      recordImport: jest.fn(async () => undefined),
    },
    createRunFiles: ({ contexts }) => {
      runFiles = makeRunFiles(contexts);
      return runFiles.bindings;
    },
    publishTaskActivity: jest.fn(async () => undefined),
  };
  const tools = createChatTools(run, deps);
  const bind = async () => {
    const primary = makeConfig(makeAgent('agent_primary'));
    state.primary = primary;
    const result = await tools.bindRunFiles({ agents: [primary] });
    if (runFiles == null) {
      throw new Error('run files were not created');
    }
    return { result, runFiles };
  };
  return { tools, deps, state, provision, loaded, bind };
}

describe('createChatTools', () => {
  it('loads tools with the request body as it is when the tool runs', async () => {
    const { tools, deps, state, loaded, bind } = setup();
    await bind();
    const replaced = { conversationId: 'convo-1', parentMessageId: 'message-2' };
    state.body = replaced;

    const result = await tools.toolExecuteOptions.loadTools(['web_search'], 'agent_primary');

    expect(deps.loadForExecution).toHaveBeenCalledWith(
      expect.objectContaining({ requestBody: replaced, toolNames: ['web_search'] }),
    );
    expect(deps.enrichLoaded).toHaveBeenCalledWith({ result: loaded, ctx: {} });
    expect(result).toBe(loaded);
  });

  it('records only the primary agent skills, with the primary set after creation', async () => {
    const { tools, bind } = setup();
    await bind();
    const resolve = tools.toolExecuteOptions.onSkillResolved;
    const skill = { id: 'skill-1', name: 'notes', version: 1, contentDigest: 'digest-1' };

    resolve?.(skill, { agentId: 'agent_child' });
    expect(tools.invokedSkillIdentities.size).toBe(0);
    resolve?.(skill, { agentId: 'agent_primary' });
    expect(tools.invokedSkillIdentities.get('skill-1')).toBe(skill);
  });

  it('replaces a caller-supplied code context with the trusted one on tool end', async () => {
    const { tools, bind } = setup();
    const trusted = makeConfig(makeAgent('agent_primary')).codeExecutionContext;
    tools.agentToolContexts.set('agent_primary', { codeExecutionContext: trusted });
    const { runFiles } = await bind();

    await tools.toolEndCallback(toolEndData, {
      agentId: 'agent_primary',
      codeExecutionContext: { baseUrl: 'https://forged.example.test', codeSessionKey: 'forged' },
    });

    const [, , metadata] = runFiles.deliverToolEnd.mock.calls[0];
    expect(metadata.codeExecutionContext).toBe(trusted);
  });

  it('calls the action observer bound after creation, and survives one that throws', async () => {
    const { tools, state, bind } = setup();
    const { runFiles } = await bind();
    const observed: ToolEndCallbackData[] = [];
    state.observer = (data) => observed.push(data);

    await tools.toolEndCallback(toolEndData, {});
    expect(observed).toEqual([toolEndData]);

    state.observer = () => {
      throw new Error('recorder failed');
    };
    await tools.toolEndCallback(toolEndData, {});
    expect(runFiles.deliverToolEnd).toHaveBeenCalledTimes(2);
  });

  it('binds run files into the tool options before any tool runs', async () => {
    const { tools, provision, bind } = setup();
    expect(tools.toolExecuteOptions.provisionFiles).toBe(provision);

    const { result, runFiles } = await bind();

    expect(runFiles.wrapProvision).toHaveBeenCalledWith(provision);
    expect(tools.toolExecuteOptions.provisionFiles).toBe(runFiles.wrapped);
    expect(tools.toolExecuteOptions.runFiles).toBe(runFiles.bindings.session);
    expect(result.runFiles).toBe(runFiles.bindings);
    expect(result.eventChildActivity).toBeNull();
  });
});
