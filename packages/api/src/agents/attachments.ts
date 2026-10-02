import { logger } from '@librechat/data-schemas';
import {
  FileContext,
  FileSources,
  EModelEndpoint,
  mergeFileConfig,
  hasModelReadableText,
  getEndpointFileConfig,
} from 'librechat-data-provider';
import type { FileRecord, IMongoFile } from '@librechat/data-schemas';
import type { TextCaller } from '~/files/context';
import type { TokenCountFn } from '~/utils/text';
import type { TurnCaller } from '~/agents/scope';
import type { OmittedAttachment } from '~/types';
import { AGENT_ATTACHMENT_LIMIT_EXCEEDED, AGENT_ATTACHMENT_UNSUPPORTED } from './errors';
import { filterFilesByEndpointRuntimeConfig } from '~/files/filter';
import { AttachmentSizeError } from '~/files/encode/utils';
import { readChatTurnState } from '~/agents/chat/state';
import { countTokens } from '~/utils/tokenizer';
import { extractFileContext } from '~/files';

type FileWithId = {
  file_id?: string | null;
};

type AttachmentTelemetryFile = FileWithId & {
  bytes?: number | null;
  source?: string | null;
  type?: string | null;
  text?: string | null;
  textFormat?: IMongoFile['textFormat'] | null;
  context?: string | null;
  embedded?: boolean | null;
  llmDeliveryPath?: string | null;
  metadata?: (IMongoFile['metadata'] & { pageCount?: number | null }) | null;
};

/**
 * Whether a record without a delivery route belongs to a tool rather than to the prompt.
 *
 * A code output lives in the sandbox that wrote it, and it stays the tool's while an expired
 * sandbox copy is re-provisioned: priming clears the dead references on the turn's copy of the
 * record, which must not turn the output into a prompt attachment that counts toward the turn's
 * limits. Any other record belongs to a tool once a tool has provisioned it.
 */
export function isToolOwnedAttachment(file: AttachmentTelemetryFile): boolean {
  const metadata = file.metadata as
    | (IMongoFile['metadata'] & { fileIdentifier?: unknown })
    | null
    | undefined;
  return (
    file.context === FileContext.execute_code ||
    file.context === FileContext.execute_code_snapshot ||
    file.embedded === true ||
    metadata?.searchDestination === true ||
    metadata?.codeDestination === true ||
    metadata?.codeEnvRef != null ||
    metadata?.codeEnvRefs != null ||
    metadata?.fileIdentifier != null
  );
}

/** Whether a hydrated file contributes content to the model prompt itself. */
export function isModelBoundAttachmentFile(
  file: AttachmentTelemetryFile | null | undefined,
): boolean {
  if (!file) {
    return false;
  }
  const source = file.source ?? FileSources.local;
  if (source === FileSources.text) {
    return hasModelReadableText(file);
  }
  if (file.llmDeliveryPath === 'text') {
    return hasModelReadableText(file);
  }
  if (file.llmDeliveryPath === 'none') {
    return false;
  }
  if (file.llmDeliveryPath === 'provider') {
    return true;
  }
  return !isToolOwnedAttachment(file);
}

type AgentAttachmentLimitRequest = {
  config?: {
    fileConfig?: Parameters<typeof mergeFileConfig>[0];
  };
};

type DynamicFileConfig = Parameters<typeof mergeFileConfig>[0];
type EndpointFileConfigs = NonNullable<NonNullable<DynamicFileConfig>['endpoints']>;

function normalizeEndpointConfigKey(value: string | null | undefined): string {
  const name = value ?? '';
  return name.toLowerCase() === 'ollama' ? 'ollama' : name;
}

function findEndpointConfig(endpoints: EndpointFileConfigs, candidate: string | null | undefined) {
  if (!candidate) {
    return undefined;
  }
  if (Object.prototype.hasOwnProperty.call(endpoints, candidate)) {
    return endpoints[candidate];
  }
  const normalizedCandidate = normalizeEndpointConfigKey(candidate);
  return Object.entries(endpoints).find(
    ([key]) => normalizeEndpointConfigKey(key) === normalizedCandidate,
  )?.[1];
}

function getExplicitEndpointAggregateLimit(
  fileConfig: Parameters<typeof mergeFileConfig>[0],
  endpoint: string | null | undefined,
  endpointType: string | null | undefined,
): number | undefined {
  const endpoints = fileConfig?.endpoints ?? {};
  const normalizedEndpoint = normalizeEndpointConfigKey(endpoint);
  const standardEndpoints = new Set(
    [
      EModelEndpoint.agents,
      EModelEndpoint.openAI,
      EModelEndpoint.azureOpenAI,
      EModelEndpoint.anthropic,
      EModelEndpoint.google,
      EModelEndpoint.bedrock,
    ].map(normalizeEndpointConfigKey),
  );
  const isCustomEndpoint =
    endpointType === EModelEndpoint.custom ||
    (normalizedEndpoint.length > 0 && !standardEndpoints.has(normalizedEndpoint));
  let selectedConfig;
  if (isCustomEndpoint) {
    selectedConfig =
      findEndpointConfig(endpoints, endpoint) ??
      findEndpointConfig(endpoints, EModelEndpoint.custom) ??
      findEndpointConfig(endpoints, EModelEndpoint.agents);
  } else {
    selectedConfig =
      findEndpointConfig(endpoints, endpointType) ?? findEndpointConfig(endpoints, endpoint);
    if (selectedConfig?.totalSizeLimit === undefined) {
      selectedConfig = findEndpointConfig(endpoints, EModelEndpoint.agents) ?? selectedConfig;
    }
  }
  const configuredLimit = selectedConfig?.totalSizeLimit ?? endpoints.default?.totalSizeLimit;
  return configuredLimit === undefined ? undefined : configuredLimit * 1024 * 1024;
}

function getExplicitEndpointFileLimit(
  fileConfig: Parameters<typeof mergeFileConfig>[0],
  endpoint: string | null | undefined,
  endpointType: string | null | undefined,
  fallbackLimit: number | undefined,
): number | undefined {
  const endpoints = fileConfig?.endpoints ?? {};
  const resolveSelectedLimit = (config: ReturnType<typeof findEndpointConfig>) =>
    config == null
      ? undefined
      : (config.fileLimit ?? endpoints.default?.fileLimit ?? fallbackLimit);
  const normalizedEndpoint = normalizeEndpointConfigKey(endpoint);
  const standardEndpoints = new Set(
    [
      EModelEndpoint.agents,
      EModelEndpoint.openAI,
      EModelEndpoint.azureOpenAI,
      EModelEndpoint.anthropic,
      EModelEndpoint.google,
      EModelEndpoint.bedrock,
    ].map(normalizeEndpointConfigKey),
  );
  const isCustomEndpoint =
    endpointType === EModelEndpoint.custom ||
    (normalizedEndpoint.length > 0 && !standardEndpoints.has(normalizedEndpoint));
  if (isCustomEndpoint) {
    const namedConfig = findEndpointConfig(endpoints, endpoint);
    if (namedConfig) {
      return resolveSelectedLimit(namedConfig);
    }
    return resolveSelectedLimit(findEndpointConfig(endpoints, EModelEndpoint.custom));
  }
  return (
    findEndpointConfig(endpoints, endpointType)?.fileLimit ??
    findEndpointConfig(endpoints, endpoint)?.fileLimit
  );
}

export type AgentAttachmentLimit = 'count' | 'bytes' | 'extracted_text';

export interface AgentAttachmentStats {
  attachmentCount: number;
  totalKnownBytes: number;
  extractedTextChars: number;
  files: Array<{
    fileId?: string;
    mimeType?: string;
    bytes?: number;
    extractedTextChars?: number;
    pageCount?: number;
  }>;
}

export class AgentAttachmentLimitError extends Error {
  readonly code: typeof AGENT_ATTACHMENT_LIMIT_EXCEEDED = AGENT_ATTACHMENT_LIMIT_EXCEEDED;
  readonly status = 413;
  readonly statusCode = 413;

  constructor(
    readonly limitType: AgentAttachmentLimit,
    readonly observed: number,
    readonly limit: number,
  ) {
    const labels: Record<AgentAttachmentLimit, string> = {
      count: 'attachment count',
      bytes: 'total attachment size',
      extracted_text: 'extracted document text',
    };
    super(
      `This turn exceeds the configured ${labels[limitType]} limit (${observed} > ${limit}). Remove some attachments or use smaller files and try again.`,
    );
    this.name = 'AgentAttachmentLimitError';
  }
}

/**
 * A current-turn attachment the model would not receive: its type is not an inline
 * document for this model, or the turn's file text budget is spent. Rejecting the turn
 * keeps the model from answering as if it had read the file.
 */
export class AgentAttachmentUnsupportedError extends Error {
  readonly code: typeof AGENT_ATTACHMENT_UNSUPPORTED = AGENT_ATTACHMENT_UNSUPPORTED;
  readonly status = 415;
  readonly statusCode = 415;

  constructor(readonly attachments: OmittedAttachment[]) {
    const describe = (reason: OmittedAttachment['reason']) =>
      attachments
        .filter((file) => file.reason === reason)
        .map((file) => (file.type ? `"${file.filename}" (${file.type})` : `"${file.filename}"`))
        .join(', ');
    const unsupported = describe('unsupported_type');
    const overLimit = describe('text_limit');
    const sentences = [
      unsupported &&
        `This model cannot read ${unsupported}. Remove it, or upload it as text or to the code environment, and try again.`,
      overLimit &&
        `${overLimit} exceeds the file text limit for this turn. Remove some attachments or use smaller files and try again.`,
    ].filter(Boolean);
    super(sentences.join(' '));
    this.name = 'AgentAttachmentUnsupportedError';
  }
}

export class AgentAttachmentPolicyError extends Error {
  readonly code: typeof AGENT_ATTACHMENT_LIMIT_EXCEEDED = AGENT_ATTACHMENT_LIMIT_EXCEEDED;
  readonly status = 413;
  readonly statusCode = 413;

  constructor() {
    super(
      'An attachment is not supported by every agent in this run. Remove it or use compatible agents and try again.',
    );
    this.name = 'AgentAttachmentPolicyError';
  }
}

export function isAgentAttachmentLimitError(
  error: unknown,
): error is
  | AgentAttachmentLimitError
  | AgentAttachmentPolicyError
  | AgentAttachmentUnsupportedError
  | AttachmentSizeError {
  return (
    error instanceof AgentAttachmentLimitError ||
    error instanceof AgentAttachmentPolicyError ||
    error instanceof AgentAttachmentUnsupportedError ||
    error instanceof AttachmentSizeError
  );
}

export function collectAgentAttachmentStats(
  attachments?: Iterable<AttachmentTelemetryFile | null | undefined> | null,
  options: {
    countRepeatedExtractedText?: boolean;
    countRepeatedBytes?: boolean;
    historicalFileIds?: ReadonlySet<string>;
  } = {},
): AgentAttachmentStats {
  const stats: AgentAttachmentStats = {
    attachmentCount: 0,
    totalKnownBytes: 0,
    extractedTextChars: 0,
    files: [],
  };
  const seenFileIds = new Set<string>();

  for (const file of attachments ?? []) {
    if (!file) {
      continue;
    }
    const extractedTextChars =
      hasModelReadableText(file) && typeof file.text === 'string' ? file.text.length : 0;
    if (file.file_id && seenFileIds.has(file.file_id)) {
      if (options.countRepeatedExtractedText === true) {
        stats.extractedTextChars += extractedTextChars;
      }
      if (options.countRepeatedBytes === true) {
        stats.totalKnownBytes +=
          Number.isFinite(file.bytes) && Number(file.bytes) >= 0 ? Number(file.bytes) : 0;
      }
      continue;
    }
    if (file.file_id) {
      seenFileIds.add(file.file_id);
    }

    const bytes = Number.isFinite(file.bytes) && Number(file.bytes) >= 0 ? Number(file.bytes) : 0;
    const pageCount =
      Number.isFinite(file.metadata?.pageCount) && Number(file.metadata?.pageCount) >= 0
        ? Number(file.metadata?.pageCount)
        : undefined;
    if (!file.file_id || !options.historicalFileIds?.has(file.file_id)) {
      stats.attachmentCount += 1;
    }
    stats.totalKnownBytes += bytes;
    stats.extractedTextChars += extractedTextChars;
    stats.files.push({
      ...(file.file_id && { fileId: file.file_id }),
      ...(file.type && { mimeType: file.type }),
      ...(bytes > 0 && { bytes }),
      ...(extractedTextChars > 0 && { extractedTextChars }),
      ...(pageCount != null && { pageCount }),
    });
  }

  return stats;
}

export function resolveAgentAttachmentLimits({
  fileConfig: dynamicFileConfig,
  endpoint = EModelEndpoint.agents,
  endpointType,
  useGlobalContextSizeLimit = false,
}: {
  fileConfig?: DynamicFileConfig;
  endpoint?: string | null;
  endpointType?: string | null;
  useGlobalContextSizeLimit?: boolean;
}): {
  fileLimit?: number;
  totalSizeLimit?: number;
  contextCharLimit?: number;
} {
  const fileConfig = mergeFileConfig(dynamicFileConfig);
  const endpointConfig = getEndpointFileConfig({ fileConfig, endpoint, endpointType });
  const fileLimit =
    getExplicitEndpointFileLimit(
      dynamicFileConfig,
      endpoint,
      endpointType,
      endpointConfig.fileLimit,
    ) ??
    dynamicFileConfig?.endpoints?.[EModelEndpoint.agents]?.fileLimit ??
    endpointConfig.fileLimit;
  const totalSizeLimit =
    (useGlobalContextSizeLimit
      ? undefined
      : getExplicitEndpointAggregateLimit(dynamicFileConfig, endpoint, endpointType)) ??
    fileConfig.fileContextSizeLimit;
  const contextCharLimit =
    dynamicFileConfig?.fileContextCharLimit ?? fileConfig.fileContextCharLimit;
  return { fileLimit, totalSizeLimit, contextCharLimit };
}

export function assertAgentAttachmentLimits({
  attachments,
  req,
  fileConfig: providedFileConfig,
  endpoint = EModelEndpoint.agents,
  endpointType,
  countRepeatedExtractedText = false,
  countRepeatedBytes = countRepeatedExtractedText,
  enforceAttachmentCount = true,
  historicalFileIds,
  useGlobalContextSizeLimit = false,
}: {
  attachments?: Iterable<AttachmentTelemetryFile | null | undefined> | null;
  req?: AgentAttachmentLimitRequest;
  fileConfig?: Parameters<typeof mergeFileConfig>[0];
  endpoint?: string | null;
  endpointType?: string | null;
  countRepeatedExtractedText?: boolean;
  countRepeatedBytes?: boolean;
  enforceAttachmentCount?: boolean;
  /** Replayed files consume context budgets, not the current submission's count allowance. */
  historicalFileIds?: ReadonlySet<string>;
  useGlobalContextSizeLimit?: boolean;
}): AgentAttachmentStats {
  const stats = collectAgentAttachmentStats(attachments, {
    countRepeatedExtractedText,
    countRepeatedBytes,
    historicalFileIds,
  });
  const dynamicFileConfig = providedFileConfig ?? req?.config?.fileConfig;
  const {
    fileLimit: configuredFileLimit,
    totalSizeLimit: configuredContextSizeLimit,
    contextCharLimit: configuredContextCharLimit,
  } = resolveAgentAttachmentLimits({
    fileConfig: dynamicFileConfig,
    endpoint,
    endpointType,
    useGlobalContextSizeLimit,
  });
  const limits: Array<[AgentAttachmentLimit, number, number | undefined]> = [
    ['count', stats.attachmentCount, enforceAttachmentCount ? configuredFileLimit : undefined],
    ['bytes', stats.totalKnownBytes, configuredContextSizeLimit],
    ['extracted_text', stats.extractedTextChars, configuredContextCharLimit],
  ];

  for (const [limitType, observed, limit] of limits) {
    if (limit != null && limit > 0 && observed > limit) {
      throw new AgentAttachmentLimitError(limitType, observed, limit);
    }
  }

  return stats;
}

export function assertAgentAttachmentTopology({
  sharedAttachments = [],
  scopedAttachmentsByAgentId = new Map(),
  req,
  endpoint,
  endpointType,
  endpointsByAgentId,
  historicalFileIds,
}: {
  sharedAttachments?: FileRecord[];
  scopedAttachmentsByAgentId?: Map<string, FileRecord[]>;
  req?: TurnCaller;
  endpoint?: string | null;
  endpointType?: string | null;
  endpointsByAgentId?: AgentAttachmentEndpointsByAgentId;
  historicalFileIds?: ReadonlySet<string>;
}): void {
  const agentIds = new Set([
    ...scopedAttachmentsByAgentId.keys(),
    ...(endpointsByAgentId instanceof Map
      ? endpointsByAgentId.keys()
      : Object.keys(endpointsByAgentId ?? {})),
  ]);
  for (const agentId of agentIds) {
    const agentEndpoint =
      endpointsByAgentId instanceof Map
        ? endpointsByAgentId.get(agentId)
        : endpointsByAgentId?.[agentId];
    const compatibleSharedAttachments = filterFilesByEndpointRuntimeConfig(req?.config, {
      files: sharedAttachments,
      endpoint: agentEndpoint?.endpoint ?? endpoint ?? EModelEndpoint.agents,
      endpointType: agentEndpoint?.endpointType ?? endpointType,
      skipTotalSizeLimit: true,
      preserveTextSources: true,
    });
    if (compatibleSharedAttachments.length !== sharedAttachments.length) {
      throw new AgentAttachmentPolicyError();
    }
    assertAgentAttachmentLimits({
      attachments: [
        ...compatibleSharedAttachments,
        ...(scopedAttachmentsByAgentId.get(agentId) ?? []),
      ],
      req,
      endpoint: agentEndpoint?.endpoint,
      endpointType: agentEndpoint?.endpointType,
      countRepeatedExtractedText: true,
      historicalFileIds,
    });
  }
  assertAgentAttachmentLimits({
    attachments: [...scopedAttachmentsByAgentId.values()].flat(),
    req,
    endpoint,
    endpointType,
    countRepeatedExtractedText: true,
    enforceAttachmentCount: false,
    useGlobalContextSizeLimit: true,
  });
}

type AgentMemoryPhase =
  | 'before_process_attachments'
  | 'after_process_attachments'
  | 'before_encode_documents'
  | 'after_encode_documents'
  | 'before_context_assembly'
  | 'after_context_assembly'
  | 'before_model'
  | 'after_model'
  | 'model_error'
  | 'before_terminal_save'
  | 'after_terminal_save'
  | 'before_final_publish'
  | 'after_final_publish';

interface AgentMemoryContext {
  req?: TurnCaller;
  conversationId?: string | null;
  messageId?: string | null;
  attachments?: Iterable<AttachmentTelemetryFile | null | undefined> | null;
  countRepeatedExtractedText?: boolean;
}

export function logAgentMemorySnapshot(
  phase: AgentMemoryPhase,
  context: AgentMemoryContext,
  modelRunId?: string,
): void {
  const attachments = collectAgentAttachmentStats(context.attachments, {
    countRepeatedExtractedText: context.countRepeatedExtractedText,
    countRepeatedBytes: context.countRepeatedExtractedText,
  });
  if (attachments.attachmentCount === 0) {
    return;
  }
  const memory = process.memoryUsage();
  logger.info('[AgentAttachmentMemory] snapshot', {
    phase,
    rss: memory.rss,
    heapUsed: memory.heapUsed,
    external: memory.external,
    arrayBuffers: memory.arrayBuffers ?? 0,
    conversationId: context.conversationId,
    messageId: context.messageId,
    jobId: readChatTurnState(context.req).streamId,
    userId: context.req?.user?.id,
    tenantId: context.req?.user?.tenantId,
    modelRunId,
    ...attachments,
  });
}

export function createAgentMemoryCallback(context: AgentMemoryContext): {
  name: string;
  handleChatModelStart: (...args: unknown[]) => void;
  handleLLMStart: (...args: unknown[]) => void;
  handleLLMEnd: (_output: unknown, runId: string) => void;
  handleLLMError: (_error: unknown, runId: string) => void;
} {
  const startedRuns = new Set<string>();
  const logStart = (...args: unknown[]): void => {
    const runId = typeof args[2] === 'string' ? args[2] : undefined;
    if (runId && startedRuns.has(runId)) {
      return;
    }
    if (runId) {
      startedRuns.add(runId);
    }
    logAgentMemorySnapshot('before_model', context, runId);
  };
  const logEnd = (phase: 'after_model' | 'model_error', runId: string): void => {
    startedRuns.delete(runId);
    logAgentMemorySnapshot(phase, context, runId);
  };

  return {
    name: 'librechat-agent-attachment-memory',
    handleChatModelStart: logStart,
    handleLLMStart: logStart,
    handleLLMEnd: (_output, runId) => logEnd('after_model', runId),
    handleLLMError: (_error, runId) => logEnd('model_error', runId),
  };
}

export type AgentContextAttachmentCarrier<TFile extends FileWithId = IMongoFile> = {
  id?: string | null;
  agentContextAttachments?: TFile[] | null;
  subagentAgentConfigs?: AgentContextAttachmentCarrier<TFile>[] | null;
  subagentGraphConfigs?: Array<{
    memberConfigs?: AgentContextAttachmentCarrier<TFile>[] | null;
  }> | null;
};

export type AgentContextAttachmentsByAgentId<TFile extends FileWithId = IMongoFile> =
  | Map<string, TFile[]>
  | Record<string, TFile[] | undefined>
  | null
  | undefined;

export type AgentAttachmentEndpointsByAgentId =
  | Map<string, { endpoint?: string | null; endpointType?: string | null }>
  | Record<string, { endpoint?: string | null; endpointType?: string | null }>;

export function collectFileIds<TFile extends FileWithId>(
  files?: Array<TFile | null | undefined> | null,
): Set<string> {
  const fileIds = new Set<string>();
  for (const file of files ?? []) {
    if (file?.file_id) {
      fileIds.add(file.file_id);
    }
  }
  return fileIds;
}

/** Excludes replayed files from count admission unless they are submitted again now. */
/**
 * Splits what a turn was handed into the files the request itself named and the earlier files
 * primed again beside them. Agent setup hands both over in one list: a file that is sent to the
 * model and also placed in the code environment (a screenshot in a chat whose agent runs code)
 * is primed for the tools again on every turn. Such a file is in the list on every turn after
 * the one that attached it, so being there does not make it new; the history replay sends it
 * again with the message that carries it (`splitCarriedAttachments`).
 *
 * With `requested` unknown, every attachment is read as named, which is how a caller that does
 * not report it has always been counted.
 */
export function partitionRequestAttachments<T extends FileWithId>(
  attachments: Iterable<T | null | undefined>,
  requested: Iterable<FileWithId | null | undefined> | null | undefined,
): { named: Array<T | null | undefined>; primed: T[] } {
  if (requested == null) {
    return { named: [...attachments], primed: [] };
  }
  const requestedIds = new Set<string>();
  for (const file of requested) {
    if (file?.file_id) {
      requestedIds.add(file.file_id);
    }
  }
  const named: T[] = [];
  const primed: T[] = [];
  for (const file of attachments) {
    if (!file?.file_id) {
      continue;
    }
    (requestedIds.has(file.file_id) ? named : primed).push(file);
  }
  return { named, primed };
}

/** Keep tool-primed images in the inventory, not on the latest model message. */
export function selectChatMessageAttachments<T extends FileWithId & { type?: string | null }>(
  config: {
    requestAttachments?: T[];
    attachments?: T[];
    currentRequestAttachments?: readonly FileWithId[];
  },
  isResume?: boolean,
): { attachments?: T[]; primedImageIds?: string[] } {
  const primed = config.requestAttachments ?? config.attachments;
  const requested = config.currentRequestAttachments;
  if (isResume || !primed?.length || requested == null || primed === requested) {
    return { attachments: primed };
  }
  const requestedIds = new Set(requested.map((file) => file.file_id));
  const primedImageIds: string[] = [];
  const attachments = primed.filter(({ type, file_id }) => {
    if (!file_id || !type?.startsWith('image/') || requestedIds.has(file_id)) return true;
    primedImageIds.push(file_id);
    return false;
  });
  return primedImageIds.length > 0 ? { attachments, primedImageIds } : { attachments: primed };
}

/** The conversation also tracks authorized images primed for tools in this turn. */
export function includePrimedChatImageIds<T extends { files?: string[] }>(
  saveOptions: T | undefined,
  primedImageIds: readonly string[] | undefined,
): T | undefined {
  if (!saveOptions?.files || !primedImageIds?.length) return saveOptions;
  return { ...saveOptions, files: [...new Set([...saveOptions.files, ...primedImageIds])] };
}

export function collectHistoricalAttachmentIds(
  historicalFiles: Iterable<FileWithId | string | null | undefined>,
  currentFiles: Iterable<FileWithId | null | undefined> = [],
): Set<string> {
  const fileIds = new Set<string>();
  for (const file of historicalFiles) {
    const fileId = typeof file === 'string' ? file : file?.file_id;
    if (fileId) {
      fileIds.add(fileId);
    }
  }
  for (const file of currentFiles) {
    if (file?.file_id) {
      fileIds.delete(file.file_id);
    }
  }
  return fileIds;
}

/**
 * The ids of the files a turn carries from earlier ones, for every place that decides it: the
 * history replay, the final admission once the prompt is built, and a resumed run. `historical`
 * is what that place knows to be earlier; `attachments` is everything the turn was handed and
 * `requested` the files the request itself named (see `partitionRequestAttachments`). A file
 * the request names again is new to the turn wherever else it appears.
 */
export function collectTurnHistoricalIds({
  historical,
  attachments,
  requested,
}: {
  historical: Iterable<FileWithId | string | null | undefined>;
  attachments: Iterable<FileWithId | null | undefined>;
  requested: Iterable<FileWithId | null | undefined> | null | undefined;
}): Set<string> {
  const { named, primed } = partitionRequestAttachments(attachments, requested);
  return collectHistoricalAttachmentIds([...historical, ...primed], named);
}

/**
 * Splits a turn's attachments into the files new to it and the files an earlier message already
 * carries (a file the code environment primes again every turn). A carried file is replayed with
 * its own message, so the latest message takes only the new ones and the history in front of the
 * turn keeps its bytes. `messageFiles` maps each replayed message to the files it carries; the
 * latest message's own entry carries nothing earlier.
 */
export function splitCarriedAttachments<T extends FileWithId | null | undefined>({
  attachments,
  modelBound,
  messageFiles,
  latestMessageId,
}: {
  attachments: T[];
  modelBound: T[];
  messageFiles: Record<string, Array<FileWithId | null | undefined> | undefined> | null | undefined;
  latestMessageId?: string | null;
}): { turn: T[]; turnModelBound: T[]; carried: T[] } {
  const carriedIds = new Set<string>();
  for (const messageId in messageFiles ?? {}) {
    if (messageId !== latestMessageId) {
      for (const file of messageFiles?.[messageId] ?? []) {
        if (file?.file_id) {
          carriedIds.add(file.file_id);
        }
      }
    }
  }
  if (carriedIds.size === 0) {
    return { turn: attachments, turnModelBound: modelBound, carried: [] };
  }
  const isCarried = (file: T) => file?.file_id != null && carriedIds.has(file.file_id);
  const turn: T[] = [];
  const carried: T[] = [];
  for (const file of attachments) {
    (isCarried(file) ? carried : turn).push(file);
  }
  return { turn, turnModelBound: modelBound.filter((file) => !isCarried(file)), carried };
}

/** The `files` whose ids `present` does not hold, so a file replayed with its message counts once. */
export function withoutFilesIn<T extends FileWithId | null | undefined>(
  files: T[],
  present: Array<FileWithId | null | undefined>,
): T[] {
  const presentIds = collectFileIds(present);
  return presentIds.size === 0
    ? files
    : files.filter((file) => !presentIds.has(file?.file_id ?? ''));
}

interface SteerAttachmentHistory {
  originalHistoricalFileIds: ReadonlySet<string>;
  historicalFileIds: Set<string>;
  currentFileCounts: Map<string, number>;
}

/** Tracks count admission separately from encoding so failed media can release its reservation. */
export function admitSteerAttachmentHistory({
  state,
  historicalFileIds,
  attachments,
}: {
  state?: SteerAttachmentHistory;
  historicalFileIds?: ReadonlySet<string>;
  attachments: Iterable<FileWithId | null | undefined>;
}): SteerAttachmentHistory {
  const admission = state ?? {
    originalHistoricalFileIds: new Set(historicalFileIds),
    historicalFileIds: new Set(historicalFileIds),
    currentFileCounts: new Map<string, number>(),
  };
  for (const file of attachments) {
    if (!file?.file_id || !admission.originalHistoricalFileIds.has(file.file_id)) {
      continue;
    }
    admission.currentFileCounts.set(
      file.file_id,
      (admission.currentFileCounts.get(file.file_id) ?? 0) + 1,
    );
    admission.historicalFileIds.delete(file.file_id);
  }
  return admission;
}

/** Restores historical exclusions only after every submission of that ID has rolled back. */
export function rollbackSteerAttachmentHistory({
  state,
  historicalFileIds,
  attachments,
}: {
  state?: SteerAttachmentHistory;
  historicalFileIds?: ReadonlySet<string>;
  attachments: Iterable<FileWithId | null | undefined>;
}): ReadonlySet<string> | undefined {
  if (!state) {
    return historicalFileIds;
  }
  for (const file of attachments) {
    const fileId = file?.file_id;
    const count = fileId ? state.currentFileCounts.get(fileId) : undefined;
    if (!fileId || !count) {
      continue;
    }
    if (count > 1) {
      state.currentFileCounts.set(fileId, count - 1);
      continue;
    }
    state.currentFileCounts.delete(fileId);
    if (state.originalHistoricalFileIds.has(fileId)) {
      state.historicalFileIds.add(fileId);
    }
  }
  return state.historicalFileIds;
}

export function buildAgentContextAttachmentsByAgentId<TFile extends FileWithId>(
  configs: Iterable<AgentContextAttachmentCarrier<TFile> | null | undefined>,
): Map<string, TFile[]> {
  const attachmentsByAgentId = new Map<string, TFile[]>();
  const visited = new Set<string>();
  const pending = [...configs];

  for (let index = 0; index < pending.length; index++) {
    const config = pending[index];
    if (!config?.id || visited.has(config.id)) {
      continue;
    }
    visited.add(config.id);
    if (config.agentContextAttachments?.length) {
      attachmentsByAgentId.set(config.id, config.agentContextAttachments);
    }
    pending.push(...(config.subagentAgentConfigs ?? []));
    for (const graph of config.subagentGraphConfigs ?? []) {
      pending.push(...(graph.memberConfigs ?? []));
    }
  }

  return attachmentsByAgentId;
}

export function getAgentContextAttachments<TFile extends FileWithId>({
  agentId,
  attachmentsByAgentId,
  excludeFileIds,
}: {
  agentId: string;
  attachmentsByAgentId: AgentContextAttachmentsByAgentId<TFile>;
  excludeFileIds?: Set<string>;
}): TFile[] {
  if (!attachmentsByAgentId) {
    return [];
  }

  const attachments: TFile[] =
    attachmentsByAgentId instanceof Map
      ? (attachmentsByAgentId.get(agentId) ?? [])
      : (attachmentsByAgentId[agentId] ?? []);

  if (!excludeFileIds || excludeFileIds.size === 0) {
    return attachments;
  }

  return attachments.filter((file) => !file?.file_id || !excludeFileIds.has(file.file_id));
}

export function buildAgentScopedAttachmentMap({
  agentIds,
  attachmentsByAgentId,
  sharedRunAttachmentIds,
  req,
  endpoint,
  endpointType,
  endpointsByAgentId,
}: {
  agentIds: string[];
  attachmentsByAgentId: AgentContextAttachmentsByAgentId<IMongoFile>;
  sharedRunAttachmentIds?: Set<string>;
  req?: TurnCaller;
  endpoint?: string | null;
  endpointType?: string | null;
  endpointsByAgentId?: AgentAttachmentEndpointsByAgentId;
}): Map<string, IMongoFile[]> {
  const entries = Array.from(new Set(agentIds.filter(Boolean))).map((agentId) => {
    const agentEndpoint =
      endpointsByAgentId instanceof Map
        ? endpointsByAgentId.get(agentId)
        : endpointsByAgentId?.[agentId];
    const attachments = getAgentContextAttachments({
      agentId,
      attachmentsByAgentId,
      excludeFileIds: sharedRunAttachmentIds,
    }).filter(isModelBoundAttachmentFile);
    return [
      agentId,
      filterFilesByEndpointRuntimeConfig(req?.config, {
        files: attachments,
        endpoint: agentEndpoint?.endpoint ?? endpoint ?? EModelEndpoint.agents,
        endpointType: agentEndpoint?.endpointType ?? endpointType,
        skipTotalSizeLimit: true,
        preserveTextSources: true,
      }),
    ] as const;
  });
  return new Map(entries);
}

type TurnScopeAgent = { id?: string; endpoint?: string | null };

/**
 * The turn's request and primary agent. Work that can outlive the turn, such as a lazy
 * subagent resolved by a background subagent, reads this captured copy: the client's own
 * options are cleared when the turn's request is cleaned up.
 */
export interface AgentTurnScope {
  req?: TurnCaller;
  agent?: TurnScopeAgent | null;
  endpoint?: string | null;
  endpointType?: string | null;
}

export function captureAgentTurnScope({
  req,
  agent,
  endpoint,
  endpointType,
}: AgentTurnScope): AgentTurnScope {
  return { req, agent, endpoint, endpointType };
}

/** The endpoint whose file limits govern the turn: the primary agent's, then the request's. */
export function getTurnScopeEndpoint(scope: AgentTurnScope): string | null | undefined {
  return scope.agent?.endpoint ?? scope.endpoint;
}

/** Agent-scoped context files for `agents`, filtered by each agent's endpoint. */
export function buildTurnScopedAttachmentMap({
  scope,
  agents,
  attachmentsByAgentId,
  sharedRunAttachmentIds,
}: {
  scope: AgentTurnScope;
  agents: ReadonlyArray<TurnScopeAgent | null | undefined>;
  attachmentsByAgentId: AgentContextAttachmentsByAgentId<IMongoFile>;
  sharedRunAttachmentIds?: Set<string>;
}): Map<string, IMongoFile[]> {
  const identified = agents.filter(
    (agent): agent is TurnScopeAgent & { id: string } => agent?.id != null && agent.id !== '',
  );
  return buildAgentScopedAttachmentMap({
    agentIds: identified.map((agent) => agent.id),
    attachmentsByAgentId,
    sharedRunAttachmentIds,
    req: scope.req,
    endpoint: getTurnScopeEndpoint(scope) ?? EModelEndpoint.agents,
    endpointType: scope.endpointType,
    endpointsByAgentId: new Map(
      identified.map((agent) => [
        agent.id,
        {
          endpoint: agent.endpoint,
          endpointType: agent === scope.agent ? scope.endpointType : undefined,
        },
      ]),
    ),
  });
}

/** The turn's cumulative attachment budget: shared files plus every agent's scoped files. */
export function assertTurnScopeLimits({
  scope,
  attachments,
}: {
  scope: AgentTurnScope;
  attachments: Iterable<AttachmentTelemetryFile | null | undefined>;
}): AgentAttachmentStats {
  return assertAgentAttachmentLimits({
    attachments,
    req: scope.req,
    endpoint: getTurnScopeEndpoint(scope),
    endpointType: scope.endpointType,
    countRepeatedExtractedText: true,
    enforceAttachmentCount: false,
    useGlobalContextSizeLimit: true,
  });
}

export async function buildAgentScopedContext({
  agentIds,
  attachmentsByAgentId,
  sharedRunAttachmentIds,
  sharedAttachments = [],
  historicalFileIds,
  req,
  tokenCountFn = countTokens,
  endpoint,
  endpointType,
  endpointsByAgentId,
}: {
  agentIds: string[];
  attachmentsByAgentId: AgentContextAttachmentsByAgentId<IMongoFile>;
  sharedRunAttachmentIds?: Set<string>;
  sharedAttachments?: IMongoFile[];
  historicalFileIds?: ReadonlySet<string>;
  req?: TextCaller;
  tokenCountFn?: TokenCountFn;
  endpoint?: string | null;
  endpointType?: string | null;
  endpointsByAgentId?: AgentAttachmentEndpointsByAgentId;
}): Promise<Map<string, string>> {
  const attachmentEntries = [
    ...buildAgentScopedAttachmentMap({
      agentIds,
      attachmentsByAgentId,
      sharedRunAttachmentIds,
      req,
      endpoint,
      endpointType,
      endpointsByAgentId,
    }),
  ];
  assertAgentAttachmentTopology({
    sharedAttachments,
    scopedAttachmentsByAgentId: new Map(attachmentEntries),
    historicalFileIds,
    req,
    endpoint,
    endpointType,
    endpointsByAgentId,
  });
  const entries = await Promise.all(
    attachmentEntries.map(async ([agentId, attachments]) => {
      if (attachments.length === 0) {
        return [agentId, ''] as const;
      }

      const context = await extractFileContext({
        attachments,
        req,
        tokenCountFn,
      });
      return [agentId, context ?? ''] as const;
    }),
  );

  return new Map(entries.filter(([, context]) => Boolean(context)));
}

type FileAgent = AgentContextAttachmentCarrier<IMongoFile> & { endpoint?: string | null };

/**
 * The text of the files each agent carries itself, by agent ID, for every entry point. A chat turn
 * also passes the files sent with it, so that an agent's own copy of one is not read twice.
 */
export function readAgentFiles(
  agents: readonly FileAgent[],
  {
    scope,
    turn,
    attachmentsByAgentId = buildAgentContextAttachmentsByAgentId(agents),
    endpointsByAgentId = new Map(
      agents.flatMap<[string, { endpoint?: string }]>(({ id, endpoint }) =>
        id ? [[id, { endpoint: endpoint ?? undefined }]] : [],
      ),
    ),
    read = buildAgentScopedContext,
  }: {
    scope: AgentTurnScope;
    turn?: Pick<
      Parameters<typeof buildAgentScopedContext>[0],
      'sharedRunAttachmentIds' | 'sharedAttachments' | 'historicalFileIds'
    >;
    attachmentsByAgentId?: AgentContextAttachmentsByAgentId<IMongoFile>;
    endpointsByAgentId?: AgentAttachmentEndpointsByAgentId;
    read?: typeof buildAgentScopedContext;
  },
): Promise<Map<string, string>> {
  return read({
    ...turn,
    agentIds: agents.flatMap(({ id }) => (id ? [id] : [])),
    attachmentsByAgentId,
    req: scope.req,
    endpoint: getTurnScopeEndpoint(scope),
    endpointType: scope.endpointType,
    endpointsByAgentId,
  });
}
