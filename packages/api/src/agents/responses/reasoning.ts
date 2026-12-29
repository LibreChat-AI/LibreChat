import { z } from 'zod';
import { logger } from '@librechat/data-schemas';
import { createHash, randomUUID } from 'node:crypto';
import { inspectProviderSourceMessageIds } from '@librechat/agents';
import { AIMessage, isAIMessage } from '@librechat/agents/langchain/messages';
import { EModelEndpoint, responseReasoningLimitsSchema } from 'librechat-data-provider';
import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type { ResponseReasoningLimits } from 'librechat-data-provider';
import type { EventHandler, ModelEndData } from '@librechat/agents';
import type { OwnerText, Seal, TextBinding, UnlockedText } from '~/protection/private/owner';
import type { InputItem, ReasoningItem, Response, ResponseReasoningReceipt } from './types';
import type { StreamHandlerConfig } from './handlers';
import {
  nativeToolPosition,
  nativeReasoningPosition,
  crossedToolResultBoundaries,
  restoreSignedToolTurns,
} from './replayTurn';
import { formattedResponseItems, indexSubmittedItems, isResponseItemId } from './replayItem';
import { getOpenAITransportTarget } from '~/endpoints/openai/transportIdentity';
import { getAnthropicBearerClientTarget } from '~/endpoints/anthropic/bearer';
import { getWrappedFetch } from '~/endpoints/environment';
import { getSafeErrorMetadata } from '~/utils/errors';
import { responsePrivateReasoning } from './types';
import { writeEvent } from './handlers';

/** Not a setting: it bounds what one turn adds to its stored message, and the shape of a sealed record. */
const LIMIT = 512_000;
const daySeconds = 24 * 60 * 60;
const defaults = responseReasoningLimitsSchema.parse({});
const string = z.string().max(LIMIT);
const nonempty = string.min(1);
const anthropic = z.discriminatedUnion('type', [
  z.object({ type: z.literal('thinking'), thinking: string, signature: nonempty }),
  z.object({ type: z.literal('redacted_thinking'), data: nonempty }),
]);
const bedrock = z.union([
  z.object({ type: z.literal('reasoning'), reasoning: string, signature: nonempty }),
  z.object({
    type: z.literal('reasoning_content'),
    reasoningText: z.object({ text: string, signature: nonempty }),
  }),
  z.object({ type: z.literal('reasoning_content'), redactedContent: nonempty }),
]);
const nativeState = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('openai'),
    id: nonempty,
    encrypted_content: string.optional(),
    responseId: nonempty.optional(),
    /** Older records cannot tell whether the provider kept a system message. */
    instructions: z.boolean().optional(),
    stored: z.boolean(),
  }),
  z.object({
    kind: z.literal('anthropic'),
    blocks: z.array(anthropic).min(1).max(256),
    order: z.array(z.number().int().min(-2).max(LIMIT)).min(1).max(1024).optional(),
  }),
  z.object({ kind: z.literal('bedrock'), blocks: z.array(bedrock).min(1).max(256) }),
]);
type NativeState = z.infer<typeof nativeState>;
const record = z.object({
  anchor: z.string().length(64),
  itemId: z.string().min(1).max(512).optional(),
  callIds: z.array(nonempty).min(1).max(256).optional(),
  expires: z.number().int(),
  state: nativeState,
});
const marker = 'lc_reason_1.';

interface MessageView {
  content?: unknown;
  tool_calls?: unknown;
  response_metadata?: unknown;
  additional_kwargs?: unknown;
}
interface AgentView {
  id: string;
  provider?: string | null;
  endpoint?: string | null;
  model?: string | null;
  model_parameters?: Record<string, unknown>;
}
interface Owner {
  userId: string;
  tenantId?: string | null;
}
export type { ResponseReasoningReceipt } from './types';
interface HistoryView {
  messageId?: string;
  responseReasoning?: ResponseReasoningReceipt[];
}
export const getPrivateResponseReasoning = (response: Response): ResponseReasoningReceipt[] =>
  response[responsePrivateReasoning] ?? [];

export function hasResponseReasoning(
  history: readonly HistoryView[],
  input?: string | InputItem[],
): boolean {
  return (
    history.some((row) => row.responseReasoning?.length) ||
    (Array.isArray(input) &&
      input.some((item) => item.type === 'reasoning' && item.encrypted_content != null))
  );
}

/** Makes ready what the stored turns and the caller bring, before `createResponseReasoning`. */
export function unlockResponseReasoning(
  text: OwnerText,
  history: readonly HistoryView[],
  input?: string | InputItem[],
): Promise<UnlockedText> {
  const tokens = history.flatMap(({ responseReasoning }) =>
    (responseReasoning ?? []).map((receipt) => receipt.encrypted_content),
  );
  for (const item of Array.isArray(input) ? input : [])
    if (item.type === 'reasoning' && typeof item.encrypted_content === 'string')
      tokens.push(item.encrypted_content);
  return text.unlock(tokens.map((token) => token.slice(marker.length)));
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function digest(value: unknown): string {
  return createHash('sha256')
    .update(
      JSON.stringify(value, (_k, v: unknown) =>
        v && typeof v === 'object' && !Array.isArray(v)
          ? Object.fromEntries(
              Object.keys(v)
                .sort()
                .map((name) => [name, object(v)[name]]),
            )
          : v,
      ),
    )
    .digest('hex');
}
/** SDK configuration fields that select a provider address, deployment, identity or transport. */
const targetFields = [
  'baseURL',
  'endpoint',
  'endpointHost',
  'region',
  'organization',
  'project',
  'apiKey',
  'openAIApiKey',
  'anthropicApiKey',
  'anthropicApiUrl',
  'authToken',
  'azureOpenAIApiKey',
  'azureOpenAIEndpoint',
  'azureOpenAIBasePath',
  'azureOpenAIApiInstanceName',
  'azureOpenAIApiDeploymentName',
  'azureADTokenProvider',
  'apiVersion',
  'api_version',
  'credentials',
  'credentialDefaultProvider',
  'profile',
  'applicationInferenceProfile',
  'headers',
  'defaultHeaders',
  'query',
  'defaultQuery',
  'fetch',
  'fetchOptions',
  'createClient',
  'client',
  'token',
  'requestHandler',
  'credentialProvider',
  'httpAgent',
  'dispatcher',
] as const;

/** Reject callbacks, clients, getters and recursive structures whose live route is not represented in JSON. */
function stableTransportValue(value: unknown, parents = new Set<object>()): boolean {
  if (value == null || ['string', 'number', 'boolean'].includes(typeof value)) return true;
  if (typeof value !== 'object' || parents.has(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return false;
  parents.add(value);
  const stable = Object.values(Object.getOwnPropertyDescriptors(value)).every(
    (property) => 'value' in property && stableTransportValue(property.value, parents),
  );
  parents.delete(value);
  return stable;
}

/** The initialized model supplies these values after per-request header interpolation. */
function providerTarget(agent: AgentView, provider: string, model: string): string | undefined {
  const params = object(agent.model_parameters);
  if (provider === 'bedrock' && !object(params.credentials).accessKeyId) return;
  const options: Record<string, unknown>[] = [];
  for (const source of [
    params,
    params.configuration,
    params.clientOptions,
    params.clientConfig,
    params.invocationKwargs,
  ]) {
    const fields: Record<string, unknown> = {};
    for (const name of targetFields) {
      const descriptor = Object.getOwnPropertyDescriptor(object(source), name);
      if (!descriptor) continue;
      if (!('value' in descriptor)) return;
      const current = name === 'fetch' ? getWrappedFetch(descriptor.value) : descriptor.value;
      /** `null` only keeps a library from reading its variable: the target is the same as unset. */
      if (current == null) continue;
      const transportValue = getOpenAITransportTarget(object(source), name, current);
      const value =
        name === 'createClient' ? getAnthropicBearerClientTarget(transportValue) : transportValue;
      if (!stableTransportValue(value)) return;
      fields[name] = value;
    }
    options.push(fields);
  }
  return digest([
    provider,
    model,
    agent.endpoint,
    params.zdrEnabled,
    object(params.modelKwargs).store,
    options,
  ]);
}
const nativeContentTypes = new Set([
  'thinking',
  'redacted_thinking',
  'reasoning',
  'reasoning_content',
  'tool_use',
  'tool_call',
]);
function visibleAnchor(message: MessageView, providerOutput = false): string | undefined {
  let text = typeof message.content === 'string' ? message.content : '';
  if (Array.isArray(message.content)) {
    // Public input can include images beside unchanged text. Only the provider may supply its
    // native reasoning and tool-use blocks; those are authenticated separately.
    if (
      message.content.some((part) => {
        const { type, text } = object(part);
        return (
          (type !== 'text' || typeof text !== 'string') &&
          !(providerOutput && typeof type === 'string' && nativeContentTypes.has(type))
        );
      })
    )
      return;
    text = message.content
      .map(object)
      .filter((part) => part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('');
  }
  if (Array.isArray(message.tool_calls) && message.tool_calls.length) {
    const calls = message.tool_calls.map(object);
    if (calls.some((c) => typeof c.id !== 'string' || typeof c.name !== 'string')) return;
    return digest([text, calls.map((c) => [c.id, c.name, c.args])]);
  }
  if (text) return digest(text);
}
function nativeReasoning(
  output: MessageView,
  provider: string,
  instructions = false,
): NativeState[] | undefined {
  const metadata = object(output.response_metadata);
  if (typeof metadata.__openai_responses_origin__ === 'string' && Array.isArray(metadata.output)) {
    const states: NativeState[] = [];
    for (const raw of metadata.output) {
      const item = object(raw);
      if (item.type !== 'reasoning' || (!item.encrypted_content && metadata.store !== true))
        continue;
      if (states.length >= 64) return;
      const state = nativeState.safeParse({
        kind: 'openai',
        id: item.id,
        encrypted_content: item.encrypted_content ?? undefined,
        responseId: instructions ? undefined : metadata.id,
        instructions,
        stored: metadata.store === true,
      });
      if (!state.success) return;
      states.push(state.data);
    }
    return states;
  }
  if (!Array.isArray(output.content) || (provider !== 'anthropic' && provider !== 'bedrock'))
    return [];
  const blocks: unknown[] = [];
  for (const part of output.content) {
    const { type } = object(part);
    if (
      provider === 'anthropic'
        ? type !== 'thinking' && type !== 'redacted_thinking'
        : type !== 'reasoning' && type !== 'reasoning_content'
    )
      continue;
    if (blocks.length >= 256) return;
    blocks.push(part);
  }
  if (!blocks.length) return [];
  let order: number[] | undefined;
  const calls = Array.isArray(output.tool_calls) ? output.tool_calls : [];
  if (
    provider === 'anthropic' &&
    (!calls.length ||
      output.content.some((part) => {
        const { type } = object(part);
        return type === 'tool_use' || type === 'tool_call';
      }))
  ) {
    if (output.content.length > 1024 || calls.length > 256) return;
    order = [];
    let nextCall = 0;
    for (const part of output.content) {
      const { type, text, id } = object(part);
      if (type === 'text' && typeof text === 'string') order.push(text.length);
      else if (type === 'thinking' || type === 'redacted_thinking')
        order.push(nativeReasoningPosition);
      else if (
        (type === 'tool_use' || type === 'tool_call') &&
        typeof id === 'string' &&
        id === object(calls[nextCall++]).id
      )
        order.push(nativeToolPosition);
      else return;
    }
    if (nextCall !== calls.length) return;
  }
  const state = nativeState.safeParse({ kind: provider, blocks, order });
  return state.success ? [state.data] : undefined;
}

export class ResponseReasoningError extends Error {
  readonly status = 400;
  readonly code = 'invalid_reasoning_continuation';
  constructor() {
    super(
      'The reasoning item is unavailable for this owner, agent, model or conversation history.',
    );
  }
}

/** Why a stored turn goes on without its reasoning. Expiry is routine and is not reported. */
type SkipReason = 'agent_cannot_replay' | 'unreadable' | 'history_mismatch' | 'expired';

interface Replay extends ResponseReasoningReceipt {
  /** Position of the stored turn that holds the receipt; absent when only the caller sent it. */
  turn?: number;
  source?: string;
}
type VerifiedReplay = Replay & { decoded: z.infer<typeof record> };

/** A turn's original content: its signed blocks put back where the provider wrote them. */
function signedContent(
  state: Exclude<NativeState, { kind: 'openai' }>,
  message: AIMessage,
): AIMessage['content'] | undefined {
  let original = message.content;
  if (typeof original === 'string') original = original ? [{ type: 'text', text: original }] : [];
  if (state.kind !== 'anthropic' || !state.order) return [...state.blocks, ...original];
  const text = original.map((part) => (part.type === 'text' ? part.text : '')).join('');
  const calls = message.tool_calls ?? [];
  const content: Exclude<AIMessage['content'], string> = [];
  let offset = 0;
  let nextCall = 0;
  let nextBlock = 0;
  for (const part of state.order) {
    if (part === nativeReasoningPosition) {
      const block = state.blocks[nextBlock++];
      if (!block) return;
      content.push(block);
    } else if (part === nativeToolPosition) {
      const call = calls[nextCall++];
      if (!call) return;
      content.push({ type: 'tool_use', id: call.id, name: call.name, input: call.args });
    } else {
      content.push({ type: 'text', text: text.slice(offset, offset + part) });
      offset += part;
    }
  }
  if (offset === text.length && nextCall === calls.length && nextBlock === state.blocks.length)
    return content;
}

type ReasoningHandlers = { on_chat_model_end: EventHandler };

/** Only the server can mint a token. No provider identifier, signed text, credential or signature is exposed in public metadata. */
export function createResponseReasoning(
  owner: Owner,
  agent: AgentView,
  sharedHistoryAgents: readonly AgentView[],
  text: UnlockedText | undefined,
  policy: {
    /** A later turn may remove the instructions stored behind this response ID. */
    instructions?: boolean;
    legacyCheckpoint?: boolean;
    includeEncrypted: boolean;
    store: boolean;
    protectedInput?: boolean;
    summarization?: unknown;
    limits?: Partial<ResponseReasoningLimits>;
  },
): {
  /** Keeps what each model call returns. */
  wrapHandlers<T extends ReasoningHandlers>(handlers: T): T;
  capture(output: unknown, metadata: unknown): void;
  prepareProviderPrompt(
    messages: BaseMessage[],
    history: readonly HistoryView[],
    input: string | InputItem[],
    previousResponseId: string | undefined,
    allowPrevious: boolean,
  ): BaseMessage[];
  /**
   * Puts reasoning back into `messages`. What the caller sent must be valid, or the request is refused. A
   * stored turn whose reasoning cannot be used keeps its visible history and loses all of its reasoning.
   */
  restore(
    messages: BaseMessage[],
    history: readonly HistoryView[],
    input: string | InputItem[],
    previousResponseId?: string,
  ): { restored: number; previous?: { previousResponseId: string; startIndex: number } };
  append(response: Response, stream?: StreamHandlerConfig): Promise<void>;
} {
  const params = object(agent.model_parameters);
  const provider = String(agent.provider ?? '').toLowerCase();
  const model = String(params.model ?? params.modelName ?? agent.model ?? '');
  const summary = object(policy.summarization);
  const usesAlternateSummary =
    summary.enabled !== false &&
    ((summary.model != null && summary.model !== model) ||
      (summary.provider != null &&
        summary.provider !== agent.provider &&
        summary.provider !== agent.endpoint) ||
      Object.keys(object(summary.parameters)).length > 0);
  const allowed = Boolean(
    !policy.protectedInput &&
      !usesAlternateSummary &&
      owner.userId &&
      model &&
      sharedHistoryAgents.length > 0 &&
      !(Array.isArray(params.fallbacks) && params.fallbacks.length > 0) &&
      sharedHistoryAgents.every((other) => other.id === agent.id),
  );
  // A credential, endpoint or deployment rotation invalidates the token without disclosing the old value.
  const target = providerTarget(agent, provider, model);
  const binding = (id: string): TextBinding => {
    const place = [agent.id, target ?? '', id];
    return (version) =>
      version === 'v1'
        ? ['remote-responses-provider-reasoning-v1', owner.tenantId ?? '', owner.userId, ...place]
        : ['responses-reasoning', ...place];
  };
  const cipher = allowed && target ? text : undefined;
  // A stored override can name one limit and leave out the others.
  const limits = responseReasoningLimitsSchema.safeParse(policy.limits ?? {});
  const { retentionDays, maxReplayItems, maxReplayBytes } = limits.success ? limits.data : defaults;
  let captured: Array<z.infer<typeof record>> | undefined = [];
  const textTurns = new Map<string, number>();
  let bytes = 0;
  /** Asked for with the first reasoning, so that the end of the run does not have to wait for it. */
  let sealing: Promise<Seal | undefined> | undefined;
  return {
    wrapHandlers(handlers) {
      return {
        ...handlers,
        on_chat_model_end: {
          handle: (event, data: ModelEndData, metadata, graph) => {
            this.capture(data?.output, metadata);
            return handlers.on_chat_model_end.handle(event, data, metadata, graph);
          },
        },
      };
    },
    capture(raw, metadata) {
      if (
        !captured ||
        (!policy.includeEncrypted && !policy.store) ||
        !cipher ||
        !raw ||
        typeof raw !== 'object'
      )
        return;
      const { langgraph_node: node, ls_model_name: servedModel } = object(metadata);
      if (
        node !== `agent=${agent.id}` ||
        (typeof servedModel === 'string' && servedModel !== model)
      )
        return;
      const output = raw as MessageView;
      const anchor = visibleAnchor(output, true);
      if (!anchor) return;
      const states = nativeReasoning(output, provider, policy.instructions);
      // Provider metadata is optional. A partial set cannot reproduce the original generation.
      if (!states) {
        captured = undefined;
        return;
      }
      const calls = output.tool_calls;
      const callIds =
        Array.isArray(calls) &&
        calls.length > 0 &&
        calls.length <= 256 &&
        calls.every(
          (call) => typeof call?.id === 'string' && call.id.length > 0 && call.id.length <= 512,
        )
          ? calls.map((call) => call.id as string)
          : undefined;
      if (states.length && (!Array.isArray(calls) || !calls.length))
        textTurns.set(anchor, (textTurns.get(anchor) ?? 0) + 1);
      for (const state of states) {
        const draft = {
          anchor,
          callIds,
          expires: Math.floor(Date.now() / 1000) + retentionDays * daySeconds,
          state,
        };
        bytes += Buffer.byteLength(JSON.stringify(draft));
        if (bytes > LIMIT || captured.length >= 64) {
          captured = undefined;
          return;
        }
        captured.push(draft);
        sealing ??= cipher.sealer().catch((error: unknown) => {
          logger.warn(
            '[Responses API] Reasoning is not kept: its key could not be had',
            getSafeErrorMetadata(error),
          );
          return undefined;
        });
      }
    },
    prepareProviderPrompt(messages, history, input, previousResponseId, allowPrevious) {
      const modelKwargs = object(params.modelKwargs);
      // Azure guarantees encrypted reasoning by default only for stateless responses.
      const azureReplay =
        cipher &&
        policy.store &&
        policy.instructions &&
        agent.endpoint === EModelEndpoint.azureOpenAI;
      if (
        (policy.includeEncrypted || azureReplay) &&
        !policy.protectedInput &&
        params.useResponsesApi === true
      ) {
        const include = modelKwargs.include ?? params.include;
        params.modelKwargs = {
          ...modelKwargs,
          include: [
            ...new Set([...(Array.isArray(include) ? include : []), 'reasoning.encrypted_content']),
          ],
        };
      }
      if (!hasResponseReasoning(history, input)) return messages;
      const original = messages;
      messages = messages.slice();
      const { restored, previous: prior } = this.restore(
        messages,
        history,
        input,
        previousResponseId,
      );
      if (!restored) return original;
      if (
        !prior ||
        !allowPrevious ||
        messages.length <= prior.startIndex ||
        messages.slice(0, prior.startIndex).some((message) => message.getType() === 'system')
      )
        return messages;
      params.modelKwargs = {
        ...object(params.modelKwargs),
        previous_response_id: prior.previousResponseId,
      };
      return messages.slice(prior.startIndex);
    },
    restore(messages, history, input, previousResponseId) {
      const submitted: Replay[] = [];
      let submittedBytes = 0;
      if (Array.isArray(input)) {
        for (const item of input) {
          if (item.type !== 'reasoning' || item.encrypted_content == null) continue;
          if (typeof item.id !== 'string') throw new ResponseReasoningError();
          submittedBytes += item.encrypted_content.length;
          if (submitted.length >= maxReplayItems || submittedBytes > maxReplayBytes)
            throw new ResponseReasoningError();
          submitted.push({ id: item.id, encrypted_content: item.encrypted_content });
        }
      }
      const submittedIds = new Set(submitted.map((receipt) => receipt.id));
      // Keep a bounded suffix of server-issued state. Older turns can still use their visible history.
      const receipts: Replay[] = [];
      let storedBytes = 0;
      stored: for (let turn = history.length - 1; turn >= 0; turn--) {
        const { responseReasoning: issued, messageId: source } = history[turn];
        if (!issued) continue;
        const start = receipts.length;
        for (let cursor = issued.length - 1; cursor >= 0; cursor--) {
          const receipt = issued[cursor];
          storedBytes += receipt.encrypted_content.length;
          if (receipts.length >= maxReplayItems || storedBytes > maxReplayBytes) {
            receipts.length = start;
            break stored;
          }
          receipts.push({ ...receipt, source, turn });
        }
      }
      receipts.reverse().push(...submitted);
      if (!receipts.length) return { restored: 0 };
      const skipped = new Map<number, SkipReason>();
      /** Refuses what the caller sent; a stored turn goes on without any of its reasoning. */
      const skip = ({ id, turn }: Replay, reason: SkipReason) => {
        if (turn === undefined || submittedIds.has(id)) throw new ResponseReasoningError();
        if (!skipped.has(turn)) skipped.set(turn, reason);
      };
      const usable = ({ id, turn }: Replay) =>
        turn === undefined || submittedIds.has(id) || !skipped.has(turn);
      const seen = new Map<string, Replay>();
      let verified: VerifiedReplay[] = [];
      for (const receipt of receipts) {
        const { id, encrypted_content: token } = receipt;
        if (!cipher) {
          skip(receipt, 'agent_cannot_replay');
          continue;
        }
        const prior = seen.get(id);
        if (prior) {
          if (prior.encrypted_content === token) continue;
          skip(receipt, 'unreadable');
          skip(prior, 'unreadable');
          continue;
        }
        seen.set(id, receipt);
        if (
          typeof id !== 'string' ||
          !/^rs_[a-f\d]{32}$/.test(id) ||
          typeof token !== 'string' ||
          !token.startsWith(marker) ||
          token.length > 2 * LIMIT
        ) {
          skip(receipt, 'unreadable');
          continue;
        }
        let decoded: z.infer<typeof record>;
        try {
          decoded = record.parse(JSON.parse(cipher.open(token.slice(marker.length), binding(id))));
        } catch {
          skip(receipt, 'unreadable');
          continue;
        }
        if (decoded.expires < Math.floor(Date.now() / 1000)) {
          skip(receipt, 'expired');
          continue;
        }
        verified.push({ ...receipt, decoded });
      }
      const wantedIds = new Set<string>();
      for (const { id, decoded } of verified) {
        if (!decoded.itemId || !submittedIds.has(id)) continue;
        wantedIds.add(id);
        wantedIds.add(decoded.itemId);
      }
      const presented =
        wantedIds.size && Array.isArray(input) ? indexSubmittedItems(input, wantedIds) : undefined;
      const crossed =
        submitted.length && Array.isArray(input) ? crossedToolResultBoundaries(input) : undefined;
      /** Finds each item's message in a copy of the history, and the items that fit none. */
      const place = () => {
        const draft = messages.slice();
        const targets = new Map<VerifiedReplay, AIMessage>();
        const failed: Replay[] = restoreSignedToolTurns(
          draft,
          verified.flatMap((entry) => {
            const { source, decoded } = entry;
            const order = decoded.state.kind === 'anthropic' ? decoded.state.order : undefined;
            return source && !order ? [] : [{ ...entry, ...decoded, order, source }];
          }),
          visibleAnchor,
        );
        if (failed.length) return { draft, targets, failed };
        const storedAnchors = new Map<string, Map<string, AIMessage | null | undefined>>();
        for (const { source, decoded } of verified) {
          if (!source) continue;
          const sources = storedAnchors.get(decoded.anchor) ?? new Map();
          sources.set(source, undefined);
          storedAnchors.set(decoded.anchor, sources);
        }
        const anchors = new Map<string, AIMessage | null>();
        const byItem = new Map<string, { message: AIMessage; anchor: string } | null>();
        for (const message of draft) {
          if (!isAIMessage(message)) continue;
          const itemId = formattedResponseItems.get(message);
          const anchor = visibleAnchor(message);
          if (itemId && wantedIds.has(itemId))
            byItem.set(itemId, anchor && !byItem.has(itemId) ? { message, anchor } : null);
          if (!anchor) continue;
          anchors.set(anchor, anchors.has(anchor) ? null : message);
          const sources = storedAnchors.get(anchor);
          if (!sources) continue;
          const ids = inspectProviderSourceMessageIds(message);
          if (ids.status === 'valid')
            for (const source of ids.sourceMessageIds) {
              if (sources.has(source))
                sources.set(source, sources.get(source) === undefined ? message : null);
            }
        }
        for (const entry of verified) {
          const { id, source, decoded } = entry;
          const { itemId, anchor, state } = decoded;
          const identified = itemId ? byItem.get(itemId) : undefined;
          let message = itemId ? identified?.message : anchors.get(anchor);
          if (source) message = storedAnchors.get(anchor)?.get(source);
          const misplaced =
            submittedIds.has(id) &&
            ((itemId && (!presented?.(itemId, id) || identified?.anchor !== anchor)) ||
              (crossed?.size &&
                message?.tool_calls?.some((call) => call.id && crossed.has(call.id))));
          if (!message || misplaced || (state.kind !== 'openai' && !signedContent(state, message)))
            failed.push(entry);
          else targets.set(entry, message);
        }
        return { draft, targets, failed };
      };
      // A dropped turn also gives up the tool segments joined for it, so the rest is placed again.
      verified = verified.filter(usable);
      let placed = place();
      while (placed.failed.length) {
        for (const entry of placed.failed) skip(entry, 'history_mismatch');
        verified = verified.filter(usable);
        placed = place();
      }
      const lost = receipts.flatMap((entry) => {
        const reason =
          entry.turn === undefined || usable(entry) ? undefined : skipped.get(entry.turn);
        return reason && reason !== 'expired' ? [reason] : [];
      });
      if (lost.length)
        logger.warn(
          `[Responses API] Continuing without stored reasoning that cannot be used (items: ${lost.length}, reason: ${[...new Set(lost)].join(', ')})`,
        );
      messages.length = 0;
      for (const message of placed.draft) messages.push(message);
      let previous: { previousResponseId: string; anchor: BaseMessage } | undefined;
      for (const [{ source, decoded }, message] of placed.targets) {
        const state = decoded.state;
        if (state.kind === 'openai') {
          // The provider's own copy holds every earlier turn, the ones left out here included.
          if (
            !lost.length &&
            source &&
            source === previousResponseId &&
            state.stored &&
            (state.instructions === false || policy.legacyCheckpoint) &&
            state.responseId?.startsWith('resp_') &&
            params.zdrEnabled !== true &&
            object(params.modelKwargs).store !== false
          ) {
            previous = {
              previousResponseId: state.responseId,
              anchor: message,
            };
          }
          // An ID alone depends on the provider still holding the item. On full replay
          // only send self-contained stored reasoning alongside the rebuilt answer.
          if (
            source &&
            !state.encrypted_content &&
            (policy.instructions || state.instructions !== false)
          )
            continue;
          // The pinned stateless serializer accepts a single reasoning item per AIMessage.
          // Split additional native items without duplicating assistant text or tool calls.
          if (message.additional_kwargs.reasoning) {
            const target = new AIMessage({
              content: [],
              additional_kwargs: { reasoning: message.additional_kwargs.reasoning },
            });
            messages.splice(messages.indexOf(message), 0, target);
          }
          message.additional_kwargs.reasoning = {
            type: 'reasoning',
            id: state.id,
            summary: [],
            ...(state.encrypted_content && { encrypted_content: state.encrypted_content }),
          };
        } else {
          message.content = signedContent(state, message) ?? message.content;
        }
      }
      return {
        restored: placed.targets.size,
        ...(previous && {
          previous: {
            previousResponseId: previous.previousResponseId,
            startIndex: messages.indexOf(previous.anchor) + 1,
          },
        }),
      };
    },
    async append(response, stream) {
      if (!captured) {
        response[responsePrivateReasoning] = null;
        return;
      }
      if (!captured.length) return;
      const seal = await sealing;
      if (!seal) {
        response[responsePrivateReasoning] = null;
        return;
      }
      // IDs are assigned independently by the streaming and aggregated public formatters.
      const outputIds = new Map<string, string | null>();
      if (textTurns.size) {
        for (const item of response.output) {
          if (
            item.type !== 'message' ||
            !isResponseItemId(item.id) ||
            !item.content.every((part) => part.type === 'output_text')
          )
            continue;
          const anchor = digest(item.content.map((part) => part.text).join(''));
          if (textTurns.has(anchor)) outputIds.set(anchor, outputIds.has(anchor) ? null : item.id);
        }
      }
      const issued: ReasoningItem[] = [];
      let sealedBytes = 0;
      for (const draft of captured) {
        const itemId = !draft.callIds && outputIds.get(draft.anchor);
        if (!draft.callIds && (!itemId || textTurns.get(draft.anchor) !== 1)) continue;
        const body = JSON.stringify(itemId ? { ...draft, itemId } : draft);
        sealedBytes += Buffer.byteLength(body);
        if (sealedBytes > LIMIT) {
          response[responsePrivateReasoning] = null;
          return;
        }
        const id = `rs_${randomUUID().replaceAll('-', '')}`;
        issued.push({
          type: 'reasoning',
          id,
          status: 'completed',
          summary: [],
          encrypted_content: marker + seal(body, binding(id)),
        });
      }
      if (!policy.includeEncrypted) {
        if (policy.store && issued.length)
          response[responsePrivateReasoning] = issued.map(({ id, encrypted_content }) => ({
            id,
            encrypted_content: encrypted_content!,
          }));
        return;
      }
      for (const item of issued) {
        const index = response.output.push(item) - 1;
        if (!stream) continue;
        for (const type of ['response.output_item.added', 'response.output_item.done'] as const)
          writeEvent(stream.res, {
            type,
            sequence_number: stream.tracker.nextSequence(),
            output_index: index,
            item:
              type === 'response.output_item.added'
                ? { type: 'reasoning', id: item.id, status: 'in_progress', summary: [] }
                : item,
          });
      }
    },
  };
}
