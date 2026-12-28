import { logger } from '@librechat/data-schemas';
import { HumanMessage } from '@librechat/agents/langchain/messages';
import {
  ContentTypes,
  isAgentsEndpoint,
  DEFAULT_MAX_RETAINED_TOOL_COUNT_CHARS,
} from 'librechat-data-provider';
import {
  TitleMethod,
  IMAGE_TOKEN_SAFETY_MARGIN,
  labelContentByAgent,
  getTokenCountForMessage,
  estimateTimedMediaBlockTokens,
  markTokenCounterCacheCompatible,
} from '@librechat/agents';
import type { MessageContentComplex, TokenCounter } from '@librechat/agents';
import type { Agent, PluginNote, TMessage } from 'librechat-data-provider';
import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type { TextPolicy } from '~/protection/private/redact';
import type { KeptSideCallOptions } from './sideCall';
import type { EventTrigger } from './events/turn';
import type { ServerRequest } from '~/types';
import { getSafeErrorMetadata, mergeQuotedText, formatQuotesAsMarkdown } from '~/utils';
import Tokenizer, { getExactCountWork } from '~/utils/tokenizer';
import { cacheTokenCounts } from '~/utils/tokenCountCache';
import { markValues } from '~/protection/private/redact';
import { ATTACHMENT_ONLY_TEXT } from '~/files/context';
import { pdfPages } from '~/files/validation';
import { describeEvent } from './events/turn';

export const omitTitleOptions: Set<string> = new Set([
  'stream',
  'thinking',
  'streaming',
  'clientOptions',
  'thinkingConfig',
  'thinkingBudget',
  'includeThoughts',
  'maxOutputTokens',
  'additionalModelRequestFields',
]);

/**
 * Sanitizes resolved LLM options for conversation title generation: strips
 * streaming/thinking/output-cap fields, preserves Anthropic header carriers,
 * and removes Responses `modelKwargs.text` on structured title calls so
 * `@langchain/openai`'s last-spread `modelKwargs` does not overwrite the
 * `json_schema` `response_format` attached by `withStructuredOutput`. What the configured
 * `titleModelParameters` ask for is passed as `kept` and survives the strip.
 */
export function prepareTitleClientOptions({
  llmConfig,
  configOptions,
  titleMethod,
  kept,
}: {
  llmConfig?: Record<string, unknown> | null;
  configOptions?: Record<string, unknown> | null;
  titleMethod?: string;
  kept?: KeptSideCallOptions;
}): Record<string, unknown> {
  const source: Record<string, unknown> = { ...(llmConfig ?? {}) };
  if (configOptions) {
    source.configuration = configOptions;
  }

  if (source.maxTokens != null) {
    delete source.maxTokens;
  }

  const rawKwargs = source.modelKwargs;
  if (rawKwargs != null && typeof rawKwargs === 'object' && !Array.isArray(rawKwargs)) {
    const kwargs = { ...(rawKwargs as Record<string, unknown>) };
    if (kept?.keepsLength !== true) {
      delete kwargs.max_completion_tokens;
      delete kwargs.max_output_tokens;
    }
    if (source.useResponsesApi === true && titleMethod !== TitleMethod.COMPLETION) {
      delete kwargs.text;
    }
    if (Object.keys(kwargs).length > 0) {
      source.modelKwargs = kwargs;
    } else {
      delete source.modelKwargs;
    }
  }

  const prepared: Record<string, unknown> = Object.fromEntries(
    Object.entries(source).filter(([key]) => !omitTitleOptions.has(key)),
  );

  /** `omitTitleOptions` drops the Anthropic `clientOptions` carrier (thinking,
   *  streaming, etc.), which would also drop its `defaultHeaders`, its transport
   *  and its `authToken` and `fetch` settings; preserve the original
   *  `clientOptions` object so gateway/reverse-proxy metadata still reaches title
   *  requests (the proxy may require it for auth/routing). Restore the SAME object
   *  reference, not a copy: the Vertex `createClient` closure from `getLLMConfig`
   *  closes over this object, so `resolveConfigHeaders` must mutate the very object
   *  the client is built from. */
  if (source.clientOptions != null) {
    prepared.clientOptions = source.clientOptions;
  }

  return Object.assign(prepared, kept?.options);
}

export function payloadParser({
  req,
  endpoint,
}: {
  req: ServerRequest;
  endpoint: string;
}): Record<string, unknown> | undefined {
  if (isAgentsEndpoint(endpoint)) {
    return;
  }
  const modelParameters = req.body?.endpointOption?.model_parameters;
  if (modelParameters == null || req.reasoningOverrideBase == null) {
    return modelParameters;
  }

  const { key, hadValue, value } = req.reasoningOverrideBase;
  const persistedParameters = { ...modelParameters };
  if (hadValue) {
    persistedParameters[key] = value;
  } else {
    delete persistedParameters[key];
  }
  if (req.reasoningOverrideBase.thinkingHadValue === true) {
    persistedParameters.thinking = req.reasoningOverrideBase.thinkingValue;
  } else if (req.reasoningOverrideBase.thinkingHadValue === false) {
    delete persistedParameters.thinking;
  }
  return persistedParameters;
}

/**
 * Anthropic's API consistently reports ~10% more tokens than the local
 * claude tokenizer due to internal message framing and content encoding.
 * Verified empirically across content types via the count_tokens endpoint.
 */
export const CLAUDE_TOKEN_CORRECTION = 1.1;
const TOKENS_PER_MESSAGE = 3;
const PDF_TOKENS_PER_PAGE_CLAUDE = 2000;
const PDF_TOKENS_PER_PAGE_OPENAI = 1500;

type ContentBlock = {
  [pdfPages]?: number;
  type?: string;
  tool_call?: { id?: string; name?: string; args?: string; output?: string };
};

export type FormattedMessageContentPart = {
  type?: string;
  text?: string;
  [key: string]: unknown;
};

export type FormattedMessageWithContent = {
  role?: string;
  content?: string | FormattedMessageContentPart[];
};

/**
 * Substitutes stand-in text for a user turn that carries attachments but has
 * nothing the provider can see: file search and code environment files reach
 * the model out-of-band, so the content stays empty and Anthropic rejects the
 * message outright. Apply after the file-context and quote merges so a turn
 * that already gained inline content is left alone. The stored `message.text`
 * keeps its empty value, so the UI still renders the attachment on its own.
 *
 * Takes the turn's files rather than the message because the current turn does
 * not carry them yet: `BaseClient` assigns `userMessage.files` only after
 * `buildMessages` returns, so callers pass the resolved attachments instead.
 */
export function applyAttachmentOnlyText(
  formattedMessage: FormattedMessageWithContent,
  files?: TMessage['files'] | null,
): void {
  if (formattedMessage.role !== 'user' || !files?.length) {
    return;
  }

  if (formattedMessage.content !== '') {
    return;
  }

  formattedMessage.content = ATTACHMENT_ONLY_TEXT;
}

/**
 * Prepends context text to a formatted message: joined ahead of its string
 * content or first text part, or added as a leading text part when it has
 * neither. Array content is replaced, never edited in place: a formatted copy
 * shares its array with the stored row it came from, so the stored row and
 * every other reader of it stay untouched.
 */
export function prependContextText(
  formattedMessage: FormattedMessageWithContent,
  text: string | null | undefined,
  separator = '\n',
): void {
  if (!text) {
    return;
  }

  if (typeof formattedMessage.content === 'string') {
    formattedMessage.content = `${text}${separator}${formattedMessage.content}`;
    return;
  }

  if (!Array.isArray(formattedMessage.content)) {
    return;
  }

  const index = formattedMessage.content.findIndex(
    (part) => part.type === ContentTypes.TEXT && typeof part.text === 'string',
  );
  if (index < 0) {
    formattedMessage.content = [{ type: ContentTypes.TEXT, text }, ...formattedMessage.content];
    return;
  }
  const textPart = formattedMessage.content[index];
  formattedMessage.content = formattedMessage.content.map((part, position) =>
    position === index ? { ...textPart, text: `${text}${separator}${textPart.text}` } : part,
  );
}

/**
 * Appends context text to a formatted message: joined after its string content or its last
 * text part, or added as a trailing text part when it has neither. Like `prependContextText`,
 * array content is replaced, never edited in place.
 */
function appendContextText(
  formattedMessage: FormattedMessageWithContent,
  text: string,
  separator = '\n\n',
): void {
  const { content } = formattedMessage;
  if (typeof content === 'string') {
    formattedMessage.content = content.length > 0 ? `${content}${separator}${text}` : text;
    return;
  }
  if (!Array.isArray(content)) {
    return;
  }
  let index = -1;
  content.forEach((part, position) => {
    if (part.type === ContentTypes.TEXT && typeof part.text === 'string') index = position;
  });
  if (index < 0) {
    formattedMessage.content = [...content, { type: ContentTypes.TEXT, text }];
    return;
  }
  formattedMessage.content = content.map((part, position) =>
    position === index ? { ...part, text: `${part.text}${separator}${text}` } : part,
  );
}

/** What a message needs from the caller once its own context was added to the model's copy. */
export interface AddedContext {
  /** The model's copy holds more than the stored text: a token count stored from the text
   *  alone undercounts it, so the message is counted again from the model's copy. */
  recount: boolean;
  /** The model's copy holds text the memory agent must not read: the memory payload is built
   *  from separate copies without it. */
  memoryCopy: boolean;
}

const NONE: AddedContext = Object.freeze({ recount: false, memoryCopy: false });
const EVENT: AddedContext = Object.freeze({ recount: true, memoryCopy: true });

/**
 * Appends what an outside event was about to the first message of the turn an event
 * subscription started, after the subscription's prompt, as labelled data (`describeEvent`).
 * Applied to that message on every turn that reads it, as quotes are, so the model keeps the
 * event when the run continues or its owner replies later. The stored text stays the prompt,
 * which is what the conversation shows. Where `policy` says `redact`, private details in the data
 * have a marker, the same one on every turn.
 *
 * Returns what the caller must do about it: count the message again, since a count stored
 * from the text leaves the event out, and give the memory agent copies without it, since
 * outside text must not become a remembered fact about the user. Nothing for any other message.
 */
export function appendEvent(
  formattedMessage: FormattedMessageWithContent,
  trigger?: EventTrigger | null,
  policy: TextPolicy = {},
): AddedContext {
  const block = describeEvent(trigger, (data) => markValues(data, policy));
  if (block == null) {
    return NONE;
  }
  appendContextText(formattedMessage, block);
  return EVENT;
}

/** What plugins told the model along with a message, labelled with their names. */
export function describePluginNotes(notes: readonly PluginNote[]): string {
  return notes.map(({ plugin, text }) => `[Added by the plugin "${plugin}"]\n${text}`).join('\n\n');
}

/**
 * Appends what plugins told the model along with a message, labelled with their names. It is
 * outside text like an event's: the message is counted again and memory gets copies without it.
 */
export function appendPluginNotes(
  formattedMessage: FormattedMessageWithContent,
  notes: readonly PluginNote[],
): AddedContext {
  if (notes.length === 0) {
    return NONE;
  }
  appendContextText(formattedMessage, describePluginNotes(notes));
  return EVENT;
}

export function prependFileContext(
  formattedMessage: FormattedMessageWithContent,
  fileContext?: string | null,
): void {
  prependContextText(formattedMessage, fileContext);
}

/**
 * Prepends quoted excerpts (the "Add to chat" selections persisted on
 * `message.quotes`) to a formatted message's content as Markdown blockquotes.
 * Applied to every user message that carries quotes — current and historical —
 * so the model durably receives the referenced context and the token count
 * stays consistent with what was persisted. The stored `message.text` is left
 * clean; the excerpts live on `message.quotes` for the UI.
 */
export function prependQuotes(
  formattedMessage: FormattedMessageWithContent,
  quotes?: string[] | null,
): void {
  if (quotes == null || quotes.length === 0) {
    return;
  }
  const block = formatQuotesAsMarkdown(quotes);
  if (block.length === 0) {
    return;
  }

  if (typeof formattedMessage.content === 'string') {
    formattedMessage.content = mergeQuotedText(formattedMessage.content, quotes);
    return;
  }

  if (!Array.isArray(formattedMessage.content)) {
    return;
  }

  const textPart = formattedMessage.content.find((part) => part.type === ContentTypes.TEXT);
  if (textPart != null && typeof textPart.text === 'string') {
    textPart.text = mergeQuotedText(textPart.text, quotes);
    return;
  }

  formattedMessage.content.unshift({ type: ContentTypes.TEXT, text: block });
}

function measuredPdfTokens(pages: number, isClaude: boolean): number {
  const perPage = isClaude ? PDF_TOKENS_PER_PAGE_CLAUDE : PDF_TOKENS_PER_PAGE_OPENAI;
  return Math.ceil(pages * perPage * IMAGE_TOKEN_SAFETY_MARGIN);
}

/** Provider-specific file and media estimates are internal to the SDK's message counter.
 * Only charge for the parts here, since the containing message already pays for framing. */
function countPartTokens(
  content: Exclude<HumanMessage['content'], string>,
  countTokens: (text: string) => number,
  encoding: Parameters<typeof Tokenizer.getTokenCount>[1],
): number {
  return (
    getTokenCountForMessage(new HumanMessage({ content }), countTokens, encoding) -
    TOKENS_PER_MESSAGE
  );
}

/**
 * Token counter for formatted messages (plain objects with role/content/name).
 * Batches text parts and attachments for the SDK (including its long-text chunking),
 * then applies Claude correction when applicable.
 */
export function countFormattedMessageTokens(
  message: Partial<Record<string, unknown>>,
  encoding: Parameters<typeof Tokenizer.getTokenCount>[1],
): number {
  const countTokens = (text: string) => Tokenizer.getTokenCount(text, encoding);
  const isClaude = encoding === 'claude';

  let numTokens = TOKENS_PER_MESSAGE;
  let parts: Exclude<HumanMessage['content'], string> | undefined;

  const processValue = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item == null || typeof item !== 'object') {
          continue;
        }
        const block = item as ContentBlock;
        const type = block.type;
        if (typeof type !== 'string') {
          continue;
        }

        if (
          type === ContentTypes.THINK ||
          type === ContentTypes.ERROR ||
          // UI-only progress headers — never model input, never billed output
          type === ContentTypes.ACTIVITY_LABEL
        ) {
          continue;
        }

        if (
          (type === ContentTypes.TEXT && typeof item.text === 'string') ||
          type === ContentTypes.IMAGE_URL ||
          type === ContentTypes.IMAGE_FILE ||
          type === 'image' ||
          type === 'input_image' ||
          type === 'input_file' ||
          type === 'document' ||
          type === 'file' ||
          type === 'media'
        ) {
          const pages = block[pdfPages];
          if (pages != null) {
            numTokens += measuredPdfTokens(pages, isClaude);
          } else {
            (parts ??= []).push(item);
          }
          continue;
        }

        // Keep the duration fallback even for audio and video parts with missing data.
        if (type === ContentTypes.INPUT_AUDIO || type === ContentTypes.VIDEO_URL) {
          numTokens += Math.ceil(estimateTimedMediaBlockTokens(block) * IMAGE_TOKEN_SAFETY_MARGIN);
          continue;
        }

        if (type === ContentTypes.TOOL_CALL && block.tool_call != null) {
          const { name, args, output } = block.tool_call;
          if (typeof name === 'string' && name) {
            numTokens += countTokens(name);
          }
          if (typeof args === 'string' && args) {
            numTokens += countTokens(args);
          }
          if (typeof output === 'string' && output) {
            numTokens += countTokens(output);
          }
          continue;
        }

        const nestedValue = (item as Record<string, unknown>)[type];
        if (nestedValue != null) {
          processValue(nestedValue);
        }
      }
      return;
    }

    if (typeof value === 'string') {
      numTokens += countTokens(value);
    } else if (typeof value === 'number') {
      numTokens += countTokens(value.toString());
    } else if (typeof value === 'boolean') {
      numTokens += countTokens(value.toString());
    }
  };

  for (const [key, value] of Object.entries(message)) {
    processValue(value);
    if (key === 'name') {
      numTokens += 1;
    }
  }

  if (parts) {
    numTokens += countPartTokens(parts, countTokens, encoding);
  }
  return isClaude ? Math.ceil(numTokens * CLAUDE_TOKEN_CORRECTION) : numTokens;
}

/**
 * Exact token count of the tool results a turn retains beyond its last context
 * snapshot.
 *
 * Snapshots are dispatched pre-invoke, so the results of the tools the call they
 * precede requested are never in them; normally the next call's snapshot carries
 * those results as kept-message context, but a run that stops at the tool-call
 * limit makes no next call — the result stays on the response and in no snapshot.
 * `priorToolCallIds` are the calls the last snapshot already saw, so a call whose
 * id is absent from it belongs to that final, unsnapshotted step. The boundary is
 * the call id rather than a content index because completion reshapes the array —
 * skill cards are unshifted onto the front and `hide_sequential_outputs` replaces
 * it with a filtered one — so any index recorded mid-run means something else by
 * the time the turn is saved. A call with no id cannot be placed and is skipped.
 *
 * Only the tool OUTPUT counts. A call's name and arguments are model output,
 * already carried by the snapshot's `completedOutputTokens`, so counting them
 * again would double them. The result-message framing the next turn adds (role,
 * tool_call_id, per-message overhead) is left out as well: the figure is added to
 * exact provider accounting, so it errs low rather than overstating the context.
 * Non-string outputs are skipped, matching {@link countFormattedMessageTokens}.
 *
 * `maxCountChars` bounds the tokenization this turn may cost (one call can request
 * several tools, so the budget spans all their results). It is spent in UTF-8 bytes'
 * worth of merge work ({@link getExactCountWork}), not characters: one long unbroken
 * run costs the square of its byte length, so 200 KB of whitespace from a scraped page or
 * a program's output cannot block the event loop for seconds under a budget sized
 * for prose. `countExact` returns `undefined` for content it cannot count exactly. Either limit withdraws the whole
 * figure: a turn whose gauge is missing the retained result is better than one
 * whose exact figures absorbed a guess. The Claude framing correction is applied,
 * matching the counter that produced the snapshot.
 */
export function countRetainedToolTokens({
  contentParts,
  priorToolCallIds,
  countExact,
  maxCountChars = DEFAULT_MAX_RETAINED_TOOL_COUNT_CHARS,
  isClaude = false,
}: {
  contentParts: ReadonlyArray<unknown> | null | undefined;
  priorToolCallIds: ReadonlySet<string> | null | undefined;
  countExact: (text: string) => number | undefined;
  maxCountChars?: number;
  isClaude?: boolean;
}): number | undefined {
  if (!Array.isArray(contentParts)) {
    return 0;
  }
  let tokens = 0;
  let workCounted = 0;
  for (const candidate of contentParts) {
    const part = candidate as ContentBlock | null | undefined;
    if (part == null || part.type !== ContentTypes.TOOL_CALL) {
      continue;
    }
    const { id, output } = part.tool_call ?? {};
    if (typeof id !== 'string' || id.length === 0 || priorToolCallIds?.has(id) === true) {
      continue;
    }
    if (typeof output !== 'string' || output.length === 0) {
      continue;
    }
    /** Work is never below length, so oversized output is refused before any scan,
     *  and the scan itself stops at the remaining budget. */
    const remaining = maxCountChars - workCounted;
    if (output.length > remaining) {
      return undefined;
    }
    workCounted += getExactCountWork(output, {
      limit: remaining,
      encoding: isClaude ? 'claude' : 'o200k_base',
    });
    if (workCounted > maxCountChars) {
      return undefined;
    }
    const counted = countExact(output);
    if (counted == null) {
      return undefined;
    }
    tokens += counted;
  }
  return isClaude ? Math.ceil(tokens * CLAUDE_TOKEN_CORRECTION) : tokens;
}

/** The tool calls a content array carries, by provider id — the boundary a later
 *  save path measures "retained past this snapshot" against. */
export function collectToolCallIds(
  contentParts: ReadonlyArray<unknown> | null | undefined,
): Set<string> {
  const ids = new Set<string>();
  if (!Array.isArray(contentParts)) {
    return ids;
  }
  for (const candidate of contentParts) {
    const part = candidate as ContentBlock | null | undefined;
    const id = part?.type === ContentTypes.TOOL_CALL ? part.tool_call?.id : undefined;
    if (typeof id === 'string' && id.length > 0) {
      ids.add(id);
    }
  }
  return ids;
}

function createMessageTokenCounter(
  encoding: Parameters<typeof Tokenizer.getTokenCount>[1],
  countTokens: (text: string) => number,
): TokenCounter {
  const isClaude = encoding === 'claude';
  return function (message: BaseMessage): number {
    let count = getTokenCountForMessage(message, countTokens, encoding);
    // The SDK recounts the encoded size with its media margin. Replace only that
    // contribution for PDFs whose page count validation already measured.
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (typeof block !== 'object' || block == null || !(pdfPages in block)) continue;
        const pages = (block as ContentBlock)[pdfPages];
        if (pages != null) {
          count +=
            measuredPdfTokens(pages, isClaude) - countPartTokens([block], countTokens, encoding);
        }
      }
    }
    return isClaude ? Math.ceil(count * CLAUDE_TOKEN_CORRECTION) : count;
  };
}

export async function createCachedTokenCounter(
  encoding: Parameters<typeof Tokenizer.getTokenCount>[1],
  cache?: Parameters<typeof cacheTokenCounts>[1],
): Promise<TokenCounter> {
  const countTokens = await Tokenizer.createBudgetTokenCounter(encoding ?? 'o200k_base', (count) =>
    cacheTokenCounts(count, cache),
  );
  return markTokenCounterCacheCompatible(createMessageTokenCounter(encoding, countTokens));
}

export function logToolError(_graph: unknown, error: unknown, toolId: string): void {
  /**
   * A GraphInterrupt unwinding out of a tool body is the HITL pause working as
   * designed (e.g. `ask_user_question` raising LangGraph `interrupt()`), not a
   * tool failure — logging it as a Tool Error at error level is alarming noise.
   * Name-based check: the class arrives from `@langchain/langgraph` inside
   * `@librechat/agents`, so an instanceof against our own import can miss.
   */
  if ((error as Error | undefined)?.name === 'GraphInterrupt') {
    return;
  }
  logger.error(
    `[api/server/controllers/agents/client.js #chatCompletion] Tool Error "${toolId}"`,
    getSafeErrorMetadata(error),
  );
}

const AGENT_SUFFIX_PATTERN = /____(\d+)$/;

/** Finds the primary agent ID within a set of agent IDs (no suffix or lowest suffix number) */
export function findPrimaryAgentId(agentIds: Set<string>): string | null {
  let primaryAgentId: string | null = null;
  let lowestSuffixIndex = Infinity;

  for (const agentId of agentIds) {
    const suffixMatch = agentId.match(AGENT_SUFFIX_PATTERN);
    if (!suffixMatch) {
      return agentId;
    }
    const suffixIndex = parseInt(suffixMatch[1], 10);
    if (suffixIndex < lowestSuffixIndex) {
      lowestSuffixIndex = suffixIndex;
      primaryAgentId = agentId;
    }
  }

  return primaryAgentId;
}

type ContentPart = TMessage['content'] extends (infer U)[] | undefined ? U : never;

/**
 * Creates a mapMethod for getMessagesForConversation that processes agent content.
 * - Strips agentId/groupId metadata from all content
 * - For parallel agents (addedConvo with groupId): filters each group to its primary agent
 * - For handoffs (agentId without groupId): keeps all content from all agents
 * - For multi-agent: applies agent labels to content
 *
 * The key distinction:
 * - Parallel execution (addedConvo): Parts have both agentId AND groupId
 * - Handoffs: Parts only have agentId, no groupId
 */
export function createMultiAgentMapper(primaryAgent: Agent, agentConfigs?: Map<string, Agent>) {
  const hasMultipleAgents = (primaryAgent.edges?.length ?? 0) > 0 || (agentConfigs?.size ?? 0) > 0;

  let agentNames: Record<string, string> | null = null;
  if (hasMultipleAgents) {
    agentNames = { [primaryAgent.id]: primaryAgent.name || 'Assistant' };
    if (agentConfigs) {
      for (const [agentId, agentConfig] of agentConfigs.entries()) {
        agentNames[agentId] = agentConfig.name || agentConfig.id;
      }
    }
  }

  return (message: TMessage): TMessage => {
    if (message.isCreatedByUser || !Array.isArray(message.content)) {
      return message;
    }

    const hasAgentMetadata = message.content.some(
      (part) =>
        (part as ContentPart & { agentId?: string; groupId?: number })?.agentId ||
        (part as ContentPart & { groupId?: number })?.groupId != null,
    );
    if (!hasAgentMetadata) {
      return message;
    }

    try {
      const groupAgentMap = new Map<number, Set<string>>();

      for (const part of message.content) {
        const p = part as ContentPart & { agentId?: string; groupId?: number };
        const groupId = p?.groupId;
        const agentId = p?.agentId;
        if (groupId != null && agentId) {
          if (!groupAgentMap.has(groupId)) {
            groupAgentMap.set(groupId, new Set());
          }
          groupAgentMap.get(groupId)!.add(agentId);
        }
      }

      const groupPrimaryMap = new Map<number, string>();
      for (const [groupId, agentIds] of groupAgentMap) {
        const primary = findPrimaryAgentId(agentIds);
        if (primary) {
          groupPrimaryMap.set(groupId, primary);
        }
      }

      const filteredContent: ContentPart[] = [];
      const agentIdMap: Record<number, string> = {};

      for (const part of message.content) {
        const p = part as ContentPart & { agentId?: string; groupId?: number };
        const agentId = p?.agentId;
        const groupId = p?.groupId;

        const isParallelPart = groupId != null;
        const groupPrimary = isParallelPart ? groupPrimaryMap.get(groupId) : null;
        const shouldInclude = !isParallelPart || !agentId || agentId === groupPrimary;

        if (shouldInclude) {
          const newIndex = filteredContent.length;
          const { agentId: _a, groupId: _g, ...cleanPart } = p;
          filteredContent.push(cleanPart as ContentPart);
          if (agentId && hasMultipleAgents) {
            agentIdMap[newIndex] = agentId;
          }
        }
      }

      const finalContent =
        Object.keys(agentIdMap).length > 0 && agentNames
          ? labelContentByAgent(filteredContent as MessageContentComplex[], agentIdMap, agentNames)
          : filteredContent;

      return { ...message, content: finalContent as TMessage['content'] };
    } catch (error) {
      logger.error(
        '[AgentClient] Error processing multi-agent message:',
        getSafeErrorMetadata(error),
      );
      return message;
    }
  };
}
