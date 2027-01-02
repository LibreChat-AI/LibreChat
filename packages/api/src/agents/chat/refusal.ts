import { Tools } from 'librechat-data-provider';
import { logger } from '@librechat/data-schemas';
import { HumanMessage } from '@langchain/core/messages';
import {
  GraphEvents,
  executeHooks,
  truncateToolResultContent,
  calculateMaxToolResultChars,
} from '@librechat/agents';
import type { HookInput, EventHandler, HookRegistry, ToolExecuteResult } from '@librechat/agents';
import type { AppConfig } from '@librechat/data-schemas';
import type { TMessage } from 'librechat-data-provider';
import type { GenerationJobManager } from '~/stream/GenerationJobManager';
import type { RunGraph, RunLoop, RunRevision } from '../loop';
import type { ToolExecuteOptions } from '../handlers';
import type { InitializedAgent } from '../initialize';
import type { TurnScope } from '../scope';
import { assertModelBoundContent } from '~/middleware/modelBoundContent';
import { readChatTurnState, updateChatTurnState } from './state';
import { createToolExecuteHandler } from '../handlers';
import { ATTACHMENT_ONLY_TEXT } from '~/files/context';
import { RAG_GUIDELINES } from '~/files/rag/context';
import { getMessageFilterPii } from '../policy';
import { isToolsRefusal } from '../errors';

const UNSEARCHED = 'The files could not be searched. Tell the user so.';
/** Markers for a citation list, which only a tool call brings along. */
const ANCHORS = /^Anchor: \\ue202turn\d+file\d+ .*\n/gm;

/**
 * How long a model is taken at its word, so that one that learns tools gets them again. No setting:
 * the person gets the same search either way, a restart clears it, and an entry that falls out
 * costs one refused request.
 */
const REFUSAL_MS = 60 * 60 * 1000;
const MAX_REFUSALS = 1000;

interface Refusals {
  has: (key: string) => boolean;
  add: (key: string) => void;
}

/** The models that refused tools. Each process learns it for itself, at one free request. */
export function createRefusals(now: () => number = Date.now): Refusals {
  const expiries = new Map<string, number>();
  return {
    has: (key) => (expiries.get(key) ?? 0) > now(),
    add(key) {
      expiries.delete(key);
      expiries.set(key, now() + REFUSAL_MS);
      const [oldest] = expiries.keys();
      if (expiries.size > MAX_REFUSALS) expiries.delete(oldest);
    },
  };
}

const knownRefusals = createRefusals();

/**
 * Lets a direct chat search its files itself, should its model refuse tools. Only where File
 * Search is the one tool: without others that were chosen, the answer would not be what was asked.
 */
export function preparePromptSearch(
  scope: TurnScope,
  agents: readonly Pick<InitializedAgent, 'tools' | 'toolDefinitions'>[],
  options: ToolExecuteOptions,
): void {
  const { fileSearch } = readChatTurnState(scope);
  const [agent] = agents;
  const names = [...(agent.toolDefinitions ?? []), ...(agent.tools ?? [])].map(({ name }) => name);
  if (
    fileSearch == null ||
    agents.length > 1 ||
    names.length === 0 ||
    names.some((name) => name !== Tools.file_search) ||
    scope.config.config?.outputProtection != null
  ) {
    return;
  }
  /** No callback: it would show the sources of a tool call that the answer does not have. */
  const handler = createToolExecuteHandler({ ...options, toolEndCallback: undefined });
  updateChatTurnState(scope, { fileSearch: { ...fileSearch, handler } });
}

/**
 * Makes the call of File Search that the model cannot make, under the hooks of its run and through
 * the handler of its tools. Undefined where the model's own call would not simply run: nobody can
 * be asked between two runs.
 */
async function callSearch(
  handler: EventHandler,
  hooks: HookRegistry,
  query: string,
  { agents: [agent], runId, conversationId: threadId, signal }: RunGraph,
): Promise<string | undefined> {
  const name = Tools.file_search;
  const id = `${name}-${runId}`;
  const args = { query };
  const run = { runId: runId ?? '', threadId, executingAgentId: agent.id };
  const call = { ...run, toolName: name, toolUseId: id };
  const ask = (input: HookInput) =>
    executeHooks({ input, registry: hooks, sessionId: runId, matchQuery: name, signal });
  const before = await ask({ ...call, hook_event_name: 'PreToolUse', toolInput: args });
  if (
    (before.decision ?? 'allow') !== 'allow' ||
    before.hasHookFailures === true ||
    before.preventContinuation === true
  ) {
    logger.info('[file_search] No search for a model that refuses tools: a call may not just run');
    return undefined;
  }

  const toolInput = before.updatedInput ?? args;
  const [result] = await new Promise<ToolExecuteResult[]>((resolve, reject) => {
    void handler.handle(GraphEvents.ON_TOOL_EXECUTE, {
      signal,
      resolve,
      reject,
      agentId: agent.id,
      toolCalls: [{ id, name, args: toolInput }],
      metadata: { run_id: runId, thread_id: threadId },
    });
  }).catch((): ToolExecuteResult[] => []);
  if (result?.status !== 'success') {
    return [UNSEARCHED, result?.errorMessage].filter(Boolean).join('\n');
  }

  const ended = { hook_event_name: 'PostToolUse' as const, toolOutput: result.content };
  const after = await ask({ ...call, ...ended, toolInput });
  if (after.preventContinuation === true) return undefined;
  const output = after.updatedOutput ?? result.content;
  const found = truncateToolResultContent(
    typeof output === 'string' ? output : JSON.stringify(output),
    agent.maxToolResultChars ?? calculateMaxToolResultChars(agent.maxContextTokens),
  ).replace(ANCHORS, '');
  return [found, ...before.additionalContexts, ...after.additionalContexts].join('\n\n');
}

interface PromptSearchRun {
  /** The chat's client, which goes on with the run that answers. */
  client: {
    run?: RunLoop['run'] | null;
    /** What the answer holds so far. */
    contentParts: readonly unknown[];
    /** The branch the turn answers, its user message last. */
    branchRows?: readonly Pick<TMessage, 'text'>[];
    jobCreatedAt?: number;
  };
  jobs: Pick<typeof GenerationJobManager, 'setGraph'>;
  /** The error of a model call that `error` comes from, if it comes from one. */
  getModelError: (error: unknown) => unknown;
  refusals?: Refusals;
}

/**
 * The run of a direct chat whose model refuses tools: the same one without the tool, and with what
 * a search for the person's message finds in the prompt. Undefined for a turn that has no such run.
 */
export function createPromptSearch(
  req: { user?: { id?: string }; config?: AppConfig },
  { jobs, client, getModelError, refusals = knownRefusals }: PromptSearchRun,
): RunRevision | undefined {
  const { streamId, fileSearch } = readChatTurnState(req);
  const handler = fileSearch?.handler;
  if (handler == null) return undefined;
  let search: Promise<string | undefined> | undefined;

  return {
    async revise(graph, hooks, error) {
      const [agent] = graph.agents;
      const endpoint = agent.endpoint ?? agent.provider;
      const model = agent.model_parameters?.model ?? agent.model;
      /** Per person, whose own key or address can decide what answers under a name. */
      const key = JSON.stringify([req.user?.id, endpoint, model]);
      if (graph.summarizeOnly === true || hooks == null) return undefined;
      if (error === undefined) {
        if (!refusals.has(key)) return undefined;
      } else {
        if (client.contentParts.length > 0 || !isToolsRefusal(getModelError(error))) {
          return undefined;
        }
        refusals.add(key);
        logger.info('[file_search] The model refuses tools', { endpoint, model });
      }
      const query = client.branchRows?.[client.branchRows.length - 1]?.text?.trim();
      search ??= callSearch(handler, hooks, query || ATTACHMENT_ONLY_TEXT, graph);
      const found = await search;
      return found === undefined ? undefined : withoutTools(graph, found, req.config);
    },
    follow(run) {
      client.run = run;
      if (streamId && run.Graph) jobs.setGraph(streamId, run.Graph, client.jobCreatedAt);
    },
  };
}

/** The start of the chat still names the tool, and stays as it is for the turn that can use it. */
function withoutTools(graph: RunGraph, found: string, config?: AppConfig): RunGraph | undefined {
  const context = `You have no tools here, also where this conversation names some. Its files were searched for you, with the user's message as the query. The search returned:

<context>
${found}
</context>

${RAG_GUIDELINES}`;
  assertModelBoundContent({
    files: [context],
    filters: config?.filters,
    legacyPii: getMessageFilterPii(config),
  });
  const agent = {
    ...graph.agents[0],
    tools: [],
    toolDefinitions: [],
    toolRegistry: undefined,
    toolDispatch: undefined,
    liveTools: undefined,
    toolContextMap: undefined,
    dynamicToolContextMap: undefined,
  };
  /** At the start of the prompt, each new result would have the model read the whole chat again. */
  const messages = [...(graph.messages ?? [])];
  let at = messages.length - 1;
  while (at >= 0 && messages[at].getType() !== 'human') at--;
  if (at < 0) return undefined;
  const { id, name, content, additional_kwargs } = messages[at];
  messages[at] = new HumanMessage({
    id,
    name,
    additional_kwargs,
    content:
      typeof content === 'string'
        ? `${context}\n\n${content}`
        : [{ type: 'text', text: context }, ...content],
  });
  const counts = graph.indexTokenCountMap;
  const added = graph.tokenCounter?.(new HumanMessage(context)) ?? 0;
  return {
    ...graph,
    messages,
    indexTokenCountMap: { ...counts, [at]: (counts?.[at] ?? 0) + added },
    agents: [agent],
    /** Nothing can pause a run without tools, and the ones a run adds by itself would be refused. */
    hitlCapable: false,
    watch: undefined,
    runFiles: undefined,
    sessionSend: undefined,
    sessionReads: undefined,
    sessionStart: undefined,
    subagentTasks: undefined,
  };
}
