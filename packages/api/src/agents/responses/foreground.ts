import { z } from 'zod';
import { createChatExpirationDate, createFallbackRetentionDate } from '@librechat/data-schemas';
import {
  ErrorTypes,
  ContentTypes,
  EModelEndpoint,
  TOOL_DISPATCHER_NAME,
  isAllDataRetention,
  isForcedTemporaryRetention,
} from 'librechat-data-provider';
import type {
  IMessage,
  AppConfig,
  FilePlace,
  ResponseTurnWrites,
  IAgentEventActorContextMeta,
} from '@librechat/data-schemas';
import type { PluginNote } from 'librechat-data-provider';
import type { Response as HttpResponse } from 'express';
import type { RequestHandler } from 'express';
import type {
  Response,
  ResponseContext,
  Usage,
  ResponseAccounting,
  FunctionCallItem,
  ResponseStatus,
  ResponseSettings,
} from './types';
import type { TurnConversationRequest, ConversationWriteContext } from '~/conversations/save';
import type { StoredResponseMessage, StoredResponseOutputLayout } from './persistence';
import type { PersistedReply, ReplyAnnouncement } from '~/conversations/announce';
import type { getLangfuseTraceMessageFields } from '~/langfuse/destinations';
import type { GoogleThoughtSignatures } from '~/endpoints/google/signatures';
import type { ConversationCodeEnvironmentDecision } from '~/code/decision';
import type { AgentExecutionEnrollment } from '../remote/lifecycle';
import type { ResponseReasoningReceipt } from './reasoning';
import type { TurnContextRecord } from '../turnContext/pin';
import type { McpIdentityAgent } from '../mcpIdentity';
import type { SkillPrimeContentPart } from '../skills';
import type { Intervention } from '../intervention';
import type { EventTrigger } from '../events/turn';
import type { InternalMessage } from './service';
import type { UsageRecord } from '../meter';
import {
  ResponsePersistenceError,
  selectResponseHistory,
  projectResponseMessage,
  projectResponseInputContent,
  pendingResponseCalls,
} from './persistence';
import {
  responseForwards,
  responseCacheReset,
  responseContextMeta,
  responseSignatures,
  responseUsageRecord,
} from './types';
import { resolveResponseMcpServerNames, resolveInputMcpServerNames } from '../mcpIdentity';
import { resolvePersistableCodeEnvironmentDecision } from '~/code/decision';
import { getContextUpdates, getTurnSentAt } from '../contextUpdates';
import { beforeBlockedTurn, blockedSummary } from '../intervention';
import { getContentFilterError } from '~/middleware/contentFilter';
import { getConversationWriteContext } from '~/conversations/save';
import { captureResponseProjectionState } from './projectionState';
import { isTemporaryTurn } from '~/conversations/retention';
import { getPrivateResponseReasoning } from './reasoning';
import { TURN_CONTEXT_SELECT } from '~/messages/history';
import { sendResponsesErrorResponse } from './service';
import { getSafeErrorMetadata } from '~/utils/errors';
import { describeTextParts } from './annotations';
import { pickReportedSettings } from './settings';
import { storedClientToolCalls } from './stored';
import { storedFinishReason } from './segments';
import { submittedFiles } from './replayItem';

/** Names the conversation of an agent that has no name. */
export const UNTITLED_RESPONSE = 'Open Responses Conversation';

const inputSenders: Record<InternalMessage['role'], string> = {
  user: 'User',
  assistant: 'Agent',
  system: 'System',
};

interface Diagnostics {
  error: (message: string, metadata: ReturnType<typeof getSafeErrorMetadata>) => void;
}

/** Translate only the storage contract's safe error at the HTTP boundary. */
export function withResponsePersistenceErrors(handler: RequestHandler): RequestHandler {
  return async (req, res, next) => {
    try {
      await handler(req, res, next);
    } catch (error) {
      if (!(error instanceof ResponsePersistenceError)) throw error;
      sendResponsesErrorResponse(res, error.status, error.message, 'server_error', error.code);
    }
  };
}

/** What web chat stores beside the text of a person's message. */
export interface WebMessageExtras {
  files?: { file_id: string }[];
  quotes?: string[];
  trigger?: EventTrigger;
  pluginContext?: PluginNote[];
}

/** Reads the extras of a stored message. */
function readWebExtras({
  files,
  quotes,
  trigger,
}: Pick<IMessage, 'files' | 'quotes' | 'trigger'>): WebMessageExtras {
  const known = (files ?? []).flatMap((file) =>
    file != null &&
    typeof file === 'object' &&
    'file_id' in file &&
    typeof file.file_id === 'string'
      ? [{ file_id: file.file_id }]
      : [],
  );
  return {
    ...(known.length && { files: known }),
    ...(quotes?.length && { quotes }),
    ...(trigger && { trigger }),
  };
}

export interface ResponseHistoryMessage
  extends StoredResponseMessage,
    Pick<
      IMessage,
      | 'sender'
      | 'files'
      | 'quotes'
      | 'trigger'
      | 'pluginContext'
      | 'providerBlock'
      | 'contextUpdates'
      | 'contextAnchor'
      | 'tokenCount'
    > {
  content?: unknown;
  metadata?: Record<string, unknown>;
  contextMeta?: Partial<IAgentEventActorContextMeta>;
  responseFileReplay?: string;
  expiredAt?: Date | null;
  createdAt?: Date | string;
  isUserSubmitted?: boolean;
  userSubmittedPaths?: string[];
  userSubmittedMessageFieldPaths?: { path: string; field: string }[];
}

export type ForegroundHistoryMessage = InternalMessage &
  Pick<
    ResponseHistoryMessage,
    | 'messageId'
    | 'isCreatedByUser'
    | 'text'
    | 'contextMeta'
    | 'createdAt'
    | 'metadata'
    | 'tokenCount'
    | 'contextUpdates'
    | 'contextAnchor'
    | 'isUserSubmitted'
    | 'userSubmittedPaths'
    | 'userSubmittedMessageFieldPaths'
  > &
  WebMessageExtras & {
    pendingClientCalls?: FunctionCallItem[];
    responseReasoning?: ResponseReasoningReceipt[];
  };

const responseOrigin = z.object({ responseId: z.string(), callIds: z.array(z.string()).min(1) });

function internalHistoryContent(message: ResponseHistoryMessage): InternalMessage['content'] {
  if (!Array.isArray(message.content)) return message.text ?? '';
  const content: Exclude<InternalMessage['content'], string> = [];
  for (const part of message.content) {
    if (
      part == null ||
      typeof part !== 'object' ||
      !('type' in part) ||
      typeof part.type !== 'string' ||
      ('text' in part && typeof part.text !== 'string')
    )
      throw new ResponsePersistenceError();
    if (
      part.type === ContentTypes.TOOL_CALL &&
      'tool_call' in part &&
      part.tool_call != null &&
      typeof part.tool_call === 'object'
    ) {
      const call = part.tool_call;
      if (
        !message.isUserSubmitted &&
        !message.isCreatedByUser &&
        'clientToolCall' in call &&
        call.clientToolCall === true &&
        (!('output' in call) || call.output == null)
      )
        continue;
    }
    content.push(part);
  }
  return content;
}

function matchesClientCalls(
  content: InternalMessage['content'],
  calls: FunctionCallItem[],
): boolean {
  if (!Array.isArray(content) || content.length < calls.length) return false;
  return calls.every((call, index) => {
    const part = content[index];
    if (part.type !== ContentTypes.TOOL_CALL || !('tool_call' in part)) return false;
    const tool = part.tool_call;
    return (
      tool != null &&
      tool.id === call.call_id &&
      tool.name === call.name &&
      tool.args === call.arguments &&
      tool.output != null
    );
  });
}

export function bindStoredClientResults(
  inputs: InternalMessage[],
  history: ForegroundHistoryMessage[],
  parent: string,
): InternalMessage[] {
  const source = history[history.length - 1];
  const first = inputs[0];
  if (
    source?.messageId !== parent ||
    !source.pendingClientCalls?.length ||
    first?.role !== 'assistant' ||
    !matchesClientCalls(first.content, source.pendingClientCalls)
  )
    return inputs;
  return [
    {
      ...first,
      clientToolOrigin: {
        responseId: parent,
        callIds: source.pendingClientCalls.map((call) => call.call_id),
      },
    },
    ...inputs.slice(1),
  ];
}

function withoutBlockedTurns(rows: ResponseHistoryMessage[]): ResponseHistoryMessage[] {
  if (!rows.some((row) => row.providerBlock)) return rows;
  const byId = new Map(rows.map((row) => [row.messageId, row]));
  const skipped = new Set<string>();
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (!row.providerBlock || row.isCreatedByUser || skipped.has(row.messageId)) continue;
    skipped.add(row.messageId);
    beforeBlockedTurn(row, byId, skipped);
  }
  return rows.flatMap((row): ResponseHistoryMessage[] => {
    if (!skipped.has(row.messageId)) return [row];
    const summary = blockedSummary(row);
    return summary ? [summary] : [];
  });
}

function historyRole(message: ResponseHistoryMessage): InternalMessage['role'] {
  const role = message.isUserSubmitted ? message.metadata?.responseInputRole : undefined;
  if (role === 'system' || role === 'assistant') return role;
  return message.isCreatedByUser ? 'user' : 'assistant';
}

/** A lookup outage is not an empty conversation; model history must fail closed. */
const reasoningLayout = z.object({ outputLayout: z.array(z.unknown()) });
const reasoningEntry = z.object({
  type: z.literal('reasoning'),
  id: z.string(),
  encryptedContent: z.string().startsWith('lc_reason_1.').max(1024000),
});

export async function loadForegroundResponseHistory(
  input: {
    conversationId: string;
    userId: string;
    previousResponseId?: string;
    ownBranch?: boolean;
    /** Also reads what the messages announced to the model (`promptCache.stableContext`). */
    withContext?: boolean;
    /** Receives the unfiltered branch tip for durable ancestry before stopped turns are omitted. */
    onBranchTip?: (messageId: string) => void;
  },
  deps: {
    getMessages: (
      query: {
        conversationId: string;
        user: string;
        messageId?: { $in: string[] };
      },
      select?: string,
    ) => Promise<ResponseHistoryMessage[] | null>;
  },
): Promise<ForegroundHistoryMessage[]> {
  try {
    const query = { conversationId: input.conversationId, user: input.userId };
    const branch = selectResponseHistory(
      (await deps.getMessages(
        query,
        '+providerBlock' + (input.withContext ? TURN_CONTEXT_SELECT : ''),
      )) ?? [],
      input.previousResponseId,
      input.ownBranch,
    );
    if ((input.ownBranch || input.previousResponseId?.startsWith('resp_')) && branch.length === 0)
      throw new ResponsePersistenceError();
    const branchTip = branch[branch.length - 1]?.messageId;
    const messages = withoutBlockedTurns(branch);
    // A source can hold a whole document, and the branch is known only after the first read. So
    // the private bytes come in a second one, for that branch, and only when it has files.
    const replayIds = messages
      .filter((m) => m.isUserSubmitted && m.metadata?.responseHasFileReplay === true)
      .map((m) => m.messageId);
    const envelopes = new Map<string, string>();
    if (replayIds.length) {
      const rows = await deps.getMessages(
        { conversationId: input.conversationId, user: input.userId, messageId: { $in: replayIds } },
        'messageId expiredAt +responseFileReplay',
      );
      for (const row of rows ?? [])
        if (
          row.responseFileReplay &&
          (row.expiredAt == null || row.expiredAt.getTime() > Date.now())
        )
          envelopes.set(row.messageId, row.responseFileReplay);
      if (replayIds.some((id) => !envelopes.has(id))) throw new ResponsePersistenceError();
    }
    const sources = new Map<string, FunctionCallItem[]>();
    if (branchTip) input.onBranchTip?.(branchTip);
    return messages.map((message) => {
      const content = internalHistoryContent(message);
      const calls =
        Array.isArray(message.content) && message.metadata?.responseReceipt
          ? storedClientToolCalls({ ...message, content: message.content })
          : undefined;
      if (calls?.length) sources.set(message.messageId, calls);
      const origin =
        message.isUserSubmitted === true
          ? responseOrigin.safeParse(message.metadata?.responseClientToolOrigin)
          : undefined;
      const source =
        origin?.success && origin.data.responseId === message.parentMessageId
          ? sources.get(origin.data.responseId)
          : undefined;
      const verified =
        origin?.success &&
        source &&
        source.length === origin.data.callIds.length &&
        source.every((call, index) => call.call_id === origin.data.callIds[index]) &&
        matchesClientCalls(content, source)
          ? origin.data
          : undefined;
      const layout =
        !message.isUserSubmitted && !message.isCreatedByUser
          ? reasoningLayout.safeParse(message.metadata?.responseReceipt)
          : undefined;
      const responseReasoning = layout?.success
        ? layout.data.outputLayout.flatMap((item) => {
            const parsed = reasoningEntry.safeParse(item);
            return parsed.success
              ? [{ id: parsed.data.id, encrypted_content: parsed.data.encryptedContent }]
              : [];
          })
        : [];
      return {
        ...(responseReasoning.length && { responseReasoning }),
        role: historyRole(message),
        ...(envelopes.has(message.messageId) && {
          responseFileReplay: envelopes.get(message.messageId),
        }),
        content,
        ...(calls?.length && { pendingClientCalls: calls }),
        ...(verified && { clientToolOrigin: verified }),
        ...(message.contextMeta &&
          !message.isUserSubmitted &&
          !message.isCreatedByUser && { contextMeta: message.contextMeta }),
        ...(message.metadata?.thoughtSignatures != null && {
          metadata: { thoughtSignatures: message.metadata.thoughtSignatures },
        }),
        messageId: message.messageId,
        isCreatedByUser: message.isCreatedByUser === true,
        ...(message.createdAt && { createdAt: message.createdAt }),
        ...(message.isCreatedByUser && !message.isUserSubmitted && readWebExtras(message)),
        ...(input.withContext && {
          tokenCount: message.tokenCount,
          contextUpdates: message.contextUpdates,
          contextAnchor: message.contextAnchor,
        }),
        ...(message.isCreatedByUser &&
          message.pluginContext?.length && { pluginContext: message.pluginContext }),
        ...(message.text !== undefined && { text: message.text }),
        ...(typeof message.isUserSubmitted === 'boolean' && {
          isUserSubmitted: message.isUserSubmitted,
        }),
        ...(message.userSubmittedPaths && { userSubmittedPaths: message.userSubmittedPaths }),
        ...(message.userSubmittedMessageFieldPaths && {
          userSubmittedMessageFieldPaths: message.userSubmittedMessageFieldPaths,
        }),
      };
    });
  } catch {
    throw new ResponsePersistenceError();
  }
}

/** Keep accounting beside canonical message content, without a second copy of private output. */
export function projectStoredResponseMessage(
  response: Response,
  parentMessageId: string,
  mcpServerNames?: Readonly<Record<string, string>>,
  privateReasoning: ResponseReasoningReceipt[] = getPrivateResponseReasoning(response),
  /** The API key that receives this answer. */
  keyId?: string,
  /** The skills that the person picked for this turn, shown before the answer as in web chat. */
  skillCards?: readonly SkillPrimeContentPart[],
): ReturnType<typeof projectResponseMessage> & {
  parentMessageId: string;
  contextMeta?: IAgentEventActorContextMeta;
  metadata: UsageRecord & {
    promptCacheReset?: string[];
    thoughtSignatures?: GoogleThoughtSignatures;
    responseReceipt: Pick<Response, 'accounting' | 'usage' | 'status' | 'error' | 'background'> & {
      keyId?: string;
      toolsJson?: string;
      settings?: Partial<ResponseSettings>;
      incompleteDetails?: Response['incomplete_details'];
      previousResponseId: Response['previous_response_id'];
      createdAt: number;
      completedAt: number | null;
      outputLayout: StoredResponseOutputLayout[];
    };
  };
} {
  const pending = pendingResponseCalls(response);
  const message = projectResponseMessage(response, mcpServerNames);
  const settings = pickReportedSettings(response);
  if (skillCards) message.content.unshift(...skillCards);
  // The chat says why it ended, as after a failed answer there.
  if (response.status === 'failed' && response.error) {
    const { code, message: text } = response.error;
    /** The chat has words of its own for it, in the language of its reader. */
    const error = code === ErrorTypes.FILE_UNAVAILABLE ? JSON.stringify({ type: code }) : text;
    message.content.push({ type: ContentTypes.ERROR, error });
  }
  return {
    ...message,
    ...(response[responseContextMeta] && { contextMeta: response[responseContextMeta] }),
    parentMessageId,
    metadata: {
      ...(response[responseCacheReset] && { promptCacheReset: response[responseCacheReset] }),
      ...(response[responseSignatures] && { thoughtSignatures: response[responseSignatures] }),
      ...response[responseUsageRecord],
      responseReceipt: {
        ...(keyId && { keyId }),
        ...(response.tools?.length && { toolsJson: JSON.stringify(response.tools) }),
        ...(settings && { settings }),
        outputLayout: response.output
          .flatMap((item): StoredResponseOutputLayout[] => {
            const cut = item.status === 'incomplete' && { status: item.status };
            if (item.type === 'reasoning') {
              const { id, encrypted_content: encryptedContent } = item;
              return encryptedContent?.startsWith('lc_reason_1.')
                ? [{ type: 'reasoning', id, encryptedContent, ...cut }]
                : [];
            }
            return [
              {
                id: item.id,
                type: item.type,
                ...cut,
                ...(item.type === 'message'
                  ? describeTextParts(item.content)
                  : {
                      callId: item.call_id,
                      ...(item.type === 'function_call' && pending.has(item.call_id)
                        ? { pendingClientTool: true }
                        : {}),
                      ...(item.type === 'function_call' &&
                        item.name !== TOOL_DISPATCHER_NAME &&
                        response[responseForwards]?.has(item.call_id) && { forwarded: true }),
                    }),
              },
            ];
          })
          .concat(
            privateReasoning.map(
              (receipt): StoredResponseOutputLayout => ({
                type: 'reasoning',
                id: receipt.id,
                encryptedContent: receipt.encrypted_content,
                privateReasoning: true,
              }),
            ),
          ),
        ...(response.accounting && { accounting: response.accounting }),
        status: response.status,
        error: response.error,
        ...(response.incomplete_details && { incompleteDetails: response.incomplete_details }),
        background: response.background,
        usage: response.usage,
        previousResponseId: response.previous_response_id,
        createdAt: response.created_at,
        completedAt: response.completed_at,
      },
    },
  };
}

export async function saveForegroundResponseInputs<WriteContext>(
  input: {
    context: WriteContext;
    conversationId: string;
    messages: (InternalMessage & {
      messageId: string;
      parentMessageId: string;
      pluginContext?: PluginNote[];
    })[];
    agentId: string;
    /** The turn, when its prompt can state when its messages were sent. */
    turn?: Parameters<typeof getTurnSentAt>[0];
    mcpServerNamesByIndex?: ReadonlyArray<Readonly<Record<string, string>> | undefined>;
  },
  deps: {
    saveMessage: (
      context: WriteContext,
      message: {
        messageId: string;
        conversationId: string;
        parentMessageId: string;
        isCreatedByUser: boolean;
        isUserSubmitted: true;
        metadata: {
          responseInputRole: InternalMessage['role'];
          responseHasFileReplay?: true;
          responseClientToolOrigin?: InternalMessage['clientToolOrigin'];
        };
        text: string;
        pluginContext?: PluginNote[];
        content: Exclude<InternalMessage['content'], string>;
        sender: string;
        endpoint: string;
        model: string;
      },
      options: {
        context: string;
        responseFileReplay?: string;
        namedFiles?: readonly FilePlace[];
        createdAtOnInsert?: Date;
        contextUpdates?: IMessage['contextUpdates'];
      },
    ) => Promise<unknown>;
  },
): Promise<void> {
  for (let index = 0; index < input.messages.length; index++) {
    const message = input.messages[index];
    const mcpServerNames = input.mcpServerNamesByIndex?.[index];
    const sentAt = getTurnSentAt(input.turn, index);
    const contextUpdates = getContextUpdates(input.turn, message.messageId);
    await requireResponseStorageWrite(
      deps.saveMessage(
        input.context,
        {
          messageId: message.messageId,
          conversationId: input.conversationId,
          parentMessageId: message.parentMessageId,
          isCreatedByUser: message.role === 'user',
          isUserSubmitted: true,
          metadata: {
            responseInputRole: message.role,
            ...(message.responseFileReplay && { responseHasFileReplay: true as const }),
            ...(message.clientToolOrigin && { responseClientToolOrigin: message.clientToolOrigin }),
          },
          text:
            typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
          content:
            typeof message.content === 'string'
              ? [{ type: ContentTypes.TEXT, text: message.content }]
              : projectResponseInputContent(
                  message.content,
                  message.clientToolOrigin,
                  mcpServerNames,
                ),
          ...(message.pluginContext?.length && { pluginContext: message.pluginContext }),
          sender: inputSenders[message.role],
          endpoint: EModelEndpoint.agents,
          model: input.agentId,
        },
        {
          context: 'Responses API - save response input',
          ...(sentAt && { createdAtOnInsert: sentAt }),
          ...(contextUpdates && { contextUpdates }),
          ...(message.responseFileReplay && { responseFileReplay: message.responseFileReplay }),
          ...(message[submittedFiles] && { namedFiles: message[submittedFiles] }),
        },
      ),
      { messageId: message.messageId, conversationId: input.conversationId },
    );
  }
}

export interface ForegroundResponseFailure {
  status: 409 | 503;
  code: 'response_execution_cancelled' | 'response_execution_unavailable';
  message: string;
}

interface ForegroundTerminalFrame<Saved> {
  response: Response;
  save: (response: Response) => Promise<Saved>;
  prepare?: (response: Response) => Promise<string>;
  afterCommit?: (response: Response) => Promise<void>;
  afterStore?: (saved: Saved) => Promise<void>;
  publish: (response: Response) => void;
  fail: (failure: ForegroundResponseFailure) => void;
}

/** What saves a turn and announces its reply, known before the run has any output. */
export type OpenResponseTurn = Required<
  Pick<ForegroundTerminalFrame<unknown>, 'prepare' | 'afterCommit'>
> & {
  /** Stores the turn of a run that failed, in a conversation that is written while it is answered. */
  saveFailed: (error: unknown) => Promise<void>;
};

export interface ForegroundResponseTerminal<Saved> {
  /** Names the turn of a run that starts now, so that it is kept if it is stopped or fails. */
  open: (turn: OpenResponseTurn) => void;
  onSettlementError: (error: unknown) => void;
  beforeSettle: (
    execution: Pick<AgentExecutionEnrollment, 'signal' | 'track' | 'trackCompletionWrite'>,
    error: unknown,
  ) => void;
  stage: (frame: ForegroundTerminalFrame<Saved>) => void;
  afterSettle: (
    execution: Pick<AgentExecutionEnrollment, 'terminalOutcome'>,
    error: unknown,
  ) => Promise<void>;
}

export interface ResponseTerminalCompletion<Execution = AgentExecutionEnrollment> {
  /** Required storage finished; persist a proposal while the provider still owns cleanup. */
  prepare: (response: Response, turnJSON?: string) => Promise<void>;
  /** Keeps the output of a run that was stopped, while the provider still owns cleanup, and with
   *  `prepareTurn` its turn in the conversation. */
  prepareStopped: (prepareTurn?: OpenResponseTurn['prepare']) => Promise<void>;
  /** Keeps the output and the turn of a run that failed, for the end that `afterSettle` stores. */
  keepFailed: (error: unknown, prepareTurn: OpenResponseTurn['prepare']) => Promise<void>;
  afterSettle: (execution: Execution, error: unknown) => Promise<Response | void>;
}

/** Legacy storage can resolve absence/error records; those are not successful persistence. */
export async function requireResponseStorageWrite<Result>(
  operation: Promise<Result>,
  identity: { conversationId: string; messageId?: string },
): Promise<Result> {
  const value = await operation;
  if (
    value == null ||
    typeof value !== 'object' ||
    !('conversationId' in value) ||
    value.conversationId !== identity.conversationId ||
    (identity.messageId != null &&
      (!('messageId' in value) || value.messageId !== identity.messageId))
  )
    throw new ResponsePersistenceError();
  return value;
}

/** Persist while the provider owns cleanup; render only after the host confirms drain. */
export function createResponseTerminal<
  Saved,
  Execution extends Pick<AgentExecutionEnrollment, 'terminalOutcome'> = Pick<
    AgentExecutionEnrollment,
    'terminalOutcome'
  >,
>({
  context,
  requestedStore,
  logger,
  completion,
}: {
  context: ResponseContext;
  requestedStore?: boolean;
  logger: Diagnostics;
  completion?: ResponseTerminalCompletion<Execution>;
}): Omit<ForegroundResponseTerminal<Saved>, 'afterSettle'> & {
  afterSettle: (execution: Execution, error: unknown) => Promise<ResponseStatus | void>;
} {
  let staged: ForegroundTerminalFrame<Saved> | undefined;
  let opened: OpenResponseTurn | undefined;
  let stopped = false;
  let keptFailure = false;
  let phase: 'open' | 'staged' | 'prepared' | 'done' = 'open';
  const fail = (cancelled = false): void => {
    const frame = staged;
    staged = undefined;
    phase = 'done';
    if (completion) return;
    frame?.fail(
      cancelled
        ? {
            status: 409,
            code: 'response_execution_cancelled',
            message: 'Response execution was cancelled.',
          }
        : {
            status: 503,
            code: 'response_execution_unavailable',
            message: 'Response execution is unavailable. Please try again.',
          },
    );
  };
  const persist = async (frame: ForegroundTerminalFrame<Saved>): Promise<void> => {
    if (completion) {
      if (!frame.prepare) throw new ResponsePersistenceError();
      try {
        const turnJSON = await frame.prepare(frame.response);
        await completion.prepare({ ...frame.response, store: true }, turnJSON);
      } catch (error) {
        logger.error('[Responses API] Error preparing response', getSafeErrorMetadata(error));
        throw new ResponsePersistenceError();
      }
      return;
    }
    let saved: { value: Saved } | undefined;
    try {
      saved = { value: await frame.save(frame.response) };
      context.stored = true;
    } catch (saveError) {
      logger.error('[Responses API] Error saving response', getSafeErrorMetadata(saveError));
      if (completion) throw new ResponsePersistenceError();
    }
    if (!saved) return;
    if (frame.afterStore) {
      try {
        await frame.afterStore(saved.value);
      } catch (notificationError) {
        logger.error(
          '[Responses API] Error announcing stored response',
          getSafeErrorMetadata(notificationError),
        );
      }
    }
  };
  return {
    open(turn: OpenResponseTurn): void {
      opened = turn;
    },
    onSettlementError(error: unknown): void {
      logger.error('[Responses API] Failed to settle execution', getSafeErrorMetadata(error));
      fail();
    },
    stage(frame: ForegroundTerminalFrame<Saved>): void {
      if (phase !== 'open') throw new Error('Response terminal result was already staged');
      staged = frame;
      phase = 'staged';
    },
    beforeSettle(
      execution: Pick<AgentExecutionEnrollment, 'signal' | 'track' | 'trackCompletionWrite'>,
      error: unknown,
    ): void {
      if (completion && execution.signal.aborted) {
        staged = undefined;
        stopped = true;
        phase = 'done';
        execution.track(
          completion.prepareStopped(opened?.prepare).catch((stopError) => {
            logger.error(
              '[Responses API] Error keeping stopped output',
              getSafeErrorMetadata(stopError),
            );
          }),
        );
        return;
      }
      if (!staged) {
        if (error == null || execution.signal.aborted || !opened) return;
        if (!completion && requestedStore !== true) return;
        // What the content policy refuses is not stored, as in web chat.
        if (getContentFilterError(error)) return;
        const kept = completion
          ? completion.keepFailed(error, opened.prepare)
          : opened.saveFailed(error);
        execution.track(
          kept.then(
            () => {
              keptFailure = true;
            },
            (saveError) => {
              logger.error(
                '[Responses API] Error keeping a failed turn',
                getSafeErrorMetadata(saveError),
              );
            },
          ),
        );
        return;
      }
      if (phase !== 'staged') throw new Error('Response persistence was already prepared');
      phase = 'prepared';
      context.stored = false;
      if ((!completion && requestedStore !== true) || error != null || execution.signal.aborted)
        return;
      const frame = staged;
      if (!completion && pendingResponseCalls(frame.response).size > 0) {
        execution.trackCompletionWrite(() => persist(frame));
        return;
      }
      // Account/conversation cleanup must still see this generation until all data writes finish.
      execution.track(persist(staged));
    },
    async afterSettle(execution: Execution, error: unknown): Promise<ResponseStatus | void> {
      if (completion) {
        const canonical = await completion.afterSettle(execution, error);
        // A run that was stopped before it wrote anything has no reply to announce.
        const afterCommit = stopped
          ? canonical?.output.length && opened?.afterCommit
          : (staged ?? (keptFailure ? opened : undefined))?.afterCommit;
        if (canonical && afterCommit) {
          try {
            await afterCommit(canonical);
          } catch (notificationError) {
            logger.error(
              '[Responses API] Error announcing stored response',
              getSafeErrorMetadata(notificationError),
            );
          }
        }
        staged = undefined;
        phase = 'done';
        return canonical ? canonical.status : undefined;
      }
      if (!staged) return;
      if (phase !== 'prepared' || error != null || execution.terminalOutcome !== 'complete') {
        fail(execution.terminalOutcome === 'aborted');
        return;
      }
      const frame = staged;
      staged = undefined;
      phase = 'done';
      frame.publish({ ...frame.response, store: context.stored === true });
    },
  };
}

interface CompletionRequest
  extends Omit<TurnConversationRequest, 'config' | 'resolvedConversation'> {
  config?: AppConfig;
  resolvedConversation?:
    | (ReturnType<typeof resolvePersistableCodeEnvironmentDecision> & {
        conversationId?: string;
        isTemporary?: boolean;
        expiredAt?: Date;
      })
    | null;
}
type InputMessage = Parameters<
  Parameters<typeof saveForegroundResponseInputs<ConversationWriteContext>>[1]['saveMessage']
>[1];
type OutputMessage = ReturnType<typeof projectStoredResponseMessage> & {
  messageId: string;
  conversationId: string;
  isCreatedByUser: false;
  sender: string;
  endpoint: string;
  model: string;
  finish_reason: string;
  tokenCount?: number;
  attachments?: unknown[];
};
interface StoredReply extends PersistedReply {
  conversationId: string;
  messageId: string;
}
export interface ResponsePersistenceDependencies {
  saveMessage: (
    context: ConversationWriteContext,
    message: InputMessage | OutputMessage,
    options: { context: string; createdAtOnInsert?: Date; providerBlock?: string },
  ) => Promise<StoredReply | null>;
  saveConvo: (
    context: ConversationWriteContext,
    fields: ReturnType<typeof resolvePersistableCodeEnvironmentDecision> & {
      conversationId: string;
      endpoint: string;
      agent_id: string;
      title?: string;
      model?: string | null;
    },
    options: {
      context: string;
      titleSource: 'initial';
      initialAgentId: string | null;
      createdAtOnInsert?: Date;
    },
  ) => Promise<unknown>;
  announceReply: (announcement: ReplyAnnouncement) => Promise<unknown>;
  /** The title of the conversation this turn creates. A stored conversation keeps its own. */
  resolveTitle: (request: CompletionRequest, candidate: string) => string | null;
  traceFields: typeof getLangfuseTraceMessageFields;
}

/** The shared turn's storage and transport inputs; terminal ownership is selected separately. */
export interface ResponseStageInput {
  intervention?: Intervention | (() => Intervention | undefined);
  terminal: Pick<ForegroundResponseTerminal<StoredReply>, 'stage'>;
  request: CompletionRequest;
  response: Response;
  conversationId: string;
  agentId: string;
  /** The API key that asked, kept with the answer it receives. */
  keyId?: string;
  agent: { id?: string; name?: string | null; model?: string | null };
  codeEnvironmentDecision?: ConversationCodeEnvironmentDecision;
  messages: (InternalMessage & { messageId: string; parentMessageId: string })[];
  parentMessageId: string;
  visibleOutputTokens?: number;
  mcpIdentityRoots?: readonly (McpIdentityAgent | null | undefined)[];
  mcpServerNames?: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
  clientToolNames?: ReadonlySet<string>;
  /** The skills that the person picked for this turn, which the next one reads again. */
  skillCards?: readonly SkillPrimeContentPart[];
  /** What this turn told the model and the next one starts from. */
  turnContext?: TurnContextRecord;
  /** The files the run made, once they are saved; nothing when it made none. */
  files?: () => Promise<unknown[] | undefined>;
  /** Whether the messages of the turn are stored already. Nothing when no write of them began. */
  asked?: () => Promise<boolean> | undefined;
  /** Told once the turn is in its conversation, finished or paused. Must not throw. */
  onStored?: (response: Response) => void;
  transport:
    | { type: 'json'; response: HttpResponse }
    | {
        type: 'stream';
        response: HttpResponse;
        finalize: (usage?: Usage, accounting?: ResponseAccounting, response?: Response) => void;
        fail: Parameters<ForegroundResponseTerminal<StoredReply>['stage']>[0]['fail'];
      };
}

/** Only missing, immutable projection facts; private output stays in the terminal receipt. */
export interface ResponseTurnIntent {
  providerBlock?: string;
  projectionState?: ReturnType<typeof captureResponseProjectionState>;
  version: 1 | 2 | 3;
  inputs: {
    index: number;
    messageId: string;
    parentMessageId: string;
    clientToolOrigin?: InternalMessage['clientToolOrigin'];
    responseFileReplay?: string;
    mcpServerNames?: Record<string, string>;
    /** When it was sent, if the prompt states that. Absent in older intents. */
    sentAt?: string;
    /** The changes that the prompt announced with it. Absent in older intents. */
    contextUpdates?: IMessage['contextUpdates'];
  }[];
  parentMessageId: string;
  mcpServerNames?: Record<string, string>;
  context: Omit<ResponseTurnWrites['context'], 'expiredAt'> & { expiredAt?: string };
  conversation: ResponseTurnWrites['conversation'];
  initialAgentId: string | null;
  /** The start of the conversation, when its prompts are dated by it. Absent in older intents. */
  conversationCreatedAt?: string;
  trace: {
    langfuseCentralTraceExportEnabled?: boolean;
    langfuseSampled?: boolean;
    langfuseDestinationIds?: string[];
    langfuseRunId?: string;
  };
  visibleOutputTokens?: number;
  skillCards?: readonly SkillPrimeContentPart[];
  attachments?: unknown[];
}

export function createResponsePersistence(
  {
    request,
    conversationId,
    agentId,
    keyId,
    agent,
    codeEnvironmentDecision,
    messages,
    intervention,
    parentMessageId,
    visibleOutputTokens,
    mcpIdentityRoots,
    mcpServerNames,
    clientToolNames,
    skillCards,
    turnContext,
    files,
    asked,
  }: Omit<ResponseStageInput, 'terminal' | 'response' | 'transport' | 'onStored'>,
  deps: ResponsePersistenceDependencies,
) {
  const context = getConversationWriteContext(request);
  const readIntervention = (): Intervention | undefined =>
    typeof intervention === 'function' ? intervention() : intervention;
  /** Saved as the time the conversation starts, so its next turn is dated the same. */
  const { conversationCreatedAt } = request;
  const resolveOutputServerNames = (result: Response): Record<string, string> | undefined =>
    mcpIdentityRoots?.length || mcpServerNames
      ? resolveResponseMcpServerNames({
          response: result,
          roots: mcpIdentityRoots ?? [],
          liveServerNames: mcpServerNames,
        })
      : undefined;
  const inputServerNamesByIndex = mcpIdentityRoots?.length
    ? messages.map((message) =>
        resolveInputMcpServerNames({
          content: message.content,
          roots: mcpIdentityRoots,
          excludeToolNames: clientToolNames,
        }),
      )
    : undefined;
  const conversationFields = () => {
    const title = deps.resolveTitle(request, agent.name || UNTITLED_RESPONSE);
    return {
      conversationId,
      endpoint: EModelEndpoint.agents,
      agent_id: agentId,
      ...resolvePersistableCodeEnvironmentDecision({
        conversationId,
        decision: codeEnvironmentDecision,
        conversation:
          request.resolvedConversation?.conversationId != null
            ? {
                conversationId: request.resolvedConversation.conversationId,
                codeEnvironmentMode: request.resolvedConversation.codeEnvironmentMode,
                codeWorkspaces: request.resolvedConversation.codeWorkspaces,
              }
            : undefined,
      }),
      ...(title != null && { title }),
      model: agent.model,
    };
  };
  /** Without its anchor the next turn starts from a new one, which costs a prompt cache but no
   *  answer, so a failure, which is logged, does not fail the turn. */
  const storeAnchor = async () => turnContext?.storeAnchor().catch(() => undefined);
  return {
    /** `saved`: the questions and files of the turn are stored already, as after a pause. */
    async prepare(result: Response, { saved = false }: { saved?: boolean } = {}): Promise<string> {
      const interfaceConfig = context.interfaceConfig;
      const isTemporary =
        isForcedTemporaryRetention(interfaceConfig?.retentionMode) || context.isTemporary;
      let expiredAt = context.expiredAt;
      if (
        !expiredAt &&
        (isTemporary === true || isAllDataRetention(interfaceConfig?.retentionMode))
      ) {
        try {
          expiredAt = createChatExpirationDate(interfaceConfig, isTemporary);
        } catch {
          expiredAt = createFallbackRetentionDate();
        }
      }
      const outputServerNames = resolveOutputServerNames(result);
      const attachments = saved ? undefined : await files?.();
      const inputs = saved ? [] : messages;
      const intent: ResponseTurnIntent = {
        version: inputs.some((m) => m.responseFileReplay) ? 3 : 2,
        providerBlock: readIntervention(),
        projectionState: captureResponseProjectionState(result),
        inputs: inputs.map((message, index) => {
          const inputServerNames = inputServerNamesByIndex?.[index];
          const sentAt = getTurnSentAt(request, index);
          const contextUpdates = getContextUpdates(request, message.messageId);
          return {
            index,
            ...(contextUpdates && { contextUpdates }),
            ...(sentAt && { sentAt: sentAt.toISOString() }),
            ...(message.responseFileReplay && { responseFileReplay: message.responseFileReplay }),
            messageId: message.messageId,
            parentMessageId: message.parentMessageId,
            ...(message.clientToolOrigin && { clientToolOrigin: message.clientToolOrigin }),
            ...(inputServerNames && { mcpServerNames: inputServerNames }),
          };
        }),
        parentMessageId,
        ...(outputServerNames && { mcpServerNames: outputServerNames }),
        context: {
          userId: context.userId,
          isTemporary,
          ...(expiredAt ? { expiredAt: expiredAt.toISOString() } : {}),
          ...(interfaceConfig
            ? {
                interfaceConfig: {
                  retentionMode: interfaceConfig.retentionMode,
                  temporaryChatRetention: interfaceConfig.temporaryChatRetention,
                  generalChatRetention: interfaceConfig.generalChatRetention,
                },
              }
            : {}),
        },
        conversation: conversationFields(),
        initialAgentId: agent.id === agentId ? agentId : null,
        ...(conversationCreatedAt && { conversationCreatedAt }),
        trace: await deps.traceFields(request.config, result.id, {
          isTemporary: isTemporaryTurn(request),
          agentId: agent.id,
        }),
        visibleOutputTokens,
        ...(skillCards && { skillCards }),
        ...(attachments && { attachments }),
      };
      return JSON.stringify(intent);
    },
    async completeCanonical(result: Response): Promise<void> {
      await storeAnchor();
      await deps.announceReply({
        userId: request.user?.id,
        conversationId,
        reply: {
          messageId: result.id,
          ...projectStoredResponseMessage(
            result,
            parentMessageId,
            resolveOutputServerNames(result),
            undefined,
            keyId,
            skillCards,
          ),
          isTemporary: isTemporaryTurn(request),
        },
        context: 'Responses API - announce canonical reply',
      });
    },
    async saveConversation(): Promise<void> {
      await asked?.();
      await requireResponseStorageWrite(
        deps.saveConvo(context, conversationFields(), {
          context: 'Responses API - save conversation',
          titleSource: 'initial',
          initialAgentId: agent.id === agentId ? agentId : null,
          ...(conversationCreatedAt && { createdAtOnInsert: new Date(conversationCreatedAt) }),
        }),
        { conversationId },
      );
    },
    async saveInput(): Promise<void> {
      if (await asked?.()) return;
      await saveForegroundResponseInputs(
        {
          context,
          conversationId,
          messages,
          agentId,
          turn: request,
          ...(inputServerNamesByIndex ? { mcpServerNamesByIndex: inputServerNamesByIndex } : {}),
        },
        { saveMessage: deps.saveMessage },
      );
      await storeAnchor();
    },
    async saveOutput(result: Response): Promise<StoredReply> {
      const attachments = await files?.();
      const traceFields = await deps.traceFields(request.config, result.id, {
        isTemporary: isTemporaryTurn(request),
        agentId: agent.id,
      });
      return requireResponseStorageWrite(
        deps.saveMessage(
          context,
          {
            messageId: result.id,
            conversationId,
            ...projectStoredResponseMessage(
              result,
              parentMessageId,
              resolveOutputServerNames(result),
              undefined,
              keyId,
              skillCards,
            ),
            isCreatedByUser: false,
            ...traceFields,
            sender: 'Agent',
            endpoint: EModelEndpoint.agents,
            model: agentId,
            finish_reason: storedFinishReason(result),
            tokenCount: visibleOutputTokens ?? result.usage?.output_tokens,
            ...(attachments && { attachments }),
          },
          { context: 'Responses API - save assistant response', providerBlock: readIntervention() },
        ),
        { conversationId, messageId: result.id },
      ).then((saved) => {
        if (!saved) throw new Error('Response write returned no reply');
        return saved;
      });
    },
    async announce(reply: StoredReply): Promise<void> {
      await deps.announceReply({
        userId: request.user?.id,
        conversationId,
        reply,
        context: 'Responses API - announce stored reply',
      });
    },
  };
}

/** Stage one shared persistence frame; the chosen terminal owner publishes after drain. */
export function stageResponseResult(
  { terminal, response, transport, onStored }: ResponseStageInput,
  persistence: ReturnType<typeof createResponsePersistence>,
): void {
  terminal.stage({
    response,
    save: async (result) => {
      await persistence.saveConversation();
      await persistence.saveInput();
      return persistence.saveOutput(result);
    },
    prepare: (result) => persistence.prepare(result),
    afterCommit: async (result) => {
      onStored?.(result);
      await persistence.completeCanonical(result);
    },
    afterStore: async (saved) => {
      onStored?.(response);
      await persistence.announce(saved);
    },
    fail: (failure) => {
      if (transport.type === 'stream') return transport.fail(failure);
      sendResponsesErrorResponse(
        transport.response,
        failure.status,
        failure.message,
        'server_error',
        failure.code,
      );
    },
    publish: (result) => {
      if (transport.type === 'json') {
        transport.response.json(result);
        return;
      }
      transport.finalize(result.usage ?? undefined, result.accounting, result);
      transport.response.end();
    },
  });
}

/** Compatibility entry point for existing foreground callers. */
export function stageForegroundResponse(
  input: ResponseStageInput,
  deps: ResponsePersistenceDependencies,
): void {
  stageResponseResult(input, createResponsePersistence(input, deps));
}
