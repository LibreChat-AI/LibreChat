import { callerMay } from 'librechat-data-provider';
import { formatAgentMessages as defaultFormatAgentMessages } from '@librechat/agents';
import type { FiltersConfig, MessageFilterConfig } from 'librechat-data-provider';
import type { CompactionSemanticIndex } from '@librechat/agents';
import type { PluginNote } from 'librechat-data-provider';
import type { Logger } from 'winston';
import type { AgentContentInput, FileContentInput } from '~/protection/adapters/submissions';
import type { InjectSkillPrimesParams, SkillInstructionLocationAgent } from '../skills';
import type { ContextUpdateMessage, HistoryContextInput } from '../contextUpdates';
import type { FormatTranscriptDeps, TranscriptAgent } from '../transcript';
import type { LocatorTraversalReporter } from '~/protection/diagnostics';
import type { MCPLookupUser, ParsedServerConfig } from '~/mcp/types';
import type { WebMessageExtras } from '../responses/foreground';
import type { SignedRow } from '~/endpoints/google/signatures';
import type { buildAgentScopedContext } from '../attachments';
import type { InternalMessage } from '../responses/service';
import type { RunInstructions } from '../instructions/run';
import type { RunTurnContext } from '../turnContext/run';
import type { InputItem } from '../responses/types';
import type { WebHistoryHost } from './webHistory';
import type { ChatMessage } from '../openai/types';
import type { MCPManager } from '~/mcp/MCPManager';
import type { ServerRequest } from '~/types/http';
import type { FileInputHost } from './documents';
import type { AgentWithTools } from '../context';
import type { RunToolSetConfig } from '../tools';
import {
  getGoogleHistoryFormatOptions,
  restoreGoogleThoughtSignatures,
} from '~/endpoints/google/signatures';
import {
  convertMessages as defaultConvertMessages,
  mergeLeadingSystemMessages,
} from '../openai/service';
import { assertModelBoundContent as defaultAssertModelBoundContent } from '~/middleware/modelBoundContent';
import { collectModelBoundAgentFiles as defaultCollectModelBoundAgentFiles } from '../hitl/inspection';
import { reportLocatorTraversalFailure as defaultReportLocatorTraversalFailure } from '~/app/metrics';
import { stripActivityLabelParts as defaultStripActivityLabelParts } from '../activityLabels/wiring';
import { formatResponseMessages as defaultFormatResponseMessages } from '../responses/continuation';
import { stripUnresolvedToolCallParts as defaultStripUnresolvedToolCallParts } from '../truncation';
import { stripUnusableSummaryParts as defaultStripUnusableSummaryParts } from '../compaction';
import { createHistoryContextNote, dateTurnMessages, getTurnSentAt } from '../contextUpdates';
import { addYouTubeVideos, getYouTubeVideoParts } from '~/endpoints/google/youtube';
import { collectLoadedAgents, completeInstructions } from '../instructions/run';
import { fitRemotePages, resolveRemoteInputFiles } from './documents';
import { appendPluginNotes, prependContextText } from '../client';
import { hasResponseReasoning } from '../responses/reasoning';
import { replayChatToolHistory } from '../openai/toolHistory';
import { dedupeDocumentNames } from '~/files/encode/document';
import { prepareStoredResponseFileTurn } from './fileReplay';
import { collectSemanticIntentToolNames } from '../intent';
import { shouldReplayReasoningContent } from '../run';
import { restoreWebMessages } from './webHistory';
import { formatTranscript } from '../transcript';
import { readAgentFiles } from '../attachments';

type ModelBoundFilesAgent = Parameters<typeof defaultCollectModelBoundAgentFiles>[0][number];
type FileAgents = Parameters<typeof readAgentFiles>[0];
type FormatAgentMessagesPayload = Parameters<typeof defaultFormatAgentMessages>[0];

export interface RemotePromptAgent extends SkillInstructionLocationAgent {
  id: string;
  allow_caller_instructions?: boolean | null;
  endpoint?: string | null;
  provider?: string | null;
  model?: string | null;
  model_parameters?: { model?: string | null };
  tools?: unknown;
  includeReasoningHistory?: boolean | null;
  semanticIntentToolNames?: readonly string[];
  semanticIntentBlockedToolNames?: readonly string[];
  instructions?: string | null;
  additional_instructions?: string | null;
  manualSkillPrimes?: InjectSkillPrimesParams['manualSkillPrimes'];
  alwaysApplySkillPrimes?: InjectSkillPrimesParams['alwaysApplySkillPrimes'];
  attachments?: readonly (FileContentInput | null | undefined)[];
  requestAttachments?: readonly (FileContentInput | null | undefined)[];
  agentContextAttachments?: readonly (FileContentInput | null | undefined)[];
  dynamicToolContextMap?: Record<string, unknown>;
  subagentAgentConfigs?: readonly RemotePromptAgent[] | ReadonlyMap<string, RemotePromptAgent>;
  subagentGraphConfigs?: Array<{ memberConfigs: RemotePromptAgent[] }>;
}

export interface OpenAIRunContextParams {
  runAgents: readonly RemotePromptAgent[];
  req: ServerRequest;
  readMemories: RunInstructions['readMemories'];
  mcpManager: MCPManager;
  configServers?: Record<string, ParsedServerConfig>;
  user?: MCPLookupUser;
  logger?: Logger;
  /** The planned context of a turn whose conversation is stored. */
  turnContext?: RunTurnContext;
}

export interface OpenAIRunContextDeps {
  buildAgentScopedContext?: typeof buildAgentScopedContext;
  applyContextToAgent?: RunInstructions['applyContext'];
}

export interface PrepareOpenAIRunPromptParams {
  onSkillPrimed?: InjectSkillPrimesParams['onSkillPrimed'];
  messages: ChatMessage[];
  primaryConfig: RemotePromptAgent;
  handoffAgents: Iterable<RemotePromptAgent>;
  /** Whether a model of the run wants the reasoning before earlier tool calls back. */
  replaysReasoning?: boolean;
  /** What plugins tell the model along with the person's newest message. */
  pluginContext?: readonly PluginNote[];
  appConfig?: PrepareResponseRunPromptParams['appConfig'];
  logger?: Pick<Logger, 'warn'>;
}

export interface PrepareOpenAIRunPromptDeps
  extends FormatTranscriptDeps,
    Pick<VideoPolicy, 'assertModelBoundContent'> {
  convertMessages?: typeof defaultConvertMessages;
  formatAgentMessages?: typeof defaultFormatAgentMessages;
  stripActivityLabelParts?: typeof defaultStripActivityLabelParts;
  stripUnresolvedToolCallParts?: typeof defaultStripUnresolvedToolCallParts;
}

export interface PreparedOpenAIRunPrompt {
  formattedMessages: ReturnType<typeof defaultFormatAgentMessages>['messages'];
  initialSummary: ReturnType<typeof defaultFormatAgentMessages>['summary'];
  indexTokenCountMap: ReturnType<typeof defaultFormatAgentMessages>['indexTokenCountMap'];
  applyContext: (params: OpenAIRunContextParams, deps?: OpenAIRunContextDeps) => Promise<void>;
  /** Whether the model gets a YouTube video, which Google may refuse without a reason. */
  hasVideo: boolean;
}

/**
 * Completes the instructions of a remote run's loaded agents: with the text of each one's own files,
 * read as web chat reads them, and what each one is told about the person.
 */
export async function applyRemoteAgentContext(
  contextParams: OpenAIRunContextParams,
  contextDeps: OpenAIRunContextDeps = {},
): Promise<void> {
  const contextAgents = collectLoadedAgents(contextParams.runAgents);
  /** API-only: a caller sends its files inside the messages, which are admitted apart, so no
   *  file of the turn is read beside an agent's own. */
  const agentScopedContext = await readAgentFiles(contextAgents as unknown as FileAgents, {
    scope: { req: contextParams.req, agent: contextParams.runAgents[0] },
    read: contextDeps.buildAgentScopedContext,
  });

  const { turnContext } = contextParams;
  await Promise.all(
    contextAgents.map((runAgent) => {
      const agent = runAgent as unknown as AgentWithTools;
      const files = agentScopedContext.get(runAgent.id);
      return turnContext
        ? turnContext.complete(agent, files)
        : completeInstructions(agent, files, {
            applyContext: contextDeps.applyContextToAgent,
            user: contextParams.user,
            logger: contextParams.logger,
            mcpManager: contextParams.mcpManager,
            configServers: contextParams.configServers,
            readMemories: contextParams.readMemories,
          });
    }),
  );
  turnContext?.finish();
}

/** An agent that takes no instructions of a caller reads their system messages as messages of the
 *  person, in the same place. */
function readAsPerson<T extends { role: string }>(message: T): T {
  return ['system', 'developer'].includes(message.role) ? { ...message, role: 'user' } : message;
}

/** The messages that all agents of a run read. The leading system messages went to the agents that
 *  allow them; a later one ranks as an instruction only if every agent takes those of a caller. */
function shareMessages<T extends { role: string; content?: unknown }>(
  messages: T[],
  agents: readonly RemotePromptAgent[],
): T[] {
  const { messages: shared } = mergeLeadingSystemMessages(messages);
  return agents.every((agent) => callerMay(agent, 'instructions'))
    ? shared
    : shared.map(readAsPerson);
}

/** What the person wrote in a message, without the files that came with it. */
export function readTypedText(content: unknown): string {
  if (!Array.isArray(content)) {
    return typeof content === 'string' ? content : '';
  }
  return content
    .flatMap((part) => (part?.type === 'text' && typeof part.text === 'string' ? [part.text] : []))
    .join('\n');
}

export function findPersonIndex(messages: readonly { role: string }[]): number {
  let index = messages.length - 1;
  while (index >= 0 && messages[index].role !== 'user') index--;
  return index;
}

/** The message that what plugins add goes with: the person's newest, or the last where none is. */
export function findNotedIndex(messages: readonly { role: string }[]): number {
  const index = findPersonIndex(messages);
  return index === -1 ? messages.length - 1 : index;
}

/** Puts what plugins told the model behind the text of the message that it goes with. */
function addNotes<T extends { role: string; content: string | unknown[] }>(
  messages: T[],
  notes: readonly PluginNote[] | undefined,
): T[] {
  const index = findNotedIndex(messages);
  if (!notes?.length || index === -1) {
    return messages;
  }
  const noted = { ...messages[index] };
  appendPluginNotes(noted as Parameters<typeof appendPluginNotes>[0], notes);
  return messages.map((message, i) => (i === index ? noted : message));
}

interface VideoPolicy {
  appConfig?: PrepareResponseRunPromptParams['appConfig'];
  assertModelBoundContent?: typeof defaultAssertModelBoundContent;
  onTraversalFailure?: LocatorTraversalReporter;
}

/**
 * Adds the YouTube videos that the newest message of the person links to, by the rule of web chat.
 * `written` holds the messages before the contents of their files were put in. Tool results after
 * that message belong to the same turn, so its videos stay.
 */
function attachVideos<T extends { role: string; content: string | unknown[] }>(
  messages: T[],
  written: readonly { role: string; content?: unknown }[],
  agent: RemotePromptAgent,
  {
    appConfig,
    assertModelBoundContent = defaultAssertModelBoundContent,
    onTraversalFailure = defaultReportLocatorTraversalFailure,
  }: VideoPolicy,
): { turns: T[]; hasVideo: boolean } {
  const index = findPersonIndex(messages);
  const content =
    index === -1
      ? undefined
      : addYouTubeVideos({
          agent,
          text: readTypedText(written[findPersonIndex(written)]?.content),
          content: messages[index].content,
        });
  if (!content) {
    return { turns: messages, hasVideo: false };
  }
  /** The rest of the message has its own check. */
  assertModelBoundContent({
    onTraversalFailure,
    filters: appConfig?.filters,
    legacyPii: appConfig?.messageFilter?.pii,
    submittedMessages: [{ role: 'user', content: getYouTubeVideoParts(content) }],
  });
  const turns = messages.slice();
  turns[index] = { ...messages[index], content };
  return { turns, hasVideo: true };
}

/**
 * Prepares OpenAI-compatible chat-completion messages and binds post-context instruction folding.
 * Leading text system messages are removed before formatting, then appended after MCP context
 * so the stable agent + MCP prefix precedes per-request client prompts.
 */
export function prepareOpenAIRunPrompt(
  {
    messages,
    primaryConfig,
    handoffAgents,
    appConfig,
    logger,
    onSkillPrimed,
    pluginContext,
    replaysReasoning,
  }: PrepareOpenAIRunPromptParams,
  deps: PrepareOpenAIRunPromptDeps = {},
): PreparedOpenAIRunPrompt {
  const convertMessages = deps.convertMessages ?? defaultConvertMessages;
  const formatAgentMessages = deps.formatAgentMessages ?? defaultFormatAgentMessages;
  const stripActivityLabelParts = deps.stripActivityLabelParts ?? defaultStripActivityLabelParts;
  const stripUnresolvedToolCallParts =
    deps.stripUnresolvedToolCallParts ?? defaultStripUnresolvedToolCallParts;

  const handoffList = [...handoffAgents];
  const allowed = callerMay(primaryConfig, 'instructions');
  const { turns, hasVideo } = attachVideos(
    replayChatToolHistory(messages, convertMessages(messages), { reasoning: replaysReasoning }),
    messages,
    primaryConfig,
    { appConfig, assertModelBoundContent: deps.assertModelBoundContent },
  );
  const noted = addNotes(turns, pluginContext);
  const convertedMessages = allowed ? noted : noted.map(readAsPerson);
  const openaiMessages = shareMessages(convertedMessages, [primaryConfig, ...handoffList]);

  const { formatted, indexTokenCountMap } = formatTranscript(
    {
      rows: openaiMessages,
      primary: primaryConfig as TranscriptAgent,
      others: handoffList as Iterable<RunToolSetConfig>,
      skillAgents: collectLoadedAgents([primaryConfig, ...handoffList]),
      /** A caller sends no skill calls, so no skills are asked for. */
      format: ({ tools }) =>
        formatAgentMessages(
          stripUnresolvedToolCallParts(
            stripActivityLabelParts(openaiMessages),
          ) as unknown as FormatAgentMessagesPayload,
          {},
          tools,
          undefined,
          replaysReasoning ? { preserveReasoningContent: true } : undefined,
        ),
      onSkillPrimed,
      logger,
      label: 'OpenAI API',
    },
    deps,
  );
  const { messages: formattedMessages, summary: initialSummary } = formatted;

  const applyContext = async (
    contextParams: OpenAIRunContextParams,
    contextDeps: OpenAIRunContextDeps = {},
  ): Promise<void> => {
    await applyRemoteAgentContext(contextParams, contextDeps);

    const runTargets = new Set<RemotePromptAgent>([primaryConfig, ...handoffList]);
    for (const target of runTargets) {
      if (!callerMay(target, 'instructions')) {
        continue;
      }
      target.instructions = mergeLeadingSystemMessages(
        convertedMessages,
        target.instructions,
      ).instructions;
    }
  };

  return {
    formattedMessages,
    initialSummary,
    indexTokenCountMap,
    applyContext,
    hasVideo,
  };
}

type DatedMessage = InternalMessage & Pick<ContextUpdateMessage, 'createdAt' | 'isCreatedByUser'>;

/** What web chat puts before each message of the person: when it was sent, and that the date has
 *  changed. Those from `current` on belong to this turn and are not stored yet. */
function stateSentTimes(
  messages: DatedMessage[],
  current: number,
  agents: readonly RemotePromptAgent[],
  clock?: HistoryContextInput['req'],
): (string | undefined)[] {
  if (!clock || getTurnSentAt(clock, 0) == null) return [];
  const rows = dateTurnMessages(messages, current, clock);
  const note = createHistoryContextNote({ req: clock, messages: rows, agents });
  return note ? rows.map(note) : [];
}

function prependNotes(
  messages: InternalMessage[],
  read: (index: number) => string | undefined,
): InternalMessage[] {
  return messages.map((source, i) => {
    const text = read(i);
    if (!text) return source;
    const message = { ...source };
    prependContextText(message, text, '\n\n');
    return message;
  });
}

export interface PrepareResponseRunPromptParams {
  onSkillPrimed?: InjectSkillPrimesParams['onSkillPrimed'];
  primaryConfig: RemotePromptAgent;
  handoffAgents: Iterable<RemotePromptAgent>;
  modelBoundAgents: readonly RemotePromptAgent[];
  previousMessages: (InternalMessage & Partial<SignedRow>)[];
  /** The files of earlier web chat messages that this turn sends again. */
  earlierFiles?: readonly FileContentInput[];
  requestInput?: string | InputItem[];
  /** The caller's own instructions for this response, added after those of the agent. */
  instructions?: string;
  /** The turn of a stored conversation, whose messages can state when they were sent. */
  clock?: HistoryContextInput['req'];
  /** What the model reads before the messages of the person, if that is settled already. */
  notes?: RunTurnContext['notes'];
  submitted: InternalMessage[];
  /** The conversation before the contents of its files were put in. */
  written?: InternalMessage[];
  inputMessages: InternalMessage[];
  /** The instructions of the skills that the previous messages call, by name. */
  skills?: Map<string, string>;
  appConfig?: { filters?: FiltersConfig; messageFilter?: MessageFilterConfig };
  logger?: Pick<Logger, 'warn'>;
}

export interface PrepareResponseRunPromptDeps extends FormatTranscriptDeps {
  formatResponseMessages?: typeof defaultFormatResponseMessages;
  stripUnusableSummaryParts?: typeof defaultStripUnusableSummaryParts;
  stripUnresolvedToolCallParts?: typeof defaultStripUnresolvedToolCallParts;
  collectModelBoundAgentFiles?: typeof defaultCollectModelBoundAgentFiles;
  assertModelBoundContent?: typeof defaultAssertModelBoundContent;
  reportLocatorTraversalFailure?: LocatorTraversalReporter;
}

export interface PreparedResponseRunPrompt {
  formattedMessages: ReturnType<typeof defaultFormatResponseMessages>['messages'];
  initialSummary: ReturnType<typeof defaultFormatResponseMessages>['summary'];
  indexTokenCountMap: ReturnType<typeof defaultFormatResponseMessages>['indexTokenCountMap'];
  /** What earlier calls and answers were about, for a summary of them. */
  compactionSemanticIndex?: CompactionSemanticIndex;
  modelBoundFiles: FileContentInput[];
  hasVideo: boolean;
}

/**
 * Prepares Responses API messages, runs model-bound content inspection on unmerged agent
 * instructions, and then folds leading system messages into the primary agent's instructions.
 */
export function prepareResponseRunPrompt(
  {
    primaryConfig,
    handoffAgents,
    onSkillPrimed,
    modelBoundAgents,
    previousMessages,
    earlierFiles = [],
    requestInput,
    instructions,
    clock,
    notes,
    submitted,
    written = [...previousMessages, ...submitted],
    inputMessages,
    skills,
    appConfig,
    logger,
  }: PrepareResponseRunPromptParams,
  deps: PrepareResponseRunPromptDeps = {},
): PreparedResponseRunPrompt {
  const formatResponseMessages = deps.formatResponseMessages ?? defaultFormatResponseMessages;
  const stripUnusableSummaryParts =
    deps.stripUnusableSummaryParts ?? defaultStripUnusableSummaryParts;
  const stripUnresolvedToolCallParts =
    deps.stripUnresolvedToolCallParts ?? defaultStripUnresolvedToolCallParts;
  const collectModelBoundAgentFiles =
    deps.collectModelBoundAgentFiles ?? defaultCollectModelBoundAgentFiles;
  const assertModelBoundContent = deps.assertModelBoundContent ?? defaultAssertModelBoundContent;
  const reportLocatorTraversalFailure =
    deps.reportLocatorTraversalFailure ?? defaultReportLocatorTraversalFailure;

  const handoffList = [...handoffAgents];
  const allowed = callerMay(primaryConfig, 'instructions');
  const { turns, hasVideo } = attachVideos(
    [...previousMessages, ...submitted],
    written,
    primaryConfig,
    { appConfig, assertModelBoundContent, onTraversalFailure: reportLocatorTraversalFailure },
  );
  const sent = notes
    ? undefined
    : stateSentTimes(turns, previousMessages.length, [primaryConfig, ...handoffList], clock);
  const dated = prependNotes(turns, (i) => (notes ? notes.get(i) : sent?.[i]));
  const rawMessages = allowed ? dated : dated.map(readAsPerson);
  const allMessages = shareMessages(rawMessages, [primaryConfig, ...handoffList]);

  const {
    formatted,
    indexTokenCountMap,
    skills: addedSkills,
  } = formatTranscript(
    {
      rows: allMessages,
      primary: primaryConfig as TranscriptAgent,
      others: handoffList as Iterable<RunToolSetConfig>,
      skillAgents: modelBoundAgents,
      format: ({ tools, fresh }) => {
        const { preserveTextContent } = getGoogleHistoryFormatOptions(modelBoundAgents);
        const transcript = formatResponseMessages(
          stripUnresolvedToolCallParts(stripUnusableSummaryParts(allMessages)),
          tools,
          modelBoundAgents.some(shouldReplayReasoningContent),
          preserveTextContent || hasResponseReasoning(previousMessages, requestInput),
          { bodies: skills, fresh, intents: collectSemanticIntentToolNames(modelBoundAgents) },
        );
        restoreGoogleThoughtSignatures(transcript.messages, previousMessages, modelBoundAgents);
        return transcript;
      },
      onSkillPrimed,
      logger,
      label: 'Responses API',
    },
    deps,
  );
  const {
    messages: formattedMessages,
    summary: initialSummary,
    compactionSemanticIndexSnapshot,
  } = formatted;

  const modelBoundFiles = [
    ...collectModelBoundAgentFiles(modelBoundAgents as unknown as readonly ModelBoundFilesAgent[]),
    ...earlierFiles,
  ];
  assertModelBoundContent({
    onTraversalFailure: reportLocatorTraversalFailure,
    filters: appConfig?.filters,
    legacyPii: appConfig?.messageFilter?.pii,
    submittedMessages: inputMessages,
    agents: modelBoundAgents as unknown as readonly AgentContentInput[],
    skills: addedSkills,
    files: modelBoundFiles,
  });

  const runTargets = new Set<RemotePromptAgent>([primaryConfig, ...handoffList]);
  const added = allowed && instructions ? [{ role: 'system', content: instructions }] : [];
  for (const target of runTargets) {
    if (!callerMay(target, 'instructions')) {
      continue;
    }
    target.instructions = mergeLeadingSystemMessages(
      [...added, ...rawMessages],
      target.instructions,
    ).instructions;
  }

  return {
    formattedMessages,
    initialSummary,
    indexTokenCountMap,
    compactionSemanticIndex: compactionSemanticIndexSnapshot?.entries,
    modelBoundFiles,
    hasVideo,
  };
}

/** Admit remote file references before a streaming response commits its HTTP status. */
export async function prepareRemoteChatPrompt(
  params: PrepareOpenAIRunPromptParams,
  deps: PrepareOpenAIRunPromptDeps & { files: FileInputHost },
): Promise<PreparedOpenAIRunPrompt> {
  const files = await resolveRemoteInputFiles('chat', params.messages, deps.files);
  const convert = deps.convertMessages ?? defaultConvertMessages;
  const prompt = prepareOpenAIRunPrompt(params, {
    ...deps,
    convertMessages: (messages) => convert(messages, files),
  });
  fitRemotePages(prompt.formattedMessages, deps.files);
  return prompt;
}

/** Prepare model and storage histories under one file admission and persistence decision. */
export async function prepareRemoteResponsePrompt<
  T extends InternalMessage & { messageId: string },
  H extends InternalMessage & WebMessageExtras & { messageId: string },
>(
  params: Omit<PrepareResponseRunPromptParams, 'previousMessages' | 'requestInput'> & {
    previousMessages: H[];
    input: string | InputItem[];
    chain: T[];
    store?: boolean;
    /** What plugins tell the model along with the person's newest message. */
    pluginContext?: readonly PluginNote[];
    background: boolean;
    conversationId: string;
  },
  deps: PrepareResponseRunPromptDeps & { files: FileInputHost & WebHistoryHost },
): Promise<
  PreparedResponseRunPrompt & {
    storedMessages: Omit<H, 'responseFileReplay'>[];
    inputChainMessages: T[];
    /** The stored files of this message and of earlier ones that this turn found. */
    fileIds: string[];
  }
> {
  const turn = await prepareStoredResponseFileTurn({
    input: params.input,
    submitted: params.submitted,
    chain: params.chain,
    history: params.previousMessages,
    store: params.store === true || params.background,
    conversationId: params.conversationId,
    host: deps.files,
  });
  const history = await restoreWebMessages(turn.previousMessages, deps.files, turn.files);
  let previousMessages = history.messages;
  /** Under the ids they are stored with: a summary names the first message it leaves out. */
  const submitted = addNotes(
    turn.submitted.map((message, i) => ({
      ...message,
      messageId: params.chain[i]?.messageId,
    })),
    params.pluginContext,
  );
  /** Those of API callers have names of their own already, but not beside the ones of web chat. */
  if (history.files.length) {
    previousMessages = previousMessages.map((message) => ({ ...message }));
    dedupeDocumentNames([...previousMessages, ...submitted], deps.files.recipients);
  }
  const prompt = prepareResponseRunPrompt(
    {
      ...params,
      requestInput: params.input,
      previousMessages,
      submitted,
      earlierFiles: history.files,
      written: [...params.previousMessages, ...params.submitted],
    },
    deps,
  );
  fitRemotePages(prompt.formattedMessages, deps.files);
  return {
    ...prompt,
    storedMessages: turn.previousMessages,
    inputChainMessages: turn.messages,
    fileIds: [...turn.files.flatMap(({ file_id }) => file_id ?? []), ...history.fileIds],
  };
}
