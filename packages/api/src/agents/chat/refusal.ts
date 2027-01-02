import { Tools } from 'librechat-data-provider';
import { logger } from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import type { TMessage } from 'librechat-data-provider';
import type { ToolExecuteOptions } from '../handlers';
import type { InitializedAgent } from '../initialize';
import type { RunGraph, ReviseRun } from '../loop';
import type { TurnScope } from '../scope';
import { assertModelBoundContent } from '~/middleware/modelBoundContent';
import { contributeContext, ContextPartKeys } from '../systemParts';
import { FilesUnavailableError } from '~/files/provision/callback';
import { readChatTurnState, updateChatTurnState } from './state';
import { ATTACHMENT_ONLY_TEXT } from '~/files/context';
import { getSafeErrorMetadata } from '~/utils/errors';
import { RAG_GUIDELINES } from '~/files/rag/context';
import { getMessageFilterPii } from '../policy';
import { isToolsRefusal } from '../errors';

const UNSEARCHED = 'The files could not be searched. Tell the user so.';
/** Markers for a citation list, which only a tool call brings along. */
const ANCHORS = /^Anchor: \\ue202turn\d+file\d+ .*\n/gm;

/** How long a model is taken at its word, so that one that learns tools gets them again. */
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
  agents: readonly Pick<InitializedAgent, 'id' | 'tools' | 'toolDefinitions'>[],
  { loadTools, provisionFiles }: Pick<ToolExecuteOptions, 'loadTools' | 'provisionFiles'>,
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

  const search = async (query: string, signal?: AbortSignal): Promise<string> => {
    try {
      await provisionFiles?.([Tools.file_search], agent.id, signal).catch((error: unknown) => {
        if (!(error instanceof FilesUnavailableError) || error.noteFor(Tools.file_search)) {
          throw error;
        }
      });
      const { loadedTools } = await loadTools(
        [Tools.file_search],
        agent.id,
        undefined,
        undefined,
        signal,
      );
      const found: unknown = await loadedTools
        .find(({ name }) => name === Tools.file_search)
        ?.invoke({ query }, { signal });
      return typeof found === 'string' ? found.replace(ANCHORS, '') : UNSEARCHED;
    } catch (error) {
      signal?.throwIfAborted();
      logger.error('[file_search] The prompt goes without the files: the search failed', {
        ...getSafeErrorMetadata(error),
      });
      const note =
        error instanceof FilesUnavailableError ? error.noteFor(Tools.file_search) : undefined;
      return note ?? UNSEARCHED;
    }
  };
  updateChatTurnState(scope, { fileSearch: { ...fileSearch, search } });
}

interface PromptSearchRun {
  /** The branch the turn answers, its user message last. */
  rows?: readonly Pick<TMessage, 'text'>[];
  /** What the answer holds so far. */
  content: readonly unknown[];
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
  { rows, content, getModelError, refusals = knownRefusals }: PromptSearchRun,
): ReviseRun | undefined {
  const search = readChatTurnState(req).fileSearch?.search;
  if (search == null) return undefined;

  return async (graph, error) => {
    const [agent] = graph.agents;
    const endpoint = agent.endpoint ?? agent.provider;
    const model = agent.model_parameters?.model ?? agent.model;
    /** Per person, whose own key or address can decide what answers under a name. */
    const key = JSON.stringify([req.user?.id, endpoint, model]);
    if (graph.summarizeOnly === true) return undefined;
    if (error === undefined) {
      if (!refusals.has(key)) return undefined;
    } else {
      if (graph.signal?.aborted || content.length > 0 || !isToolsRefusal(getModelError(error))) {
        return undefined;
      }
      refusals.add(key);
      logger.info('[file_search] The model refuses tools, so its prompt gets the search result', {
        endpoint,
        model,
      });
    }
    const query = rows?.[rows.length - 1]?.text?.trim() || ATTACHMENT_ONLY_TEXT;
    return withoutTools(graph, await search(query, graph.signal), req.config);
  };
}

function withoutTools(graph: RunGraph, found: string, config?: AppConfig): RunGraph {
  const context = `The files of this conversation were searched with the user's message as the query. The search returned:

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
    toolContextMap: undefined,
    dynamicToolContextMap: undefined,
  };
  contributeContext(agent, ContextPartKeys.rag, context);
  return {
    ...graph,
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
