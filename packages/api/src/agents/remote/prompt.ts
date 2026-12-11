import { formatAgentMessages as defaultFormatAgentMessages } from '@librechat/agents';
import type { FiltersConfig, MessageFilterConfig } from 'librechat-data-provider';
import type { IMongoFile, MemoryMethods } from '@librechat/data-schemas';
import type { Logger } from 'winston';
import type {
  AgentAttachmentEndpointsByAgentId,
  AgentContextAttachmentsByAgentId,
} from '../attachments';
import type { AgentContentInput, FileContentInput } from '~/protection/adapters/submissions';
import type { InjectSkillPrimesParams, SkillInstructionLocationAgent } from '../skills';
import type { LocatorTraversalReporter } from '~/protection/diagnostics';
import type { ChatMessage, ConvertedChatMessage } from '../openai/types';
import type { MCPLookupUser, ParsedServerConfig } from '~/mcp/types';
import type { InternalMessage } from '../responses/service';
import type { InputItem } from '../responses/types';
import type { MCPManager } from '~/mcp/MCPManager';
import type { ServerRequest } from '~/types/http';
import type { AgentWithTools } from '../context';
import type { RunToolSetConfig } from '../tools';
import {
  buildAgentContextAttachmentsByAgentId as defaultBuildAgentContextAttachmentsByAgentId,
  buildAgentScopedContext as defaultBuildAgentScopedContext,
} from '../attachments';
import {
  convertMessages as defaultConvertMessages,
  mergeLeadingSystemMessages,
} from '../openai/service';
import { assertModelBoundContent as defaultAssertModelBoundContent } from '~/middleware/modelBoundContent';
import { collectModelBoundAgentFiles as defaultCollectModelBoundAgentFiles } from '../hitl/inspection';
import { reportLocatorTraversalFailure as defaultReportLocatorTraversalFailure } from '~/app/metrics';
import { stripActivityLabelParts as defaultStripActivityLabelParts } from '../activityLabels/wiring';
import { formatResponseMessages as defaultFormatResponseMessages } from '../responses/continuation';
import { stripUnusableSummaryParts as defaultStripUnusableSummaryParts } from '../compaction';
import { buildInlineMemoryContext as defaultBuildInlineMemoryContext } from '../memory';
import { applyContextToAgent as defaultApplyContextToAgent } from '../context';
import { injectSkillPrimes as defaultInjectSkillPrimes } from '../skills';
import { buildRunToolSet as defaultBuildRunToolSet } from '../tools';
import { hasResponseReasoning } from '../responses/reasoning';
import { replayChatToolHistory } from '../openai/toolHistory';
import { shouldReplayReasoningContent } from '../run';

type InlineMemoryAgentParam = Parameters<typeof defaultBuildInlineMemoryContext>[0]['agent'];
type ModelBoundSubmittedMessages = Parameters<
  typeof defaultAssertModelBoundContent
>[0]['submittedMessages'];
type ModelBoundFilesAgent = Parameters<typeof defaultCollectModelBoundAgentFiles>[0][number];
type AttachmentAgents = Parameters<typeof defaultBuildAgentContextAttachmentsByAgentId>[0];
type FormatAgentMessagesPayload = Parameters<typeof defaultFormatAgentMessages>[0];

export interface RemotePromptAgent extends SkillInstructionLocationAgent {
  id: string;
  endpoint?: string | null;
  provider?: string | null;
  model?: string | null;
  model_parameters?: { model?: string | null };
  includeReasoningHistory?: boolean | null;
  instructions?: string | null;
  additional_instructions?: string;
  manualSkillPrimes?: InjectSkillPrimesParams['manualSkillPrimes'];
  alwaysApplySkillPrimes?: InjectSkillPrimesParams['alwaysApplySkillPrimes'];
  attachments?: readonly (FileContentInput | null | undefined)[];
  requestAttachments?: readonly (FileContentInput | null | undefined)[];
  agentContextAttachments?: readonly (FileContentInput | null | undefined)[];
  dynamicToolContextMap?: Record<string, unknown>;
  subagentAgentConfigs?: ReadonlyMap<string, RemotePromptAgent>;
  subagentGraphConfigs?: Array<{ memberConfigs: RemotePromptAgent[] }>;
}

export interface OpenAIRunContextParams {
  runAgents: readonly RemotePromptAgent[];
  req: ServerRequest;
  userId: string;
  memoryAvailable: boolean;
  getFormattedMemories: MemoryMethods['getFormattedMemories'];
  mcpManager: MCPManager;
  configServers?: Record<string, ParsedServerConfig>;
  user?: MCPLookupUser;
  logger?: Logger;
}

export interface OpenAIRunContextDeps {
  buildAgentContextAttachmentsByAgentId?: typeof defaultBuildAgentContextAttachmentsByAgentId;
  buildAgentScopedContext?: typeof defaultBuildAgentScopedContext;
  buildInlineMemoryContext?: typeof defaultBuildInlineMemoryContext;
  applyContextToAgent?: typeof defaultApplyContextToAgent;
}

export interface PrepareOpenAIRunPromptParams {
  messages: ChatMessage[];
  primaryConfig: RemotePromptAgent;
  handoffAgents: Iterable<RemotePromptAgent>;
  logger?: Pick<Logger, 'warn'>;
}

export interface PrepareOpenAIRunPromptDeps {
  convertMessages?: (messages: ChatMessage[]) => ConvertedChatMessage[];
  buildRunToolSet?: typeof defaultBuildRunToolSet;
  formatAgentMessages?: typeof defaultFormatAgentMessages;
  stripActivityLabelParts?: typeof defaultStripActivityLabelParts;
  injectSkillPrimes?: typeof defaultInjectSkillPrimes;
}

export interface PreparedOpenAIRunPrompt {
  formattedMessages: ReturnType<typeof defaultFormatAgentMessages>['messages'];
  initialSummary: ReturnType<typeof defaultFormatAgentMessages>['summary'];
  indexTokenCountMap: ReturnType<typeof defaultFormatAgentMessages>['indexTokenCountMap'];
  applyContext: (params: OpenAIRunContextParams, deps?: OpenAIRunContextDeps) => Promise<void>;
}

function collectSkillPromptAgents(runAgents: readonly RemotePromptAgent[]): RemotePromptAgent[] {
  const byId = new Map<string, RemotePromptAgent>();
  const pending = [...runAgents];
  for (let index = 0; index < pending.length; index++) {
    const runAgent = pending[index];
    if (!runAgent?.id || byId.has(runAgent.id)) {
      continue;
    }
    byId.set(runAgent.id, runAgent);
    for (const subagent of runAgent.subagentAgentConfigs?.values?.() ?? []) {
      pending.push(subagent);
    }
    for (const graph of runAgent.subagentGraphConfigs ?? []) {
      pending.push(...graph.memberConfigs);
    }
  }
  return [...byId.values()];
}

/**
 * Prepares OpenAI-compatible chat-completion messages and binds post-context instruction folding.
 * Leading text system messages are removed before formatting, then appended after MCP context
 * so the stable agent + MCP prefix precedes per-request client prompts.
 */
export function prepareOpenAIRunPrompt(
  { messages, primaryConfig, handoffAgents, logger }: PrepareOpenAIRunPromptParams,
  deps: PrepareOpenAIRunPromptDeps = {},
): PreparedOpenAIRunPrompt {
  const convertMessages = deps.convertMessages ?? defaultConvertMessages;
  const buildRunToolSet = deps.buildRunToolSet ?? defaultBuildRunToolSet;
  const formatAgentMessages = deps.formatAgentMessages ?? defaultFormatAgentMessages;
  const stripActivityLabelParts = deps.stripActivityLabelParts ?? defaultStripActivityLabelParts;
  const injectSkillPrimes = deps.injectSkillPrimes ?? defaultInjectSkillPrimes;

  const handoffList = [...handoffAgents];
  const convertedMessages = replayChatToolHistory(messages, convertMessages(messages));
  const { messages: openaiMessages } = mergeLeadingSystemMessages(convertedMessages);

  const toolSet = buildRunToolSet(
    primaryConfig as RunToolSetConfig,
    handoffList as Iterable<RunToolSetConfig>,
    undefined,
    openaiMessages,
  );
  const formatted = formatAgentMessages(
    stripActivityLabelParts(openaiMessages) as unknown as FormatAgentMessagesPayload,
    {},
    toolSet,
  );
  const formattedMessages = formatted.messages;
  const initialSummary = formatted.summary;
  let indexTokenCountMap = formatted.indexTokenCountMap;

  const manualSkillPrimes = primaryConfig.manualSkillPrimes;
  const alwaysApplySkillPrimes = primaryConfig.alwaysApplySkillPrimes;
  if (
    (manualSkillPrimes && manualSkillPrimes.length > 0) ||
    (alwaysApplySkillPrimes && alwaysApplySkillPrimes.length > 0)
  ) {
    const primeResult = injectSkillPrimes({
      initialMessages: formattedMessages,
      indexTokenCountMap,
      manualSkillPrimes,
      alwaysApplySkillPrimes,
      agents: collectSkillPromptAgents([primaryConfig, ...handoffList]),
    });
    indexTokenCountMap = primeResult.indexTokenCountMap;
    if (primeResult.alwaysApplyDropped > 0) {
      logger?.warn(
        `[OpenAI API] Dropped ${primeResult.alwaysApplyDropped} always-apply prime(s) to stay within MAX_PRIMED_SKILLS_PER_TURN.`,
      );
    }
  }

  const applyContext = async (
    contextParams: OpenAIRunContextParams,
    contextDeps: OpenAIRunContextDeps = {},
  ): Promise<void> => {
    const buildAgentContextAttachmentsByAgentId =
      contextDeps.buildAgentContextAttachmentsByAgentId ??
      defaultBuildAgentContextAttachmentsByAgentId;
    const buildAgentScopedContext =
      contextDeps.buildAgentScopedContext ?? defaultBuildAgentScopedContext;
    const buildInlineMemoryContext =
      contextDeps.buildInlineMemoryContext ?? defaultBuildInlineMemoryContext;
    const applyContextToAgent = contextDeps.applyContextToAgent ?? defaultApplyContextToAgent;

    const contextAgentsById = new Map<string, RemotePromptAgent>(
      contextParams.runAgents.map((runAgent) => [runAgent.id, runAgent]),
    );
    for (const runAgent of contextParams.runAgents) {
      for (const graph of runAgent.subagentGraphConfigs ?? []) {
        for (const memberConfig of graph.memberConfigs) {
          contextAgentsById.set(memberConfig.id, memberConfig);
        }
      }
    }
    const contextAgents = [...contextAgentsById.values()];
    const attachmentsByAgentId = buildAgentContextAttachmentsByAgentId(
      contextAgents as unknown as AttachmentAgents,
    ) as AgentContextAttachmentsByAgentId<IMongoFile>;
    const endpointsByAgentId: AgentAttachmentEndpointsByAgentId = new Map(
      contextAgents.map((runAgent) => [runAgent.id, { endpoint: runAgent.endpoint ?? undefined }]),
    );
    const agentScopedContext = await buildAgentScopedContext({
      agentIds: contextAgents.map(({ id }) => id),
      attachmentsByAgentId,
      req: contextParams.req,
      endpoint: primaryConfig.endpoint,
      endpointsByAgentId,
    });

    await Promise.all(
      contextAgents.map(async (runAgent) => {
        const memoryContext = await buildInlineMemoryContext({
          agent: runAgent as unknown as InlineMemoryAgentParam,
          req: contextParams.req,
          userId: contextParams.userId,
          memoryAvailable: contextParams.memoryAvailable,
          getFormattedMemories: contextParams.getFormattedMemories,
        });
        return applyContextToAgent({
          agent: runAgent as unknown as AgentWithTools,
          agentId: runAgent.id,
          logger: contextParams.logger,
          mcpManager: contextParams.mcpManager,
          configServers: contextParams.configServers,
          user: contextParams.user,
          sharedRunContext: [memoryContext, agentScopedContext.get(runAgent.id)]
            .filter(Boolean)
            .join('\n\n'),
        });
      }),
    );

    const runTargets = new Set<RemotePromptAgent>([primaryConfig, ...handoffList]);
    for (const target of runTargets) {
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
  };
}

export interface PrepareResponseRunPromptParams {
  primaryConfig: RemotePromptAgent;
  handoffAgents: Iterable<RemotePromptAgent>;
  modelBoundAgents: readonly RemotePromptAgent[];
  previousMessages: InternalMessage[];
  requestInput?: string | InputItem[];
  submitted: InternalMessage[];
  inputMessages: InternalMessage[];
  appConfig?: { filters?: FiltersConfig; messageFilter?: MessageFilterConfig };
  logger?: Pick<Logger, 'warn'>;
}

export interface PrepareResponseRunPromptDeps {
  buildRunToolSet?: typeof defaultBuildRunToolSet;
  formatResponseMessages?: typeof defaultFormatResponseMessages;
  stripActivityLabelParts?: typeof defaultStripActivityLabelParts;
  stripUnusableSummaryParts?: typeof defaultStripUnusableSummaryParts;
  injectSkillPrimes?: typeof defaultInjectSkillPrimes;
  collectModelBoundAgentFiles?: typeof defaultCollectModelBoundAgentFiles;
  assertModelBoundContent?: typeof defaultAssertModelBoundContent;
  reportLocatorTraversalFailure?: LocatorTraversalReporter;
}

export interface PreparedResponseRunPrompt {
  formattedMessages: ReturnType<typeof defaultFormatResponseMessages>['messages'];
  initialSummary: ReturnType<typeof defaultFormatResponseMessages>['summary'];
  indexTokenCountMap: ReturnType<typeof defaultFormatResponseMessages>['indexTokenCountMap'];
  modelBoundFiles: FileContentInput[];
}

/**
 * Prepares Responses API messages, runs model-bound content inspection on unmerged agent
 * instructions, and then folds leading system messages into the primary agent's instructions.
 */
export function prepareResponseRunPrompt(
  {
    primaryConfig,
    handoffAgents,
    modelBoundAgents,
    previousMessages,
    requestInput,
    submitted,
    inputMessages,
    appConfig,
    logger,
  }: PrepareResponseRunPromptParams,
  deps: PrepareResponseRunPromptDeps = {},
): PreparedResponseRunPrompt {
  const buildRunToolSet = deps.buildRunToolSet ?? defaultBuildRunToolSet;
  const formatResponseMessages = deps.formatResponseMessages ?? defaultFormatResponseMessages;
  const stripActivityLabelParts = deps.stripActivityLabelParts ?? defaultStripActivityLabelParts;
  const stripUnusableSummaryParts =
    deps.stripUnusableSummaryParts ?? defaultStripUnusableSummaryParts;
  const injectSkillPrimes = deps.injectSkillPrimes ?? defaultInjectSkillPrimes;
  const collectModelBoundAgentFiles =
    deps.collectModelBoundAgentFiles ?? defaultCollectModelBoundAgentFiles;
  const assertModelBoundContent = deps.assertModelBoundContent ?? defaultAssertModelBoundContent;
  const reportLocatorTraversalFailure =
    deps.reportLocatorTraversalFailure ?? defaultReportLocatorTraversalFailure;

  const handoffList = [...handoffAgents];
  const rawMessages = [...previousMessages, ...submitted];
  const { messages: allMessages } = mergeLeadingSystemMessages(rawMessages);

  const toolSet = buildRunToolSet(
    primaryConfig as RunToolSetConfig,
    handoffList as Iterable<RunToolSetConfig>,
    undefined,
    allMessages,
  );
  const formatted = formatResponseMessages(
    stripUnusableSummaryParts(stripActivityLabelParts(allMessages)),
    toolSet,
    modelBoundAgents.some(shouldReplayReasoningContent),
    hasResponseReasoning(previousMessages, requestInput),
  );
  const formattedMessages = formatted.messages;
  const initialSummary = formatted.summary;
  let indexTokenCountMap = formatted.indexTokenCountMap;

  const manualSkillPrimes = primaryConfig.manualSkillPrimes;
  const alwaysApplySkillPrimes = primaryConfig.alwaysApplySkillPrimes;
  if (
    (manualSkillPrimes && manualSkillPrimes.length > 0) ||
    (alwaysApplySkillPrimes && alwaysApplySkillPrimes.length > 0)
  ) {
    const primeResult = injectSkillPrimes({
      initialMessages: formattedMessages,
      indexTokenCountMap,
      manualSkillPrimes,
      alwaysApplySkillPrimes,
      agents: modelBoundAgents,
    });
    indexTokenCountMap = primeResult.indexTokenCountMap;
    if (primeResult.alwaysApplyDropped > 0) {
      logger?.warn(
        `[Responses API] Dropped ${primeResult.alwaysApplyDropped} always-apply prime(s) to stay within MAX_PRIMED_SKILLS_PER_TURN.`,
      );
    }
  }

  const modelBoundFiles = collectModelBoundAgentFiles(
    modelBoundAgents as unknown as readonly ModelBoundFilesAgent[],
  );
  assertModelBoundContent({
    onTraversalFailure: reportLocatorTraversalFailure,
    filters: appConfig?.filters,
    legacyPii: appConfig?.messageFilter?.pii,
    submittedMessages: inputMessages as unknown as ModelBoundSubmittedMessages,
    agents: modelBoundAgents as unknown as readonly AgentContentInput[],
    skills: [...(manualSkillPrimes ?? []), ...(alwaysApplySkillPrimes ?? [])],
    files: modelBoundFiles,
  });

  const runTargets = new Set<RemotePromptAgent>([primaryConfig, ...handoffList]);
  for (const target of runTargets) {
    target.instructions = mergeLeadingSystemMessages(rawMessages, target.instructions).instructions;
  }

  return {
    formattedMessages,
    initialSummary,
    indexTokenCountMap,
    modelBoundFiles,
  };
}
