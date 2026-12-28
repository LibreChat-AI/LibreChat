import { randomUUID } from 'node:crypto';
import { ContentTypes, EModelEndpoint } from 'librechat-data-provider';
import { formatAgentMessages, inspectProviderSourceMessageIds } from '@librechat/agents';
import type { ResponseOwner } from '@librechat/data-schemas';
import type { Request, RequestHandler } from 'express';
import type { StoredForegroundResponseDependencies } from './stored';
import type { ServerRequest } from '~/types/http';
import type { InternalMessage } from './service';
import { validateResponseRequest, sendResponsesErrorResponse } from './service';
import { formattedResponseItems, submittedResponseItem } from './replayItem';
import { getBackgroundResponseWorkerAdmission } from './worker';
import { ResponsePersistenceError } from './persistence';
import { getSafeErrorMetadata } from '~/utils/errors';
import { getLimitedKeyId } from '~/apiKeys/chats';
import { storedClientToolCalls } from './stored';
import { responseTenantId } from './scope';

type ContinuationReference = { conversationId: string; parentMessageId: string; ownBranch?: true };
const references = new WeakMap<
  Request,
  ResponseOwner & ContinuationReference & { responseId: string }
>();

/** The stored handoff and the caller's validated results are two rows of one assistant tool round. */
function joinClientToolRounds(payload: InternalMessage[]): InternalMessage[] {
  const history: InternalMessage[] = [];
  for (const message of payload) {
    const previous = history[history.length - 1];
    if (
      message.role === 'assistant' &&
      message.clientToolOrigin &&
      previous?.role === 'assistant' &&
      previous.messageId === message.clientToolOrigin.responseId &&
      Array.isArray(previous.content) &&
      Array.isArray(message.content)
    ) {
      history[history.length - 1] = {
        ...message,
        messageId: previous.messageId,
        content: [...previous.content, ...message.content],
      };
    } else history.push(message);
  }
  return history;
}

export function formatResponseMessages(
  payload: InternalMessage[],
  tools: Set<string>,
  preserveReasoningContent = false,
  preserveTextContent = false,
  /** The skills of earlier `skill` calls, except those whose instructions this turn adds itself. */
  {
    bodies,
    fresh,
    intents,
  }: {
    bodies?: Map<string, string>;
    fresh?: Set<string>;
    /** Tools whose stated intents may guide a later summary. */
    intents?: ReadonlySet<string>;
  } = {},
): ReturnType<typeof formatAgentMessages> {
  const aliases = new Map<string, { name: string; itemId?: string }>();
  let prefix: string | undefined;
  const rounds = payload.some((message) => message.clientToolOrigin)
    ? joinClientToolRounds(payload)
    : payload;
  const itemSources = new Map<string, string>();
  const history = rounds.map((message) => {
    const itemId = message[submittedResponseItem];
    if (preserveTextContent && itemId) {
      // Give the formatter a request-local provenance ID. Public IDs never become storage IDs.
      const source = randomUUID();
      itemSources.set(source, itemId);
      message = { ...message, messageId: source };
    }
    if (message.role !== 'assistant' || !Array.isArray(message.content)) return message;
    const ids = message.clientToolOrigin && new Set(message.clientToolOrigin.callIds);
    let content: typeof message.content | undefined;
    for (let index = 0; index < message.content.length; index++) {
      const part = message.content[index];
      if (part.type !== ContentTypes.TOOL_CALL || !('tool_call' in part) || !part.tool_call) {
        continue;
      }
      const { responseItemId } = part;
      const { id, name } = part.tool_call;
      if (!ids?.has(id) && !(responseItemId && tools.has(name))) continue;
      prefix ??= `client_${randomUUID().replaceAll('-', '')}_`;
      const alias = `${prefix}${aliases.size}`;
      aliases.set(alias, { name, itemId: responseItemId });
      (content ??= message.content.slice())[index] = {
        ...part,
        tool_call: { ...part.tool_call, name: alias },
      };
    }
    return content ? { ...message, content } : message;
  });
  const options =
    preserveReasoningContent || preserveTextContent || fresh?.size || intents
      ? {
          preserveReasoningContent,
          preserveTextContent,
          skipSkillBodyNames: fresh,
          ...(intents && { compactionSemanticIndex: { intentToolNames: intents } }),
        }
      : undefined;
  if (!aliases.size && !itemSources.size)
    return formatAgentMessages(rounds, {}, tools, bodies, options);
  const formatted = formatAgentMessages(
    history,
    {},
    new Set([...tools, ...aliases.keys()]),
    bodies,
    options,
  );
  for (const message of formatted.messages) {
    if (itemSources.size && message.getType() === 'ai') {
      const sources = inspectProviderSourceMessageIds(message);
      if (sources.status === 'valid' && sources.sourceMessageIds.length === 1) {
        const itemId = itemSources.get(sources.sourceMessageIds[0]);
        if (itemId) formattedResponseItems.set(message, itemId);
      }
    }
    if ('tool_calls' in message) {
      const items: Array<[string, string]> = [];
      for (const call of message.tool_calls ?? []) {
        const alias = aliases.get(call.name);
        if (!alias) continue;
        call.name = alias.name;
        if (call.id && alias.itemId) items.push([call.id, alias.itemId]);
      }
      if (items.length > 0) {
        // LangChain's Responses serializer keeps item IDs separate from tool call IDs.
        const key = '__openai_function_call_ids__';
        message.additional_kwargs[key] = {
          ...(message.additional_kwargs[key] as Record<string, string> | undefined),
          ...Object.fromEntries(items),
        };
      }
    }
    if (message.role !== 'tool' || !message.name) continue;
    const alias = aliases.get(message.name);
    if (alias) {
      message.name = alias.name;
      message.lc_kwargs.name = alias.name;
    }
  }
  return formatted;
}

/** Reuse the request's admitted reference without sharing content or state across callers. */
export function storedToolContinuationReference(
  req: Request | undefined,
  owner: ResponseOwner,
  responseId?: string,
): ContinuationReference | undefined {
  const reference = req && references.get(req);
  if (
    !reference ||
    reference.userId !== owner.userId ||
    reference.responseId !== responseId ||
    responseTenantId(reference.tenantId) !== responseTenantId(owner.tenantId)
  ) {
    // Without the answer it received, a limited key has nothing that it may go on from.
    if (req && responseId && getLimitedKeyId(req)) throw new ResponsePersistenceError();
    return undefined;
  }
  const { conversationId, parentMessageId, ownBranch } = reference;
  return { conversationId, parentMessageId, ...(ownBranch && { ownBranch }) };
}

/** Normalize an owned stored caller-tool batch before either foreground or durable admission. */
export function createStoredToolContinuation(
  deps: Pick<StoredForegroundResponseDependencies, 'getMessage' | 'findKeyAnswer' | 'logger'>,
): RequestHandler {
  return async (req, res, next) => {
    if (getBackgroundResponseWorkerAdmission(req)) return next();
    const body: unknown = req.body;
    if (
      !body ||
      typeof body !== 'object' ||
      !('previous_response_id' in body) ||
      typeof body.previous_response_id !== 'string' ||
      !body.previous_response_id
    )
      return next();
    const responseId = body.previous_response_id;
    const userId =
      req.user && 'id' in req.user && typeof req.user.id === 'string' ? req.user.id : undefined;
    const missing = () =>
      sendResponsesErrorResponse(
        res,
        404,
        'Response not found.',
        'not_found',
        'response_not_found',
      );
    const unavailable = (error: unknown) => {
      deps.logger.error(
        '[Responses API] Error resolving a continuation',
        getSafeErrorMetadata(error),
      );
      sendResponsesErrorResponse(
        res,
        503,
        'Response storage is unavailable. Please try again.',
        'server_error',
        'response_storage_unavailable',
      );
    };
    const keyId = getLimitedKeyId(req);
    if (keyId) {
      if (!userId) return void missing();
      try {
        const received = await deps.findKeyAnswer?.({ user: userId, keyId, id: responseId });
        if (!received) return void missing();
        references.set(req, {
          userId,
          tenantId: responseTenantId((req as ServerRequest).user?.tenantId),
          responseId,
          conversationId: received.conversationId,
          parentMessageId: received.messageId,
          ownBranch: true,
        });
      } catch (error) {
        return void unavailable(error);
      }
    }
    if (!responseId.startsWith('resp_')) return next();
    const toolSchemaLimits = (req as ServerRequest).config?.endpoints?.[EModelEndpoint.agents]
      ?.responsesToolSchemaLimits;
    const validation = validateResponseRequest(body, {
      deferStoredToolOutputs: true,
      toolSchemaLimits,
    });
    if (!validation.valid || !validation.request)
      return void sendResponsesErrorResponse(
        res,
        400,
        validation.error ?? 'Invalid response request.',
      );
    const request = validation.request;
    const input = request.input;
    if (!userId) return void missing();
    try {
      // Resolve the owned response in the authenticated tenant, never by call_id.
      // Conversation/project admission remains authoritative after execution
      // enrollment (or during durable producer admission). Do not duplicate it
      // here or replace its fresh read with a pre-enrollment snapshot.
      const message = await deps.getMessage({
        user: userId,
        messageId: responseId,
      });
      if (!message?.conversationId || message.isCreatedByUser || message.isUserSubmitted)
        return void missing();
      const calls = storedClientToolCalls(message);
      if (calls == null)
        return void sendResponsesErrorResponse(
          res,
          400,
          'The stored client tool batch is incomplete.',
          'invalid_request',
          'invalid_tool_continuation',
        );
      const items = typeof input === 'string' ? [] : input;
      const storedCallIds = new Set(calls.map((call) => call.call_id));
      const outputs = new Set(
        items.flatMap((item) => (item.type === 'function_call_output' ? [item.call_id] : [])),
      );
      const replayed = new Map(
        items.flatMap((item) =>
          item.type === 'function_call' ? [[item.call_id, item] as const] : [],
        ),
      );
      for (const call of calls) {
        const replay = replayed.get(call.call_id);
        if (
          !outputs.has(call.call_id) ||
          (replay && (replay.name !== call.name || replay.arguments !== call.arguments))
        )
          return void sendResponsesErrorResponse(
            res,
            400,
            'Provide one result for every pending client tool call without changing the stored calls.',
            'invalid_request',
            'invalid_tool_continuation',
          );
      }
      const normalized = {
        ...request,
        input:
          calls.length === 0
            ? input
            : [
                ...calls,
                ...items.filter(
                  (item) => item.type !== 'function_call' || !storedCallIds.has(item.call_id),
                ),
              ],
      };
      const complete = validateResponseRequest(normalized, { toolSchemaLimits });
      if (!complete.valid)
        return void sendResponsesErrorResponse(
          res,
          400,
          complete.error ?? 'Invalid tool continuation.',
        );
      req.body = normalized;
      references.set(req, {
        userId,
        tenantId: responseTenantId((req as ServerRequest).user?.tenantId),
        responseId,
        conversationId: message.conversationId,
        parentMessageId: message.messageId,
      });
      return next();
    } catch (error) {
      return void unavailable(error);
    }
  };
}
