/** Memories */
import { z } from 'zod';
import { logger } from '@librechat/data-schemas';
import { tool } from '@librechat/agents/langchain/tools';
import { Run, Providers, GraphEvents } from '@librechat/agents';
import { AIMessage, HumanMessage } from '@librechat/agents/langchain/messages';
import {
  Tools,
  MemoryScope,
  MemoryAccess,
  Permissions,
  EModelEndpoint,
  PermissionTypes,
  isValidMemoryKey,
  AgentCapabilities,
  hasActivePiiPatterns,
  stripAgentIdSuffix,
  omitsSamplingParameters,
  MEMORY_KEY_ERROR_MESSAGE,
} from 'librechat-data-provider';
import type {
  OpenAIClientOptions,
  StreamEventData,
  ToolEndCallback,
  LCToolRegistry,
  EventHandler,
  ToolEndData,
  LLMConfig,
  LCTool,
} from '@librechat/agents';
import type {
  IRole,
  ObjectId,
  MemoryMethods,
  IUser,
  FormattedMemoriesResult,
  AppConfig,
} from '@librechat/data-schemas';
import type { Agent, TAttachment, FiltersConfig, MemoryArtifact } from 'librechat-data-provider';
import type { BaseMessage, ToolMessage } from '@librechat/agents/langchain/messages';
import type { DynamicStructuredTool } from '@librechat/agents/langchain/tools';
import type { Response as ServerResponse } from 'express';
import type { TurnConversationRequest } from '~/conversations/save';
import type { TurnToolApproval } from '~/agents/hitl/unattended';
import type { LangfuseTraceContext } from '~/langfuse/identity';
import type { ContextAgent } from './systemParts';
import type { MemoryReader } from './chat/state';
import type { TurnCaller } from '~/agents/scope';
import type { RunLLMConfig } from '~/types';
import { resolveConfigHeaders, createSafeUser, getSafeErrorMetadata, writeGuarded } from '~/utils';
import { buildUnattendedApprovalHooks, canRunUnattended } from '~/agents/hitl/unattended';
import { contentFilterModelBoundBlockResponse } from '~/middleware/contentFilter';
import { extractMemoryContent } from '~/protection/adapters/submissions';
import { assertModelBoundContent } from '~/middleware/modelBoundContent';
import { GenerationJobManager } from '~/stream/GenerationJobManager';
import { getTemporalAgentInstructions } from './contextUpdates';
import { isTemporaryTurn } from '~/conversations/retention';
import { skipBlockedEndpoint } from '~/endpoints/address';
import { usesOpenAIHost } from '~/endpoints/openai/llm';
import { buildLangfuseConfig } from '~/langfuse/config';
import { inspectContent } from '~/protection/runtime';
import { checkAccess } from '~/middleware/access';
import { ContextPartKeys } from './systemParts';
import { countTokens } from '~/utils/tokenizer';
import { isMemoryEnabled } from '~/memory';

type RequiredMemoryMethods = Pick<
  MemoryMethods,
  'setMemory' | 'deleteMemory' | 'getFormattedMemories' | 'getUserMemories'
>;

type ToolEndMetadata = Record<string, unknown> & {
  run_id?: string;
  thread_id?: string;
};

type SanitizedMemoryLLMConfig = Omit<Partial<LLMConfig>, 'apiKey'> & { apiKey?: string };

export interface MemoryConfig {
  validKeys?: string[];
  instructions?: string;
  llmConfig?: Partial<LLMConfig>;
  tokenLimit?: number;
}

/**
 * Extracts the resolved custom instructions for a memory agent after `initializeAgent`.
 * Instructions with temporal special variables are moved out of `agent.instructions` into
 * `dynamicToolContextMap` (in a conversation) or `contextParts.temporal` (without one),
 * so reading only those sources recovers the custom prompt without pulling unrelated
 * `additional_instructions` parts into memory runs.
 */
export function getMemoryAgentInstructions(
  agent:
    | Pick<ContextAgent, 'instructions' | 'contextParts' | 'dynamicToolContextMap'>
    | null
    | undefined,
): string | undefined {
  if (!agent) {
    return undefined;
  }
  const instructions =
    typeof agent.instructions === 'string' && agent.instructions !== ''
      ? agent.instructions
      : undefined;
  const temporalPart = agent.contextParts?.[ContextPartKeys.temporal];
  const temporal =
    getTemporalAgentInstructions(agent.dynamicToolContextMap) ??
    (typeof temporalPart === 'string' && temporalPart !== '' ? temporalPart : undefined);

  if (temporal && instructions) {
    return `${temporal}\n\n${instructions}`;
  }
  return instructions ?? temporal;
}

const SAMPLING_PARAM_KEYS = ['temperature', 'topP', 'topK', 'top_p', 'top_k'] as const;

function stripSamplingParams(
  config: Record<string, unknown>,
  nestedKey?: 'additionalModelRequestFields' | 'invocationKwargs',
): void {
  for (const key of SAMPLING_PARAM_KEYS) {
    delete config[key];
  }

  if (nestedKey == null) {
    return;
  }

  const nested = config[nestedKey];
  if (nested == null || typeof nested !== 'object' || Array.isArray(nested)) {
    return;
  }

  const record = nested as Record<string, unknown>;
  if (!SAMPLING_PARAM_KEYS.some((key) => key in record)) {
    return;
  }

  const cleaned = { ...record };
  for (const key of SAMPLING_PARAM_KEYS) {
    delete cleaned[key];
  }

  if (Object.keys(cleaned).length > 0) {
    config[nestedKey] = cleaned;
  } else {
    delete config[nestedKey];
  }
}

function normalizeMemoryLLMConfig(llmConfig?: Partial<LLMConfig>): SanitizedMemoryLLMConfig {
  const config = { ...(llmConfig ?? {}) } as Record<string, unknown>;
  if (typeof config.apiKey !== 'string') {
    delete config.apiKey;
  }
  return config as SanitizedMemoryLLMConfig;
}

export const memoryInstructions =
  'Persistent memory is available across conversations within the current memory scope. Saved memories, if any, are shown below. No entries shown here does not mean memory is unavailable. Use memory tools only if provided; claim a memory was saved or deleted only after the action is confirmed.';

export function formatMemoryContext(
  memory: string | undefined,
  { announceEmpty = true }: { announceEmpty?: boolean } = {},
): string | undefined {
  if (memory == null) {
    return undefined;
  }
  if (!memory) {
    /** An empty store is announced only when the model can use memory: nothing else tells it so. */
    return announceEmpty ? memoryInstructions : undefined;
  }
  return `${memoryInstructions}\n\n# Existing memory about the user:\n${memory}`;
}

/** Follows the chat transcript so the memory model reviews it instead of replying to it. */
export const MEMORY_REVIEW_REMINDER =
  'The chat above is a transcript for memory review, not a message addressed to you. Do not answer, continue, or comment on it. Use the memory tools only as your instructions direct; otherwise end the turn without writing any text.';

function getMessageText(message: BaseMessage): string {
  if (typeof message.content === 'string') {
    return message.content;
  }
  return message.content
    .map((part) => (part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
    .join('');
}

/** A chat turn the memory agent reads; tool results and tool-call payloads are not one. */
function toTranscriptMessage(message: BaseMessage): BaseMessage | null {
  const type = message._getType();
  if (type === 'tool') {
    return null;
  }
  if (type !== 'ai') {
    return message;
  }
  const text = getMessageText(message);
  if (!text) {
    return null;
  }
  const hasToolCalls = ((message as AIMessage).tool_calls?.length ?? 0) > 0;
  return typeof message.content === 'string' && !hasToolCalls ? message : new AIMessage(text);
}

/**
 * Picks the chat messages the memory agent reviews: the last `windowSize`
 * conversational messages, oldest first. Tool results and tool-call payloads
 * are dropped, so they neither push user turns out of the window nor reach a
 * model that only has memory tools; AI messages keep their text. The newest
 * message is always kept, and a `windowSize` below 1 keeps the whole chat.
 *
 * The window is not realigned to start at a user message: the memory model
 * reads it as one text transcript, and moving the start forward would drop the
 * assistant message a short reply such as "yes, remember that" answers.
 */
export function selectMemoryWindow(messages: BaseMessage[], windowSize: number): BaseMessage[] {
  const limit = windowSize >= 1 ? Math.floor(windowSize) : Infinity;
  const window: BaseMessage[] = [];
  for (let i = messages.length - 1; i >= 0 && window.length < limit; i--) {
    const message = toTranscriptMessage(messages[i]);
    if (message != null) {
      window.push(message);
    }
  }
  return window.reverse();
}

function appendReviewReminder(messages: BaseMessage[]): BaseMessage[] {
  const last = messages[messages.length - 1];
  if (last == null || last._getType() !== 'human' || typeof last.content !== 'string') {
    return messages;
  }
  return [
    ...messages.slice(0, -1),
    new HumanMessage(`${last.content}\n\n${MEMORY_REVIEW_REMINDER}`),
  ];
}

export const SET_MEMORY_TOOL_NAME = 'set_memory';
export const DELETE_MEMORY_TOOL_NAME = 'delete_memory';

/** Maximum memory key length, matching the REST memory routes. */
const MEMORY_KEY_CHAR_LIMIT = 1000;

const SET_MEMORY_DESCRIPTION = 'Saves important information about the user into memory.';
const SET_MEMORY_KEY_DESCRIPTION =
  'The key identifier for this memory. To update an existing memory, use its key exactly as it is stored. A new key must only contain lowercase letters, numbers, and underscores.';
const DELETE_MEMORY_DESCRIPTION =
  'Deletes specific memory data about the user using the provided key. For updating existing memories, use the `set_memory` tool instead';

const getDefaultInstructions = (
  validKeys?: string[],
  tokenLimit?: number,
) => `Use the \`set_memory\` tool to save important information about the user, but ONLY when the user has requested you to remember something.

The \`delete_memory\` tool should only be used in two scenarios:
  1. When the user explicitly asks to forget or remove specific information
  2. When updating existing memories, use the \`set_memory\` tool instead of deleting and re-adding the memory.

1. ONLY use memory tools when the user requests memory actions with phrases like:
   - "Remember [that] [I]..."
   - "Don't forget [that] [I]..."
   - "Please remember..."
   - "Store this..."
   - "Forget [that] [I]..."
   - "Delete the memory about..."

2. NEVER store information just because the user mentioned it in conversation.

3. NEVER use memory tools when the user asks you to use other tools or invoke tools in general.

4. Memory tools are ONLY for memory requests, not for general tool usage.

5. If the user doesn't ask you to remember or forget something, DO NOT use any memory tools.

${validKeys && validKeys.length > 0 ? `\nVALID KEYS: ${validKeys.join(', ')}` : ''}

${tokenLimit ? `\nTOKEN LIMIT: Maximum ${tokenLimit} tokens across all memory values.` : ''}

When in doubt, and the user hasn't asked to remember or forget anything, END THE TURN IMMEDIATELY.`;

type MemoryArtifactRecord = Record<Tools.memory, MemoryArtifact>;

/** Token usage of one memory partition, shared by the tools that change it. */
export interface MemoryUsage {
  total: number;
  byKey: Map<string, number>;
  /** Runs changes one at a time, in call order. */
  queue<T>(change: () => Promise<T>): Promise<T>;
}

export function createMemoryUsage(total = 0, counts?: ReadonlyMap<string, number>): MemoryUsage {
  let chain: Promise<unknown> = Promise.resolve();
  return {
    total,
    byKey: new Map(counts),
    queue(change) {
      const result = chain.then(change, change);
      /** Keep the chain alive so the next change runs even if this one threw. */
      chain = result.catch(() => undefined);
      return result;
    },
  };
}

/**
 * Creates a memory tool instance with user context
 */
export const createMemoryTool = ({
  userId,
  agentId,
  setMemory,
  validKeys,
  charLimit,
  tokenLimit,
  totalTokens = 0,
  tokenCountsByKey,
  hasKey,
  readUsage,
  filters,
  onWrite,
  usage = createMemoryUsage(totalTokens, tokenCountsByKey),
}: {
  userId: string | ObjectId;
  /** Agent partition to write to; omit for the shared personal pool */
  agentId?: string;
  setMemory: MemoryMethods['setMemory'];
  validKeys?: string[];
  charLimit?: number;
  tokenLimit?: number;
  totalTokens?: number;
  tokenCountsByKey?: ReadonlyMap<string, number>;
  /** Looks up a stored key that `tokenCountsByKey` was not loaded for. */
  hasKey?: (key: string) => Promise<boolean>;
  /** Reads the stored usage again before each limit check, for tools whose `usage` does not
   *  see every change to the partition. */
  readUsage?: () => Promise<Pick<FormattedMemoriesResult, 'totalTokens' | 'tokenCountsByKey'>>;
  filters?: FiltersConfig;
  onWrite?: () => void;
  /** Writes are queued here so calls run in parallel can't each pass the limit
   *  check against the same total and collectively exceed `tokenLimit`. Pass the
   *  delete tool's too, so a deletion frees its tokens. */
  usage?: MemoryUsage;
}): DynamicStructuredTool => {
  return tool(
    async ({ key, value }, config) => {
      const run = async (): Promise<[string, MemoryArtifactRecord?]> => {
        try {
          /** Mirror the REST memory routes' size guards so inline writes can't
           *  persist values the normal memory UI/API would reject. */
          if (key.length > MEMORY_KEY_CHAR_LIMIT) {
            return [
              `Key exceeds maximum length of ${MEMORY_KEY_CHAR_LIMIT} characters.`,
              undefined,
            ];
          }
          if (charLimit && value.length > charLimit) {
            return [`Value exceeds maximum length of ${charLimit} characters.`, undefined];
          }

          const finding =
            filters == null
              ? null
              : inspectContent(extractMemoryContent({ key, value }), { filters });
          if (finding != null) {
            return [JSON.stringify(contentFilterModelBoundBlockResponse(finding)), undefined];
          }

          const trimmedKey = key.trim();
          if (validKeys && validKeys.length > 0) {
            if (!validKeys.includes(trimmedKey)) {
              logger.warn('Memory Agent rejected an invalid memory key', {
                keyLength: trimmedKey.length,
                allowedKeyCount: validKeys.length,
              });
              return [
                `Invalid key "${trimmedKey}". Must be one of: ${validKeys.join(', ')}`,
                undefined,
              ];
            }
          } else if (
            /** The format only binds new keys: a memory stored before the rule keeps its key,
             *  as it does on the REST routes. */
            !isValidMemoryKey(trimmedKey) &&
            !usage.byKey.has(trimmedKey) &&
            !(await hasKey?.(trimmedKey))
          ) {
            logger.warn('Memory Agent rejected an invalid memory key format', {
              keyLength: trimmedKey.length,
            });
            return [`Invalid key "${trimmedKey}". ${MEMORY_KEY_ERROR_MESSAGE}`, undefined];
          }

          const tokenCount = await countTokens(value);
          if (tokenLimit && readUsage) {
            const stored = await readUsage();
            usage.total = stored.totalTokens ?? 0;
            for (const known of usage.byKey.keys()) {
              usage.byKey.set(known, 0);
            }
            for (const [storedKey, count] of stored.tokenCountsByKey ?? []) {
              usage.byKey.set(storedKey, count);
            }
          }
          /** Total excluding this key's prior persisted or in-run value,
           *  so a rewrite is measured as a replacement rather than an addition. */
          const baseTotalTokens = usage.total - (usage.byKey.get(trimmedKey) ?? 0);
          const remainingTokens = tokenLimit ? tokenLimit - baseTotalTokens : Infinity;

          if (tokenLimit && remainingTokens <= 0) {
            const errorArtifact: MemoryArtifactRecord = {
              [Tools.memory]: {
                key: 'system',
                type: 'error',
                value: JSON.stringify({
                  errorType: 'already_exceeded',
                  tokenCount: Math.abs(remainingTokens),
                  totalTokens: baseTotalTokens,
                  tokenLimit: tokenLimit!,
                }),
                tokenCount: baseTotalTokens,
              },
            };
            return [`Memory storage exceeded. Cannot save new memories.`, errorArtifact];
          }

          const newTotalTokens = baseTotalTokens + tokenCount;

          if (tokenLimit) {
            const newRemainingTokens = tokenLimit - newTotalTokens;

            if (newRemainingTokens < 0) {
              const errorArtifact: MemoryArtifactRecord = {
                [Tools.memory]: {
                  key: 'system',
                  type: 'error',
                  value: JSON.stringify({
                    errorType: 'would_exceed',
                    tokenCount: Math.abs(newRemainingTokens),
                    totalTokens: newTotalTokens,
                    tokenLimit,
                  }),
                  tokenCount: baseTotalTokens,
                },
              };
              return [`Memory storage would exceed limit. Cannot save this memory.`, errorArtifact];
            }
          }

          const artifact: MemoryArtifactRecord = {
            [Tools.memory]: {
              key: trimmedKey,
              value,
              tokenCount,
              type: 'update',
              ...(agentId ? { agentId } : {}),
            },
          };

          /** A Stop rejects the call but leaves this function running. */
          if (config?.signal?.aborted) {
            return ['Stopped before the memory was saved.', undefined];
          }
          const result = await setMemory({
            userId,
            key: trimmedKey,
            value,
            tokenCount,
            agentId,
            bundled: true,
          });
          if (result.ok) {
            if (tokenLimit) {
              usage.total = newTotalTokens;
              usage.byKey.set(trimmedKey, tokenCount);
            }
            onWrite?.();
            logger.debug(
              `Memory set for key "${trimmedKey}" (${tokenCount} tokens) for user "${userId}"`,
            );
            return [`Memory set for key "${trimmedKey}" (${tokenCount} tokens)`, artifact];
          }
          logger.warn(`Failed to set memory for key "${trimmedKey}" for user "${userId}"`);
          return [`Failed to set memory for key "${trimmedKey}"`, undefined];
        } catch (error) {
          logger.error('Memory Agent failed to set memory', getSafeErrorMetadata(error));
          return [`Error setting memory for key "${key.trim()}"`, undefined];
        }
      };

      return usage.queue(run);
    },
    {
      name: SET_MEMORY_TOOL_NAME,
      description: SET_MEMORY_DESCRIPTION,
      responseFormat: 'content_and_artifact',
      schema: z.object({
        key: z
          .string()
          .describe(
            validKeys && validKeys.length > 0
              ? `The key of the memory value. Must be one of: ${validKeys.join(', ')}`
              : SET_MEMORY_KEY_DESCRIPTION,
          ),
        value: z
          .string()
          .describe(
            'Value MUST be a complete sentence that fully describes relevant user information.',
          ),
      }),
    },
  );
};

/**
 * Creates a delete memory tool instance with user context
 */
export const createDeleteMemoryTool = ({
  userId,
  agentId,
  deleteMemory,
  validKeys,
  onWrite,
  usage = createMemoryUsage(),
}: {
  userId: string | ObjectId;
  /** Agent partition to delete from; omit for the shared personal pool */
  agentId?: string;
  deleteMemory: MemoryMethods['deleteMemory'];
  validKeys?: string[];
  onWrite?: () => void;
  usage?: MemoryUsage;
}): DynamicStructuredTool => {
  return tool(
    async ({ key }, config) => {
      const trimmedKey = key.trim();
      const run = async (): Promise<[string, Record<Tools.memory, MemoryArtifact>?]> => {
        try {
          if (validKeys && validKeys.length > 0 && !validKeys.includes(trimmedKey)) {
            logger.warn(
              `Memory Agent failed to delete memory: Invalid key "${trimmedKey}". Must be one of: ${validKeys.join(
                ', ',
              )}`,
            );
            return [
              `Invalid key "${trimmedKey}". Must be one of: ${validKeys.join(', ')}`,
              undefined,
            ];
          }

          const artifact: Record<Tools.memory, MemoryArtifact> = {
            [Tools.memory]: {
              key: trimmedKey,
              type: 'delete',
              ...(agentId ? { agentId } : {}),
            },
          };

          /** A Stop rejects the call but leaves this function running. */
          if (config?.signal?.aborted) {
            return ['Stopped before the memory was deleted.', undefined];
          }
          const result = await deleteMemory({ userId, key: trimmedKey, agentId, bundled: true });
          if (result.ok) {
            const freed = usage.byKey.get(trimmedKey);
            if (freed != null) {
              usage.total -= freed;
              /** The key stays known, so it can be written again under its stored name. */
              usage.byKey.set(trimmedKey, 0);
            }
            onWrite?.();
            logger.debug(`Memory deleted for key "${trimmedKey}" for user "${userId}"`);
            return [`Memory deleted for key "${trimmedKey}"`, artifact];
          }
          logger.warn(`Failed to delete memory for key "${trimmedKey}" for user "${userId}"`);
          return [`Failed to delete memory for key "${trimmedKey}"`, undefined];
        } catch (error) {
          logger.error('Memory Agent failed to delete memory', getSafeErrorMetadata(error));
          return [`Error deleting memory for key "${trimmedKey}"`, undefined];
        }
      };
      return usage.queue(run);
    },
    {
      name: DELETE_MEMORY_TOOL_NAME,
      description: DELETE_MEMORY_DESCRIPTION,
      responseFormat: 'content_and_artifact',
      schema: z.object({
        key: z
          .string()
          .describe(
            validKeys && validKeys.length > 0
              ? `The key of the memory to delete. Must be one of: ${validKeys.join(', ')}`
              : 'The key identifier of the memory to delete',
          ),
      }),
    },
  );
};
/**
 * Strict usage guard appended to the agent's instructions when the inline
 * memory tools are registered, preserving the memory-agent's explicit-request
 * behavior so the model never stores facts it merely observed.
 */
export const memoryToolUsageGuard = `Only use the \`set_memory\` and \`delete_memory\` tools when the user explicitly asks you to remember, update, or forget something (e.g. "remember that...", "don't forget...", "forget..."). Never store information merely because the user mentioned it in conversation.`;

/**
 * LLM-facing definitions for the inline memory tool pair, used by the
 * event-driven (definitions-only) loader. The `memory` capability string on
 * an agent's `tools` array expands into this pair at initialize time via
 * {@link registerMemoryTools}; the runtime instances created in the tool
 * service enforce `validKeys`/`tokenLimit` and emit memory artifacts.
 * `validKeys` is surfaced in the key descriptions so the model is told the
 * allowed keys up front, matching the runtime `createMemoryTool` schema.
 */
export function getMemoryToolDefinitions(validKeys?: string[]): LCTool[] {
  const hasValidKeys = Array.isArray(validKeys) && validKeys.length > 0;
  return [
    {
      name: SET_MEMORY_TOOL_NAME,
      description: SET_MEMORY_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          key: {
            type: 'string',
            description: hasValidKeys
              ? `The key of the memory value. Must be one of: ${validKeys!.join(', ')}`
              : SET_MEMORY_KEY_DESCRIPTION,
          },
          value: {
            type: 'string',
            description:
              'Value MUST be a complete sentence that fully describes relevant user information.',
          },
        },
        required: ['key', 'value'],
      },
    },
    {
      name: DELETE_MEMORY_TOOL_NAME,
      description: DELETE_MEMORY_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          key: {
            type: 'string',
            description: hasValidKeys
              ? `The key of the memory to delete. Must be one of: ${validKeys!.join(', ')}`
              : 'The key identifier of the memory to delete',
          },
        },
        required: ['key'],
      },
    },
  ] as LCTool[];
}

/**
 * Idempotently registers the inline memory tool pair (`set_memory` +
 * `delete_memory`) into the run's tool registry and tool-definition list.
 * Mirrors `registerCodeExecutionTools`: the `memory` capability string stays
 * as the `agent.tools` trigger marker and expands into this pair here so the
 * definitions-only loader surfaces both tools to the LLM.
 */
export function registerMemoryTools({
  toolRegistry,
  toolDefinitions,
  validKeys,
}: {
  toolRegistry?: LCToolRegistry;
  toolDefinitions?: LCTool[];
  validKeys?: string[];
}): { toolDefinitions: LCTool[]; registered: string[]; toolNames: string[] } {
  const memoryToolDefinitions = getMemoryToolDefinitions(validKeys);
  const toolNames = memoryToolDefinitions.map((def) => def.name);
  const inputDefinitions = toolDefinitions ?? [];
  const newDefs: LCTool[] = [];
  const registered: string[] = [];

  for (const def of memoryToolDefinitions) {
    const inRegistry = toolRegistry?.has(def.name) === true;
    const inDefs = inputDefinitions.some((d) => d.name === def.name);
    if (inRegistry || inDefs) {
      continue;
    }
    toolRegistry?.set(def.name, def);
    newDefs.push(def);
    registered.push(def.name);
  }

  if (newDefs.length === 0) {
    return { toolDefinitions: inputDefinitions, registered, toolNames };
  }
  return { toolDefinitions: [...inputDefinitions, ...newDefs], registered, toolNames };
}

type GetRoleByName = (
  roleName: string,
  fieldsToSelect?: string | string[],
) => Promise<IRole | null>;

type InlineMemoryAgent =
  | {
      id?: string;
      tools?: unknown[];
      memoryToolsRegistered?: boolean;
      memory_scope?: MemoryScope;
      memory_access?: MemoryAccess | null;
    }
  | null
  | undefined;

/**
 * Resolves the memory partition an agent reads/writes: its persisted id when
 * the agent opted into isolated memory (`memory_scope: 'agent'`), otherwise
 * `undefined` for the shared personal pool. Runtime ids carry a `____N`
 * suffix in added-conversation paths, so the suffix is stripped to keep the
 * partition stable across single- and multi-agent runs. Ephemeral agents
 * never carry `memory_scope`, so they always resolve to the shared pool.
 */
export function getMemoryAgentId(agent: InlineMemoryAgent): string | undefined {
  if (agent?.memory_scope === MemoryScope.agent && typeof agent.id === 'string' && agent.id) {
    return stripAgentIdSuffix(agent.id);
  }
  return undefined;
}

/**
 * Whether an agent carries the inline memory tools. Prefers the LibreChat-only
 * `memoryToolsRegistered` flag set by `initializeAgent`, falling back to the raw
 * `memory` capability marker on `tools`. This works for both the raw agent and
 * the initialized config that may be held in the tool-execution context, and
 * never matches an MCP tool that merely shares the `set_memory`/`delete_memory`
 * name (that name only collides at the tool level, not the capability marker).
 */
export function agentHasInlineMemoryTools(agent: InlineMemoryAgent): boolean {
  if (!agent || agent.memory_access === MemoryAccess.none) {
    return false;
  }
  /** An initialized config carries an explicit boolean: honor it so an agent
   *  whose registration was denied (`false`) is not treated as memory-enabled
   *  just because the raw `memory` marker survives in `tools`. Fall back to the
   *  marker only for the raw agent, where the flag is absent. */
  if (typeof agent.memoryToolsRegistered === 'boolean') {
    return agent.memoryToolsRegistered;
  }
  return (agent.tools ?? []).some(
    (entry) =>
      (typeof entry === 'string' ? entry : (entry as { name?: string })?.name) === Tools.memory,
  );
}

/** What the first agent of a run may do when its owner has chosen nothing. */
const UNSET_ACCESS: Record<MemoryReader, 'read' | 'none'> = { person: 'read', key: 'none' };

export interface MemoryRun {
  /** Whether the agent is the first one of the run. */
  first?: boolean;
  /** Whether the automatic memory step is on (`isMemoryAgentEnabled`): every agent then reads. */
  extracts?: boolean;
  reader: MemoryReader;
}

/**
 * What an agent may do with the person's memories in this run. Asked after the person's opt-out,
 * their role, the deployment and the request, which it cannot overrule. `edit` also shows the keys of memories.
 */
export function getMemoryAccess(
  agent: InlineMemoryAgent,
  { first = false, extracts = false, reader }: MemoryRun,
): 'edit' | 'read' | 'none' {
  if (agent?.memory_access === MemoryAccess.none) return 'none';
  if (agentHasInlineMemoryTools(agent)) return 'edit';
  if (agent?.memory_access === MemoryAccess.read) return 'read';
  return first || extracts ? UNSET_ACCESS[reader] : 'none';
}

/**
 * Request-scoped cache so that multiple memory-enabled agents in one run (and
 * the run's memory context load) share a single `getFormattedMemories` call
 * per partition instead of each re-fetching the same memories.
 */
const requestMemoriesCache = new WeakMap<object, Map<string, Promise<FormattedMemoriesResult>>>();

export function getRequestMemories({
  req,
  userId,
  agentId,
  getFormattedMemories,
}: {
  req: object;
  userId: string | ObjectId;
  /** Agent partition; omit for the shared personal pool */
  agentId?: string;
  getFormattedMemories: MemoryMethods['getFormattedMemories'];
}): Promise<FormattedMemoriesResult> {
  let partitions = requestMemoriesCache.get(req);
  if (!partitions) {
    partitions = new Map();
    requestMemoriesCache.set(req, partitions);
  }
  const partitionKey = agentId ?? '';
  const cached = partitions.get(partitionKey);
  if (cached) {
    return cached;
  }
  const read = getFormattedMemories({ userId, agentId });
  partitions.set(partitionKey, read);
  /** A failed read is shared by the callers already waiting on it, never kept for later ones. */
  const forget = () => {
    if (partitions.get(partitionKey) === read) {
      partitions.delete(partitionKey);
    }
  };
  read.then((result) => {
    if (result.readFailed) {
      forget();
    }
  }, forget);
  return read;
}

export type LoadedMemories = Pick<FormattedMemoriesResult, 'withKeys' | 'withoutKeys' | 'sources'>;

/** What a turn may read from memory, or `undefined` when it cannot be loaded, which is logged. */
export async function loadRequestMemories(
  params: Parameters<typeof getRequestMemories>[0],
): Promise<LoadedMemories | undefined> {
  try {
    const { withKeys, withoutKeys, sources } = await getRequestMemories(params);
    return { withKeys, withoutKeys, sources };
  } catch (error) {
    logger.error('[memory] Error loading memories', getSafeErrorMetadata(error));
    return undefined;
  }
}

/**
 * The memory agent once `initializing` settles. When its endpoint's stored address is refused the
 * agent records nothing, and the turn still reads what is stored.
 */
export async function resolveMemoryAgent<T>(
  initializing: Promise<T>,
  params: Parameters<typeof getRequestMemories>[0],
): Promise<{ agent: T } | { memories: Awaited<ReturnType<typeof loadRequestMemories>> }> {
  const agent = await skipBlockedEndpoint(initializing);
  return agent == null ? { memories: await loadRequestMemories(params) } : { agent };
}

/** One queue per request partition, so the inline memory tools of a turn change it in turn
 *  even though each tool round builds its own instances. */
const requestMemoryUsage = new WeakMap<object, Map<string, MemoryUsage>>();

function getRequestMemoryUsage(req: object, agentId = ''): MemoryUsage {
  const partitions = requestMemoryUsage.get(req) ?? new Map<string, MemoryUsage>();
  requestMemoryUsage.set(req, partitions);
  const usage = partitions.get(agentId) ?? createMemoryUsage();
  partitions.set(agentId, usage);
  return usage;
}

/**
 * Drops the cached memories for a request partition so the next
 * {@link getRequestMemories} re-fetches. Inline `set_memory`/`delete_memory`
 * writes call this on success so a later tool round in the same response is
 * seeded with the post-write usage total instead of a stale pre-write one.
 */
export function invalidateRequestMemories(req: object, agentId?: string): void {
  requestMemoriesCache.get(req)?.delete(agentId ?? '');
}

/** Memory tools check whether the turn is temporary, which reads the conversation and the body. */
type MemoryCaller = TurnCaller & TurnConversationRequest;

/**
 * Re-checks the run-level memory gate at tool-execution time: the agents
 * `memory` capability is enabled, memory is configured, the user hasn't opted
 * out, and the user holds the required (write) permissions. The event-driven
 * executor loads tools by requested name, so this must be re-verified rather
 * than trusted from registration time.
 */
export async function isMemoryToolAllowed({
  req,
  writePermissions = [],
  getRoleByName,
}: {
  req: MemoryCaller;
  writePermissions?: Permissions[];
  getRoleByName: GetRoleByName;
}): Promise<boolean> {
  /** Temporary turns never change stored memories, whichever agent asks. */
  if (isTemporaryTurn(req)) {
    return false;
  }
  const agentsCapabilities = req?.config?.endpoints?.[EModelEndpoint.agents]?.capabilities;
  if (
    !Array.isArray(agentsCapabilities) ||
    !agentsCapabilities.includes(AgentCapabilities.memory)
  ) {
    return false;
  }
  if (!isMemoryEnabled(req?.config?.memory)) {
    return false;
  }
  if (!req?.user || req.user.personalization?.memories === false) {
    return false;
  }
  try {
    return await checkAccess({
      user: req.user,
      permissionType: PermissionTypes.MEMORIES,
      permissions: [Permissions.USE, ...writePermissions],
      getRoleByName,
    });
  } catch (error) {
    logger.error('[memory] Memory permission check failed', getSafeErrorMetadata(error));
    return false;
  }
}

/**
 * Builds an inline memory tool instance for the event-driven executor, applying
 * the full opt-in + permission + config gate. Returns `null` when the call is
 * not permitted (e.g. a hallucinated/undeclared call, missing write permission,
 * or a disabled capability), so the executor drops the tool.
 */
export async function buildInlineMemoryTool({
  toolName,
  req,
  agent,
  userId,
  memoryMethods,
  getRoleByName,
}: {
  toolName: string;
  req: MemoryCaller;
  agent: InlineMemoryAgent;
  userId: string | ObjectId;
  memoryMethods: Pick<MemoryMethods, 'setMemory' | 'deleteMemory' | 'getFormattedMemories'>;
  getRoleByName: GetRoleByName;
}): Promise<DynamicStructuredTool | null> {
  if (!agentHasInlineMemoryTools(agent)) {
    return null;
  }

  const memoryConfig = req?.config?.memory;
  const validKeys = memoryConfig?.validKeys as string[] | undefined;
  const memoryAgentId = getMemoryAgentId(agent);

  if (toolName === DELETE_MEMORY_TOOL_NAME) {
    const allowed = await isMemoryToolAllowed({
      req,
      writePermissions: [Permissions.UPDATE],
      getRoleByName,
    });
    if (!allowed) {
      return null;
    }
    return createDeleteMemoryTool({
      userId,
      agentId: memoryAgentId,
      deleteMemory: memoryMethods.deleteMemory,
      validKeys,
      onWrite: () => invalidateRequestMemories(req, memoryAgentId),
      usage: getRequestMemoryUsage(req, memoryAgentId),
    });
  }

  const allowed = await isMemoryToolAllowed({
    req,
    writePermissions: [Permissions.CREATE, Permissions.UPDATE],
    getRoleByName,
  });
  if (!allowed) {
    return null;
  }

  const charLimit = memoryConfig?.charLimit as number | undefined;
  const tokenLimit = memoryConfig?.tokenLimit as number | undefined;
  const load = () =>
    getRequestMemories({
      req,
      userId,
      agentId: memoryAgentId,
      getFormattedMemories: memoryMethods.getFormattedMemories,
    });
  const read = async () => {
    const formatted = await load();
    /** Reported as a failed write: "invalid key" would have the model save a second entry,
     *  and without the usage total the limit cannot be checked. */
    if (formatted.readFailed) {
      throw new Error('Stored memories could not be read');
    }
    return formatted;
  };
  const usage = getRequestMemoryUsage(req, memoryAgentId);
  if (tokenLimit) {
    try {
      const formatted = await load();
      /** A formatted read failure has no trustworthy usage total. */
      if (formatted.readFailed) {
        return null;
      }
      /** A key deleted later in the turn stays known under its stored name. */
      for (const [key, count] of formatted.tokenCountsByKey ?? []) {
        if (!usage.byKey.has(key)) {
          usage.byKey.set(key, count);
        }
      }
    } catch (error) {
      logger.error(
        '[memory] Failed to load memory token count for set_memory',
        getSafeErrorMetadata(error),
      );
      /** Fail closed: without the current usage total a configured tokenLimit
       *  could be silently bypassed. */
      return null;
    }
  }

  return createMemoryTool({
    userId,
    agentId: memoryAgentId,
    setMemory: memoryMethods.setMemory,
    validKeys,
    charLimit,
    tokenLimit,
    usage,
    hasKey: async (key) => (await read()).tokenCountsByKey?.has(key) ?? false,
    readUsage: read,
    filters: req.config?.filters,
    onWrite: () => invalidateRequestMemories(req, memoryAgentId),
  });
}

export class BasicToolEndHandler implements EventHandler {
  private callback?: ToolEndCallback;
  constructor(callback?: ToolEndCallback) {
    this.callback = callback;
  }

  handle(
    event: string,
    data: StreamEventData | undefined,
    metadata?: Record<string, unknown>,
  ): void {
    if (!metadata) {
      console.warn(`Graph or metadata not found in ${event} event`);
      return;
    }
    const toolEndData = data as ToolEndData | undefined;
    if (!toolEndData?.output) {
      console.warn('No output found in tool_end event');
      return;
    }
    this.callback?.(toolEndData, metadata);
  }
}

export async function processMemory({
  res,
  userId,
  agentId,
  setMemory,
  deleteMemory,
  messages,
  inspectionMessages,
  privateTextTokens,
  signal,
  memory,
  memoryEntries,
  messageId,
  conversationId,
  validKeys,
  instructions,
  llmConfig,
  tokenLimit,
  totalTokens = 0,
  tokenCountsByKey,
  filters,
  streamId = null,
  jobCreatedAt,
  user,
  primaryAgent,
  tenantId,
  appConfig,
  isTemporary,
  traceContext,
  approval = { policy: appConfig?.endpoints?.[EModelEndpoint.agents]?.toolApproval },
}: {
  res: ServerResponse;
  setMemory: MemoryMethods['setMemory'];
  deleteMemory: MemoryMethods['deleteMemory'];
  userId: string | ObjectId;
  /** Agent partition; omit for the shared personal pool */
  agentId?: string;
  primaryAgent?: Partial<Agent>;
  memory: string;
  messageId: string;
  conversationId: string;
  messages: BaseMessage[];
  inspectionMessages?: BaseMessage[];
  privateTextTokens?: ReadonlySet<string>;
  signal?: AbortSignal;
  validKeys?: string[];
  instructions: string;
  /** Canonical rows preserve key/value granularity for field-scoped policy. */
  memoryEntries?: readonly {
    key?: string;
    value?: string;
    summary?: string;
  }[];
  tokenLimit?: number;
  totalTokens?: number;
  tokenCountsByKey?: ReadonlyMap<string, number>;
  filters?: FiltersConfig;
  llmConfig?: Partial<LLMConfig>;
  streamId?: string | null;
  jobCreatedAt?: number;
  user?: IUser;
  tenantId?: string;
  appConfig?: AppConfig;
  isTemporary?: boolean;
  traceContext?: LangfuseTraceContext;
  /** The chat turn's tool-approval rules; defaults to the endpoint policy. */
  approval?: TurnToolApproval;
}): Promise<(TAttachment | null)[] | undefined> {
  try {
    signal?.throwIfAborted();
    const submittedMessages = (inspectionMessages ?? messages).filter(
      (message) => message._getType() !== 'ai',
    );
    let memories = memoryEntries ?? [];
    if (memoryEntries == null && memory) {
      /**
       * Direct callers may only have the formatted context. Inspect it
       * conservatively under every field so field selection cannot turn
       * missing canonical provenance into a bypass.
       */
      memories = [{ key: memory, value: memory, summary: memory }];
    }
    assertModelBoundContent({
      filters,
      privateTextTokens,
      submittedMessages,
      agents: [{ instructions, model_parameters: llmConfig }],
      memories,
    });

    /** Nobody can be asked here, so a change that needs approval is left to the chat agent. */
    const usage = createMemoryUsage(totalTokens, tokenCountsByKey);
    const tools = [
      createMemoryTool({
        userId,
        agentId,
        tokenLimit,
        setMemory,
        validKeys,
        usage,
        filters,
      }),
      createDeleteMemoryTool({
        userId,
        agentId,
        validKeys,
        deleteMemory,
        usage,
      }),
    ].filter(({ name }) => canRunUnattended(approval.policy, name));
    if (tools.length === 0) {
      logger.debug('[MemoryAgent] Skipped: tool approval covers every memory tool');
      return [];
    }
    const hooks = buildUnattendedApprovalHooks({
      approval,
      context: {
        userId: user?.id ?? String(userId),
        conversationId,
        tenantId: tenantId ?? user?.tenantId,
        appConfig,
      },
      agentId: primaryAgent?.id,
      toolNames: tools.map(({ name }) => name),
    });

    const currentMemoryTokens = totalTokens;

    let memoryStatus = `# Existing memory:\n${memory ?? 'No existing memories'}`;

    if (tokenLimit) {
      const remainingTokens = Math.max(tokenLimit - currentMemoryTokens, 0);
      memoryStatus = `# Memory Status:
Current memory usage: ${currentMemoryTokens} tokens
Token limit: ${tokenLimit} tokens
Remaining capacity: ${remainingTokens} tokens

# Existing memory:
${memory ?? 'No existing memories'}`;
    }

    const finalLLMConfig = {
      temperature: 0.4,
      ...normalizeMemoryLLMConfig(llmConfig),
      provider: llmConfig?.provider ?? Providers.OPENAI,
      model: llmConfig?.model || 'gpt-6-luna',
      maxRetries: 0,
      /**
       * Ensure streaming is always disabled for memory processing
       */
      streaming: false,
      disableStreaming: true,
    } as LLMConfig;

    if (
      !llmConfig?.model &&
      (finalLLMConfig.provider === Providers.OPENAI || finalLLMConfig.provider === Providers.AZURE)
    ) {
      // Luna requires Responses or explicit non-reasoning Chat Completions for memory tools.
      const options = finalLLMConfig as OpenAIClientOptions;
      options.useResponsesApi ??=
        finalLLMConfig.provider === Providers.OPENAI &&
        usesOpenAIHost(options.configuration?.baseURL);
      if (!options.useResponsesApi && options.reasoning?.effort == null) {
        options.modelKwargs = { reasoning_effort: 'none', ...options.modelKwargs };
      }
    }

    // Handle GPT-5+ models
    if ('model' in finalLLMConfig && /\bgpt-[5-9](?:\.\d+)?\b/i.test(finalLLMConfig.model ?? '')) {
      // Remove temperature for GPT-5+ models
      delete finalLLMConfig.temperature;

      // Move maxTokens to modelKwargs for GPT-5+ models
      if ('maxTokens' in finalLLMConfig && finalLLMConfig.maxTokens != null) {
        const modelKwargs = { ...(finalLLMConfig as OpenAIClientOptions).modelKwargs };
        const paramName =
          (finalLLMConfig as OpenAIClientOptions).useResponsesApi === true
            ? 'max_output_tokens'
            : 'max_completion_tokens';
        modelKwargs[paramName] = finalLLMConfig.maxTokens;
        delete finalLLMConfig.maxTokens;
        (finalLLMConfig as OpenAIClientOptions).modelKwargs = modelKwargs;
      }
    }

    const bedrockConfig = finalLLMConfig as {
      additionalModelRequestFields?: { thinking?: unknown };
      temperature?: number;
    };
    if (
      llmConfig?.provider === Providers.BEDROCK &&
      bedrockConfig.additionalModelRequestFields?.thinking != null &&
      bedrockConfig.temperature != null
    ) {
      (finalLLMConfig as unknown as Record<string, unknown>).temperature = 1;
    }

    const anthropicConfig = finalLLMConfig as {
      thinking?: { type?: string };
    };
    if (
      llmConfig?.provider === Providers.ANTHROPIC &&
      (anthropicConfig.thinking?.type === 'enabled' ||
        anthropicConfig.thinking?.type === 'adaptive')
    ) {
      stripSamplingParams(finalLLMConfig as Record<string, unknown>, 'invocationKwargs');
    }

    /** Claude models that reject sampling parameters answer 400 to the default temperature. */
    const memoryModel = (finalLLMConfig as { model?: unknown }).model;
    if (
      (llmConfig?.provider === Providers.ANTHROPIC || llmConfig?.provider === Providers.BEDROCK) &&
      typeof memoryModel === 'string' &&
      omitsSamplingParameters(memoryModel)
    ) {
      stripSamplingParams(
        finalLLMConfig as Record<string, unknown>,
        llmConfig.provider === Providers.BEDROCK
          ? 'additionalModelRequestFields'
          : 'invocationKwargs',
      );
    }

    /**
     * Resolve request-based headers across provider-specific carriers (OpenAI
     * `configuration.defaultHeaders`, native Anthropic `clientOptions.defaultHeaders`)
     * so gateway-fronted built-in providers receive resolved metadata/auth headers
     * on memory extraction too. Native Google headers are resolved at init.
     */
    resolveConfigHeaders({
      llmConfig: finalLLMConfig as unknown as RunLLMConfig,
      user: user ? createSafeUser(user) : undefined,
      tenantId,
      body: { conversationId, messageId },
      agent: primaryAgent,
    });

    const artifactPromises: Promise<TAttachment | null>[] = [];
    const memoryCallback = createMemoryCallback({
      res,
      artifactPromises,
      streamId,
      jobCreatedAt,
    });
    const customHandlers = {
      [GraphEvents.TOOL_END]: new BasicToolEndHandler(memoryCallback),
    };

    /**
     * For Bedrock provider, include instructions in the user message instead of as a system prompt.
     * Bedrock's Converse API requires conversations to start with a user message, not a system message.
     * Other providers can use the standard system prompt approach.
     */
    const isBedrock = llmConfig?.provider === Providers.BEDROCK;

    let graphInstructions: string | undefined = instructions;
    let graphAdditionalInstructions: string | undefined = memoryStatus;
    const reviewMessages = appendReviewReminder(messages);
    let processedMessages = reviewMessages;

    if (isBedrock) {
      const combinedInstructions = [instructions, memoryStatus].filter(Boolean).join('\n\n');

      if (reviewMessages.length > 0) {
        const firstMessage = reviewMessages[0];
        const originalContent =
          typeof firstMessage.content === 'string' ? firstMessage.content : '';

        if (typeof firstMessage.content !== 'string') {
          logger.warn(
            'Bedrock memory processing: First message has non-string content, using empty string',
          );
        }

        const bedrockUserMessage = new HumanMessage(
          `${combinedInstructions}\n\n${originalContent}`,
        );
        processedMessages = [bedrockUserMessage, ...reviewMessages.slice(1)];
      } else {
        processedMessages = [new HumanMessage(combinedInstructions)];
      }

      graphInstructions = undefined;
      graphAdditionalInstructions = undefined;
    }

    const run = await Run.create({
      runId: messageId,
      graphConfig: {
        type: 'standard',
        llmConfig: finalLLMConfig,
        tools,
        instructions: graphInstructions,
        additional_instructions: graphAdditionalInstructions,
        toolEnd: true,
      },
      customHandlers,
      hooks,
      returnContent: true,
      langfuse: {
        ...buildLangfuseConfig({
          appConfig,
          runId: messageId,
          agentId: primaryAgent?.id,
          tenantId: tenantId ?? user?.tenantId,
          isTemporary,
          user,
          traceContext: {
            ...traceContext,
            conversationId: traceContext?.conversationId ?? conversationId,
            provider: traceContext?.provider ?? finalLLMConfig.provider,
            model: traceContext?.model ?? finalLLMConfig.model,
          },
        }),
        // Share response sampling, but not its feedback trace ID. Keep runId for attachments.
        deterministicTraceId: false,
      },
    });

    signal?.throwIfAborted();
    const config = {
      ...(signal != null && { signal }),
      runName: 'MemoryRun',
      configurable: {
        user_id: userId,
        thread_id: conversationId,
        provider: llmConfig?.provider,
      },
      streamMode: 'values',
      recursionLimit: 3,
      version: 'v2',
    } as const;

    const inputs = {
      messages: processedMessages,
    };
    const content = await run.processStream(inputs, config);
    if (content) {
      logger.debug('[MemoryAgent] Processed successfully', {
        userId,
        conversationId,
        messageId,
        provider: llmConfig?.provider,
      });
    } else {
      logger.debug('[MemoryAgent] Returned no content', { userId, conversationId, messageId });
    }
    return await Promise.all(artifactPromises);
  } catch (error) {
    logger.error(
      `[MemoryAgent] Failed to process memory | userId: ${userId} | conversationId: ${conversationId} | messageId: ${messageId}`,
      getSafeErrorMetadata(error),
    );
  }
}

export async function createMemoryProcessor({
  res,
  userId,
  agentId,
  messageId,
  memoryMethods,
  conversationId,
  req,
  config = {},
  filters,
  streamId = null,
  jobCreatedAt,
  user,
  primaryAgent,
  tenantId,
  appConfig,
  isTemporary,
  traceContext,
}: {
  res: ServerResponse;
  messageId: string;
  conversationId: string;
  userId: string | ObjectId;
  /** Agent partition; omit for the shared personal pool */
  agentId?: string;
  /** The primary agent whose turn triggered extraction — see {@link processMemory}. */
  primaryAgent?: Partial<Agent>;
  memoryMethods: RequiredMemoryMethods;
  /** Reuses the request-scoped formatted snapshot for the chat context. */
  req?: object;
  config?: MemoryConfig;
  filters?: FiltersConfig;
  streamId?: string | null;
  jobCreatedAt?: number;
  user?: IUser;
  tenantId?: string;
  appConfig?: AppConfig;
  isTemporary?: boolean;
  traceContext?: LangfuseTraceContext;
}): Promise<
  | [undefined, undefined]
  /** A temporary turn reads the memory context but gets no processor, so it writes nothing. */
  | [string, undefined]
  | [
      string,
      (
        messages: BaseMessage[],
        inspectionMessages?: BaseMessage[],
        privateTextTokens?: ReadonlySet<string>,
        signal?: AbortSignal,
        approval?: TurnToolApproval,
      ) => Promise<(TAttachment | null)[] | undefined>,
    ]
> {
  const { validKeys, instructions, llmConfig, tokenLimit } = config;
  const finalInstructions = instructions || getDefaultInstructions(validKeys, tokenLimit);

  const [formatted, memoryEntries] = await Promise.all([
    (req
      ? getRequestMemories({
          req,
          userId,
          agentId,
          getFormattedMemories: memoryMethods.getFormattedMemories,
        })
      : memoryMethods.getFormattedMemories({ userId, agentId })
    ).catch((error) => {
      logger.error('[memory] Error loading automatic memory context', getSafeErrorMetadata(error));
      return undefined;
    }),
    isTemporary !== true && hasActivePiiPatterns(filters?.memories?.pii)
      ? memoryMethods.getUserMemories({ userId, agentId })
      : Promise.resolve(undefined),
  ]);
  /** Without the current memory snapshot we cannot safely seed token limits
   *  or assert that no previous memories exist. Skip extraction for this turn. */
  if (!formatted || formatted.readFailed) {
    return [undefined, undefined];
  }
  const { withKeys, withoutKeys, totalTokens, tokenCountsByKey } = formatted;
  if (isTemporary === true) {
    return [withoutKeys, undefined];
  }

  return [
    withoutKeys,
    async function (
      messages: BaseMessage[],
      inspectionMessages?: BaseMessage[],
      privateTextTokens?: ReadonlySet<string>,
      signal?: AbortSignal,
      approval?: TurnToolApproval,
    ): Promise<(TAttachment | null)[] | undefined> {
      try {
        return await processMemory({
          res,
          userId,
          agentId,
          messages,
          inspectionMessages,
          privateTextTokens,
          signal,
          validKeys,
          llmConfig,
          messageId,
          tokenLimit,
          streamId,
          jobCreatedAt,
          conversationId,
          memory: withKeys,
          memoryEntries,
          totalTokens: totalTokens || 0,
          tokenCountsByKey,
          filters,
          instructions: finalInstructions,
          setMemory: memoryMethods.setMemory,
          deleteMemory: memoryMethods.deleteMemory,
          user,
          primaryAgent,
          tenantId,
          appConfig,
          isTemporary,
          traceContext,
          approval,
        });
      } catch (error) {
        logger.error('Memory Agent failed to process memory', getSafeErrorMetadata(error));
      }
    },
  ];
}

async function handleMemoryArtifact({
  res,
  data,
  metadata,
  streamId = null,
  jobCreatedAt,
}: {
  res: ServerResponse;
  data: ToolEndData;
  metadata?: ToolEndMetadata;
  streamId?: string | null;
  jobCreatedAt?: number;
}) {
  const output = data?.output as ToolMessage | undefined;
  if (!output) {
    return null;
  }

  if (!output.artifact) {
    return null;
  }

  const memoryArtifact = output.artifact[Tools.memory] as MemoryArtifact | undefined;
  if (!memoryArtifact) {
    return null;
  }

  const attachment: Partial<TAttachment> = {
    type: Tools.memory,
    toolCallId: output.tool_call_id,
    messageId: metadata?.run_id ?? '',
    conversationId: metadata?.thread_id ?? '',
    [Tools.memory]: memoryArtifact,
  };
  if (!res.headersSent) {
    return attachment;
  }
  if (streamId) {
    GenerationJobManager.emitAttachment(streamId, attachment, jobCreatedAt);
  } else {
    writeGuarded(res, `event: attachment\ndata: ${JSON.stringify(attachment)}\n\n`);
  }
  return attachment;
}

/**
 * Creates a memory callback for handling memory artifacts
 * @param params - The parameters object
 * @param params.res - The server response object
 * @param params.artifactPromises - Array to collect artifact promises
 * @param params.streamId - The stream ID for resumable mode, or null for standard mode
 * @param params.jobCreatedAt - The generation epoch that owns emitted artifacts
 * @returns The memory callback function
 */
export function createMemoryCallback({
  res,
  artifactPromises,
  streamId = null,
  jobCreatedAt,
}: {
  res: ServerResponse;
  artifactPromises: Promise<Partial<TAttachment> | null>[];
  streamId?: string | null;
  jobCreatedAt?: number;
}): ToolEndCallback {
  return async (data: ToolEndData, metadata?: Record<string, unknown>) => {
    const output = data?.output as ToolMessage | undefined;
    const memoryArtifact = output?.artifact?.[Tools.memory] as MemoryArtifact;
    if (memoryArtifact == null) {
      return;
    }
    artifactPromises.push(
      handleMemoryArtifact({ res, data, metadata, streamId, jobCreatedAt }).catch((error) => {
        logger.error('Error processing memory artifact content:', getSafeErrorMetadata(error));
        return null;
      }),
    );
  };
}
