import { encodingForModel } from '@librechat/agents';
import type { AllMethods } from '@librechat/data-schemas';
import type { ContextUpdateMessage, DatedAgent, HistoryContextInput } from '../contextUpdates';
import type { TurnContextHolder, TurnContextRequest } from './prepare';
import type { TurnContextPin, TurnContextRecord } from './pin';
import type { RetainedAnswerSource } from '../hitl/answers';
import type { RunInstructions } from '../instructions/run';
import type { MCPAccessSource } from '~/mcp/instructions';
import type { RemoteMemories } from '../remote/memories';
import type { TurnContextMessage } from './anchor';
import type { PromptRow } from '../historyPrompt';
import type { AgentWithTools } from '../context';
import type { TurnCaller } from '../scope';
import { applyTurnContextToAgents, resolveTurnContext, storePendingContextAnchor } from './prepare';
import { createHistoryContextNote, dateTurnMessages } from '../contextUpdates';
import { createChatContext, createResumeContext } from '../chat/context';
import { assertModelBoundContent } from '~/middleware/modelBoundContent';
import { reportLocatorTraversalFailure } from '~/app/metrics';
import { prepareRetainedAnswers } from '../hitl/answers';
import { countFormattedMessageTokens } from '../client';
import { renderHistoryNotes } from '../historyPrompt';
import { updateChatTurnState } from '../chat/state';
import { getMessageFilterPii } from '../policy';

/** A message of the conversation or of this turn, as an API run reads it. */
export interface RunHistoryMessage extends TurnContextMessage, RetainedAnswerSource {
  role: string;
  content: PromptRow['content'];
  createdAt?: ContextUpdateMessage['createdAt'];
  tokenCount?: number;
}

/** An agent whose instructions can state the date of the conversation. */
type RunContextAgent = AgentWithTools & DatedAgent;

export type RunContextDb = Pick<
  AllMethods,
  | 'getRoleByName'
  | 'getMessages'
  | 'getUserMemories'
  | 'getFormattedMemories'
  | 'getConvoContextAnchor'
  | 'setConvoContextAnchor'
  | 'setMessageContextAnchor'
>;

export interface RunContextParams extends Pick<RunInstructions, 'configServers'> {
  req: TurnCaller & TurnContextRequest;
  primary: RunContextAgent;
  /** The other agents that read the conversation. */
  handoffs: Iterable<RunContextAgent>;
  conversationId: string;
  /** The conversation, with the messages of this turn at its end under the ids they will have. */
  messages: readonly RunHistoryMessage[];
  /** How many of `messages` are stored already. */
  stored: number;
  /** Dates the prompt. */
  clock: HistoryContextInput['req'];
  /** What the pause of this run kept, for a run that goes on after one. */
  paused?: { pin?: TurnContextPin };
  memories: Pick<RemoteMemories, 'read' | 'rights' | 'load'>;
  mcpManager: NonNullable<RunInstructions['mcpManager']>;
}

/** The turn context of a run that does not go through web chat's client. */
export interface RunTurnContext extends TurnContextRecord {
  /** What the model reads before the messages of the person, by their place in the history. */
  notes?: ReadonlyMap<number, string>;
  /** The answers of the person, for a turn without a message that could tell them. */
  answers?: string;
  /** Completes the instructions of one agent. */
  complete(agent: AgentWithTools, files?: string): Promise<unknown>;
  /** Call once all agents are complete. */
  finish(): void;
}

/**
 * Plans the context of a run with the functions that web chat uses, so that a conversation reads
 * the same whichever way its next turn comes in. Nothing for a run
 * that goes on after a pause that kept no context.
 */
export async function openRunContext(
  params: RunContextParams,
  { getMCPRegistry, ...db }: RunContextDb & { getMCPRegistry: () => MCPAccessSource },
): Promise<RunTurnContext | undefined> {
  const { req, primary, conversationId, paused, memories, mcpManager, configServers } = params;
  if (paused && !paused.pin) return undefined;
  const { allowed, reader } = await memories.rights();
  /** Read by all that decides what an agent is told: without it a key would pass for the person. */
  updateChatTurnState(req, { reader });

  const handoffs = [...params.handoffs];
  const resolveMCPConfig = async () => configServers ?? {};
  const holder: TurnContextHolder = {};
  const storeAnchor = async () => {
    holder.pendingContextAnchor = await storePendingContextAnchor({
      pending: holder.pendingContextAnchor,
      userId: req.user?.id,
      db,
    });
  };

  if (paused) {
    return {
      pin: paused.pin,
      storeAnchor,
      finish: () => undefined,
      complete: createResumeContext({
        ...db,
        req,
        primary,
        mcpManager,
        getMCPRegistry,
        conversationId,
        resolveMCPConfig,
        target: holder,
        turnContextPin: paused.pin,
        mayRemember: async () => allowed,
        conversationAgents: [primary, ...handoffs],
      }),
    };
  }

  const { stored, clock } = params;
  const messages = dateTurnMessages(params.messages, stored, clock);
  /** A turn may end with an answer or a tool result. One without a message of the person changes
   *  nothing in the prompt: their next message tells what is new. */
  let sent = messages.length - 1;
  while (sent >= stored && messages[sent].role !== 'user') sent--;
  const encoding = encodingForModel(primary.model_parameters?.model || primary.model || '');
  const answers = prepareRetainedAnswers({
    branch: params.messages.slice(0, stored),
    config: req.config?.endpoints?.agents?.askUserQuestion,
    encoding,
  });
  const context = await resolveTurnContext(
    {
      req,
      answers,
      messages,
      ...(sent >= stored && { index: sent }),
      conversationId,
      agent: primary,
      agents: handoffs,
      resolveMCPConfig,
      memories: memories.load(),
      readers: { mcpManager, getMCPRegistry },
      /** A conversation that starts with this turn has nothing to read. */
      db: stored > 0 ? db : {},
    },
    holder,
  );
  if (!context) return undefined;

  const { ledger } = context;
  const history = { req: clock, messages, agents: [primary, ...handoffs], ledger };
  const prompt = messages.map(({ role, content }) => ({ role, content }));
  const note = createHistoryContextNote(history);
  const notes =
    note &&
    renderHistoryNotes({
      ...history,
      note,
      encoding,
      prompt,
      indices: messages.keys(),
      counts: prompt.map(
        (row, i) => messages[i].tokenCount || countFormattedMessageTokens(row, encoding),
      ),
      countTokens: countFormattedMessageTokens,
    });
  const { complete } = createChatContext({
    req,
    mcpManager,
    resolveMCPConfig,
    turnContext: context,
    readMemories: memories.read,
  });
  return {
    notes,
    answers: (await answers).block,
    complete,
    storeAnchor,
    pin: context.pin,
    finish() {
      const texts = { memories: new Set<string>(), files: new Set<string>() };
      applyTurnContextToAgents(context, texts);
      assertModelBoundContent({
        onTraversalFailure: reportLocatorTraversalFailure,
        filters: req.config?.filters,
        legacyPii: getMessageFilterPii(req.config),
        memories: [...texts.memories],
        files: [...texts.files],
      });
    },
  };
}
