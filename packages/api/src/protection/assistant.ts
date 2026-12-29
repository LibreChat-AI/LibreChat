import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { AIMessageChunk } from '@librechat/agents/langchain/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { isReservedTenantId, SYSTEM_TENANT_ID } from '@librechat/data-schemas';
import {
  Providers,
  initializeModel,
  ProviderTextProtectionError,
  ToolResultProtectionError,
  PROVIDER_TEXT_PROTECTION_VERSION,
  PROVIDER_TEXT_BATCHING_VERSION,
} from '@librechat/agents';
import {
  Constants,
  DEFAULT_PII_REDACTION_MAX_CHARACTERS,
  ErrorTypes,
  decideDestinationWrite,
  destinationPolicyVersion,
  EModelEndpoint,
  assistantTextProtectionSchema,
} from 'librechat-data-provider';
import type {
  OpenAIClientOptions,
  Run,
  IState,
  AgentInputs,
  EventHandler,
  ProviderTextProtection,
  ProviderTextProtectionResult,
} from '@librechat/agents';
import type { AIMessage, BaseMessage } from '@librechat/agents/langchain/messages';
import type { DestinationWrite, TCustomConfig } from 'librechat-data-provider';
import type { RequestHandler } from 'express';
import type { FinalEvent, FinalMessageFields, ServerSentEvent } from '~/types/events';
import type { GenerationJob, ResumeState } from '~/types/stream';
import { createPatternContentInspector } from './detectors/pattern';
import { isTriggered, readScheduled } from '../agents/chat/origin';

/** Frames passed to the SSE writer, including its attachment-level envelopes. */
export type AssistantReplayFrame = (
  | ServerSentEvent
  | { sync: true; resumeState: ResumeState | null; pendingEvents: AssistantReplayFrame[] }
  | { error: string; conversation?: object }
) & { generationProtocolVersion?: number };

type ReplayJob = Pick<GenerationJob, 'streamId' | 'createdAt' | 'metadata'>;

export type AssistantConfig = {
  readonly config?: Pick<TCustomConfig, 'outputProtection'>;
};

type Policy = NonNullable<NonNullable<TCustomConfig['outputProtection']>['assistantText']>;
interface AssistantProtection extends ProviderTextProtection {
  readonly maxCharacters: number;
  readonly inspect: (
    input: Parameters<ProviderTextProtection['inspect']>[0],
  ) => ProviderTextProtectionResult;
}

const compiled = new WeakMap<Policy, AssistantProtection>();
const release = new WeakMap<AssistantProtection, AssistantProtection>();

interface Owner {
  readonly id: string;
  readonly tenantId?: string;
}

type AssistantGraph = Run<IState>;
type Authority = Owner & { resolvePrincipal: () => Owner | undefined };

const owners = new WeakMap<AssistantGraph, Authority>();

interface Execution {
  readonly owner: Authority;
  readonly policy: ProviderTextProtection;
  /** Checked text that is not delivered yet, each character once and in order. */
  approved?: string;
  /** The end of the latest check that the SDK holds back, and the attempt it belongs to. */
  held?: { readonly attempt: AbortSignal; readonly text: string };
}

const execution = new AsyncLocalStorage<Execution>();

/**
 * With batching, a check can come before the text of an earlier one is delivered, so its text is
 * added to what is left. It starts with the end of the check before: the SDK holds back as much as
 * could begin a match, and one character more where that would split a pair.
 */
function approveText(
  active: Execution,
  text: string,
  attempt: AbortSignal,
  batching: ProviderTextProtection['batching'],
): boolean {
  if (batching == null) {
    active.approved = text;
    return true;
  }
  const isSame = active.held?.attempt === attempt;
  const held = isSame ? (active.held?.text ?? '') : '';
  if (!text.startsWith(held)) return false;
  let end = Math.max(0, text.length - (batching.maxMatchChars - 1));
  if (end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
  /** What an earlier attempt left undelivered is dropped. */
  active.approved = (isSame ? (active.approved ?? '') : '') + text.slice(held.length);
  active.held = { attempt, text: text.slice(end) };
  return true;
}

/** Keep one SDK policy object per compiled policy so concurrent attempts share its buffer budget. */
export function gateAssistantRelease(policy: AssistantProtection): AssistantProtection {
  const previous = release.get(policy);
  if (previous != null) return previous;
  const gated: AssistantProtection = {
    ...policy,
    inspect(input) {
      const result = policy.inspect(input);
      if (!result.ok) return result;
      if (input.signal.aborted) return { version: 1, ok: false, error: { code: 'cancelled' } };
      const active = execution.getStore();
      const principal = active?.owner.resolvePrincipal();
      if (
        active?.policy !== gated ||
        active.owner.tenantId === SYSTEM_TENANT_ID ||
        isReservedTenantId(active.owner.tenantId) ||
        principal?.tenantId === SYSTEM_TENANT_ID ||
        isReservedTenantId(principal?.tenantId)
      ) {
        return { version: 1, ok: false, error: { code: 'blocked' } };
      }
      const binding = {
        tenantId: active.owner.tenantId || '_',
        scopeId: active.owner.id,
        writeId: randomUUID(),
      };
      const write: DestinationWrite = {
        destination: 'interactive_output',
        scope: 'owner',
        source: 'assistant_reply',
        payload: gated.batching == null ? 'canonical_text' : 'approved_prefix',
        binding,
      };
      const allowed = decideDestinationWrite(write, {
        ...write,
        binding: {
          ...binding,
          tenantId: principal?.tenantId || '_',
          scopeId: principal?.id ?? '',
        },
        version: destinationPolicyVersion,
        proof: gated.batching == null ? 'clean' : 'prefix_checked',
      });
      if (!allowed.ok) return { version: 1, ok: false, error: { code: 'blocked' } };
      if (!approveText(active, result.value.content, input.signal, gated.batching)) {
        return { version: 1, ok: false, error: { code: 'incompatible' } };
      }
      return result;
    },
  };
  release.set(policy, gated);
  return gated;
}

export function bindAssistantOwner(run: AssistantGraph, owner: Authority): void {
  owners.set(run, owner);
}

export function processAssistantStream(
  run: AssistantGraph,
  ...args: Parameters<AssistantGraph['processStream']>
): ReturnType<AssistantGraph['processStream']> {
  const owner = owners.get(run);
  const policy = run.Graph?.providerTextProtection;
  if (owner == null || policy == null) return run.processStream(...args);
  return execution.run({ owner, policy }, () => run.processStream(...args));
}

/** Check the SDK-released text before the host aggregates or appends it for replay. */
export function protectAssistantDeltas(
  policy: ProviderTextProtection,
  runId: string,
  handler?: EventHandler,
): EventHandler {
  return {
    handle(event, data, metadata, graph) {
      if (data == null || !('delta' in data) || !('content' in data.delta)) {
        throw new ProviderTextProtectionError('unsupported');
      }
      let text = '';
      for (const part of data.delta.content ?? []) {
        if (part.type !== 'text' || !('text' in part) || typeof part.text !== 'string') {
          throw new ProviderTextProtectionError('unsupported');
        }
        text += part.text;
      }
      if (text !== '') {
        const active = execution.getStore();
        const principal = active?.owner.resolvePrincipal();
        if (active?.policy !== policy || !active.approved?.startsWith(text)) {
          throw new ProviderTextProtectionError('blocked');
        }
        const prefix = policy.batching != null;
        const binding = {
          tenantId: active.owner.tenantId || '_',
          scopeId: active.owner.id,
          writeId: `${runId}:${randomUUID()}`,
        };
        const write: DestinationWrite = {
          destination: 'persisted_message',
          scope: 'owner',
          source: 'assistant_reply',
          payload: prefix ? 'approved_prefix' : 'canonical_text',
          binding,
        };
        if (
          principal == null ||
          principal.tenantId !== active.owner.tenantId ||
          !decideDestinationWrite(write, {
            ...write,
            binding: { ...binding, scopeId: principal.id },
            version: destinationPolicyVersion,
            proof: prefix ? 'prefix_checked' : 'clean',
          }).ok
        )
          throw new ProviderTextProtectionError('blocked');
        active.approved = active.approved.slice(text.length);
      }
      return handler?.handle(event, data, metadata, graph);
    },
  };
}

const admitted = new WeakSet<object>();
const historyKeys = new Set(['provenance', 'sourceMessageId', 'sourceMessageIds']);
const supportedModel = /^gpt-4(?:o(?:-mini)?|\.1(?:-mini|-nano)?)(?:-\d{4}-\d{2}-\d{2})?$/;
const sqlVerb = /^(?:SELECT|WITH|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP)\b/i;
const sqlClause = /\b(?:FROM|AS|INTO|SET|TABLE)\b/i;

export function requiresAssistantProtection(appConfig?: AssistantConfig | null): boolean {
  return appConfig?.config?.outputProtection !== undefined;
}

/** Auxiliary producers do not share the reply's release boundary. */
export function allowsAssistantSideEffects(
  config?: AssistantConfig | null,
  enabled?: boolean,
): boolean {
  return enabled !== false && !requiresAssistantProtection(config);
}

export function runAssistantSideEffect<T>(
  config: AssistantConfig | null | undefined,
  run: () => T,
): T | undefined {
  return allowsAssistantSideEffects(config) ? run() : undefined;
}

export function isInteractiveAssistantRequest(req: object): boolean {
  return admitted.has(req);
}

export const admitAssistantRequest: RequestHandler = (req, res, next) => {
  const request = req as typeof req & {
    config?: AssistantConfig;
  };
  if (!requiresAssistantProtection(request.config)) {
    return next();
  }
  const body = req.body;
  const toolText = request.config?.config?.outputProtection?.toolText != null;
  if (
    req.method !== 'POST' ||
    /^\/resume\/?$/i.test(req.path) ||
    isTriggered(req) ||
    readScheduled(req) ||
    typeof body?.text !== 'string' ||
    body.compact ||
    body.isRegenerate ||
    body.isContinued ||
    body.editedContent != null ||
    body.files?.length ||
    body.quotes?.length ||
    body.responseMessageId != null ||
    (toolText &&
      ((req.path !== '/' && req.path !== `/${EModelEndpoint.agents}`) ||
        (body.parentMessageId != null && body.parentMessageId !== Constants.NO_PARENT)))
  ) {
    res.status(400).json({
      code: toolText ? ErrorTypes.TOOL_OUTPUT_UNSUPPORTED : ErrorTypes.ASSISTANT_OUTPUT_UNSUPPORTED,
      error: ErrorTypes.CONTENT_FILTER_BLOCK,
      message: toolText
        ? 'Start a new text-only Agent chat to use tool output protection.'
        : 'Start a regular text-only Agent turn to use assistant reply protection.',
    });
    return;
  }
  admitted.add(req);
  next();
};

const policyDigests = new WeakMap<Policy, string>();

function policyDigest(policy: Policy): string {
  const previous = policyDigests.get(policy);
  if (previous != null) return previous;
  const digest = createHash('sha256').update(JSON.stringify(policy)).digest('hex');
  policyDigests.set(policy, digest);
  return digest;
}

export function assistantBatchJob(config?: AssistantConfig | null): {
  assistantProtected?: true;
  assistantBatch?: true;
  assistantPolicyDigest?: string;
} {
  const policy = config?.config?.outputProtection?.assistantText;
  if (policy == null) return {};
  return policy.batching != null && createAssistantProtection(policy).batching != null
    ? {
        assistantProtected: true,
        assistantBatch: true,
        assistantPolicyDigest: policyDigest(policy),
      }
    : { assistantProtected: true };
}

export function rejectProtectedAssistantSteer(
  req: { config?: AssistantConfig },
  res: { status: (status: number) => { json: (body: { code: string }) => unknown } },
  next: () => void,
): void {
  if (!requiresAssistantProtection(req.config)) {
    return next();
  }
  res.status(501).json({ code: 'STEER_UNSUPPORTED' });
}

export function isAssistantProtectionError(error: unknown): boolean {
  return (
    error instanceof ProviderTextProtectionError && !(error instanceof ToolResultProtectionError)
  );
}

function classify(content: string): 'prose' | 'unsupported' {
  const text = content.trimStart();
  return text.startsWith('{') ||
    text.startsWith('[') ||
    text.includes('`') ||
    /<\/?think>/i.test(text) ||
    (sqlVerb.test(text) && sqlClause.test(text))
    ? 'unsupported'
    : 'prose';
}

/** Only literal ASCII patterns are certified; all regex features retain whole-reply semantics. */
function getBatching(
  config: ReturnType<typeof assistantTextProtectionSchema.parse>,
): ProviderTextProtection['batching'] {
  if (config.batching == null || config.starterPatterns?.length !== 0) return;
  let width = 0;
  for (const { regex } of config.customPatterns ?? []) {
    if (!/^[a-zA-Z0-9 _-]+$/.test(regex)) return;
    width = Math.max(width, regex.length);
  }
  if (width === 0) return;
  // Include the local structural controls, longest of which is eight characters.
  width = Math.max(width, 8);
  if (config.batching.batchBytes < (width - 1) * 2 || config.batching.flushMs > config.timeoutMs) {
    throw new ProviderTextProtectionError('incompatible');
  }
  if (PROVIDER_TEXT_BATCHING_VERSION !== 1) {
    throw new ProviderTextProtectionError('incompatible');
  }
  return { version: 1, ...config.batching, maxMatchChars: width };
}

// Prefix-sensitive structured-text classification is not window-local. The
// batched profile conservatively withholds these markers anywhere in the reply.
const structured = /[\x60[{]|<\/?think>/i;

export function excludeAssistantPrefix(row: {
  readonly finish_reason?: string | null;
  readonly isCreatedByUser?: boolean;
}): boolean {
  return (
    row.isCreatedByUser !== true &&
    (row.finish_reason === Constants.ASSISTANT_OUTPUT_BLOCKED_FINISH_REASON ||
      row.finish_reason === Constants.ASSISTANT_OUTPUT_FAILED_FINISH_REASON)
  );
}

export type AssistantRun = { Graph?: { providerTextProtection?: ProviderTextProtection } };

export function settleAssistantPrefix(
  run: AssistantRun | null | undefined,
  error: unknown,
  fields?: { finish_reason: string } | null,
): { fields: { finish_reason: string } | null | undefined; notice?: string } {
  if (run?.Graph?.providerTextProtection?.batching == null) return { fields };
  const blocked = error instanceof ProviderTextProtectionError && error.code === 'blocked';
  return {
    fields: fields ?? {
      finish_reason: String(
        blocked
          ? Constants.ASSISTANT_OUTPUT_BLOCKED_FINISH_REASON
          : Constants.ASSISTANT_OUTPUT_FAILED_FINISH_REASON,
      ),
    },
    ...(blocked && { notice: JSON.stringify({ type: ErrorTypes.ASSISTANT_OUTPUT_BLOCKED }) }),
  };
}

export function createAssistantProtection(config: Policy): AssistantProtection {
  if (PROVIDER_TEXT_PROTECTION_VERSION !== 1) {
    throw new ProviderTextProtectionError('incompatible');
  }
  const previous = compiled.get(config);
  if (previous != null) {
    return previous;
  }
  const parsed = assistantTextProtectionSchema.safeParse(config);
  if (!parsed.success) {
    throw new ProviderTextProtectionError('incompatible');
  }
  const { timeoutMs, maxCharacters = DEFAULT_PII_REDACTION_MAX_CHARACTERS } = parsed.data;
  let detector: ReturnType<typeof createPatternContentInspector>;
  try {
    detector = createPatternContentInspector(parsed.data, { linearTime: true });
  } catch {
    throw new ProviderTextProtectionError('unavailable');
  }
  const maxAttemptBytes = maxCharacters * 16 + 65_536;
  const batching = getBatching(parsed.data);
  const protection: AssistantProtection = {
    version: 1,
    maxCharacters,
    ...(batching != null && { batching }),
    timeoutMs,
    maxAttemptBytes,
    // A shared allowance for concurrent attempts using this deployment policy snapshot.
    maxBufferedBytes: Math.max(8_388_608, maxAttemptBytes),
    classify:
      batching == null ? classify : (text) => (structured.test(text) ? 'unsupported' : 'prose'),
    inspect({ content, target, signal }) {
      if (signal.aborted) return { version: 1, ok: false, error: { code: 'cancelled' } };
      if (content.length > maxCharacters) {
        return { version: 1, ok: false, error: { code: 'overflow' } };
      }
      const finding = detector.inspectFragment({
        ...target,
        id: 'assistant.text',
        path: '/text',
        format: 'plain',
        treatment: 'inspect_only',
        text: content,
      });
      if (finding != null) return { version: 1, ok: false, error: { code: 'blocked' } };
      return { version: 1, ok: true, value: { content, replacements: 0, categories: [] } };
    },
  };
  compiled.set(config, protection);
  return protection;
}

/** The pilot never opens another output producer alongside the protected model. */
export function createAssistantModel(
  agents: readonly AgentInputs[],
  multiAgent: boolean,
  maxCharacters?: number,
): BaseChatModel {
  const agent = agents[0];
  const options = agent?.clientOptions;
  if (
    agents.length !== 1 ||
    multiAgent ||
    agent.provider !== Providers.OPENAI ||
    options == null ||
    !supportedModel.test(options.model ?? '') ||
    options.streaming === false ||
    ('useResponsesApi' in options && options.useResponsesApi === true) ||
    ('fallbacks' in options && Array.isArray(options.fallbacks) && options.fallbacks.length > 0) ||
    agent.tools?.length ||
    agent.graphTools?.length ||
    agent.toolDefinitions?.length ||
    agent.toolRegistry?.size ||
    agent.subagentConfigs?.length
  ) {
    throw new ProviderTextProtectionError('unsupported');
  }
  const model = initializeModel({
    provider: Providers.OPENAI,
    clientOptions: options as OpenAIClientOptions,
  });
  if (!(model instanceof BaseChatModel)) {
    throw new ProviderTextProtectionError('incompatible');
  }
  // The SDK's prose gate intentionally passes provider controls through. This chat profile
  // admits only text, so check the native iterator before those controls reach graph state.
  const stream = model._streamResponseChunks;
  model._streamResponseChunks = async function* (messages, options) {
    let remaining = maxCharacters;
    for await (const chunk of stream.call(this, messages, options)) {
      const message = chunk.message;
      if (
        !AIMessageChunk.isInstance(message) ||
        typeof message.content !== 'string' ||
        message.tool_calls?.length ||
        message.tool_call_chunks?.length ||
        message.invalid_tool_calls?.length ||
        message.additional_kwargs.reasoning != null ||
        message.additional_kwargs.reasoning_content != null ||
        message.additional_kwargs.reasoning_details != null ||
        message.additional_kwargs.thinking != null ||
        message.additional_kwargs.signature != null ||
        message.additional_kwargs.function_call != null ||
        message.additional_kwargs.tool_calls?.length
      ) {
        throw new ProviderTextProtectionError('unsupported');
      }
      if (remaining != null && (remaining -= message.content.length) < 0) {
        throw new ProviderTextProtectionError('overflow');
      }
      yield chunk;
    }
  };
  model._generate = async () => {
    throw new ProviderTextProtectionError('unsupported');
  };
  return model;
}

type Projection = {
  readonly messageId?: string;
  readonly conversationId?: string | null;
  readonly text?: string;
  readonly content?: readonly unknown[];
  readonly finish_reason?: string | null;
  readonly unfinished?: boolean;
  readonly isCreatedByUser?: boolean;
  readonly tenantId?: string;
};

const withheldNotice = JSON.stringify({ type: ErrorTypes.ASSISTANT_OUTPUT_WITHHELD });
const blockedNotice = JSON.stringify({ type: ErrorTypes.ASSISTANT_OUTPUT_BLOCKED });

/** Protected producers emit only fixed, localizable status codes. */
export function assistantFailureNotice(config: AssistantConfig | undefined): string | undefined {
  return config?.config?.outputProtection?.assistantText == null ? undefined : withheldNotice;
}

function assistantParts(
  content: readonly unknown[] | undefined,
  remaining: number,
  authorizeNotice?: () => void,
): string {
  const parts: string[] = [];
  for (const part of content ?? []) {
    if (
      authorizeNotice != null &&
      part != null &&
      typeof part === 'object' &&
      'type' in part &&
      part.type === 'error' &&
      'error' in part &&
      (part.error === withheldNotice || part.error === blockedNotice) &&
      Object.keys(part).length === 2
    ) {
      authorizeNotice();
      continue;
    }
    if (
      part == null ||
      typeof part !== 'object' ||
      !('type' in part) ||
      part.type !== 'text' ||
      !('text' in part) ||
      typeof part.text !== 'string'
    ) {
      throw new ProviderTextProtectionError('unsupported');
    }
    remaining -= part.text.length;
    if (remaining < 0) throw new ProviderTextProtectionError('overflow');
    parts.push(part.text);
  }
  return parts.join('');
}

/** Reinspect the exact text projection. A stream decision does not authorize a message write. */
export function authorizeAssistantPersistence(
  config: AssistantConfig | undefined,
  owner: Owner | undefined,
  userId: string,
  message: Projection,
  required = false,
  destination: 'interactive_output' | 'persisted_message' = 'persisted_message',
): void {
  const policy = config?.config?.outputProtection?.assistantText;
  if (policy == null) {
    if (required) throw new ProviderTextProtectionError('unavailable');
    return;
  }
  if (
    owner == null ||
    !userId ||
    owner.id !== userId ||
    owner.tenantId === SYSTEM_TENANT_ID ||
    isReservedTenantId(owner.tenantId) ||
    (message.tenantId != null && message.tenantId !== owner.tenantId) ||
    !message.messageId ||
    !message.conversationId
  ) {
    throw new ProviderTextProtectionError('blocked');
  }
  const protection = createAssistantProtection(policy);
  const binding = {
    tenantId: owner.tenantId || '_',
    scopeId: userId,
    writeId: JSON.stringify([message.conversationId, message.messageId, randomUUID()]),
  };
  const text = assistantParts(message.content, protection.maxCharacters, () => {
    const write: DestinationWrite = {
      destination,
      scope: 'owner',
      source: 'system_metadata',
      payload: 'safe_metadata',
      binding,
    };
    if (
      !decideDestinationWrite(write, {
        ...write,
        version: destinationPolicyVersion,
        proof: 'allowlisted',
      }).ok
    )
      throw new ProviderTextProtectionError('blocked');
  });
  if (message.text && text && message.text !== text) {
    throw new ProviderTextProtectionError('unsupported');
  }
  const content = text || message.text || '';
  if (!content) return;
  if (protection.classify(content) !== 'prose')
    throw new ProviderTextProtectionError('unsupported');
  const signal = AbortSignal.timeout(protection.timeoutMs);
  const started = performance.now();
  const result = protection.inspect({
    version: 1,
    content,
    target: { source: 'message', field: 'text', provenance: 'model' },
    signal,
  });
  if (!result.ok) throw new ProviderTextProtectionError(result.error.code);
  if (result.value.content !== content || performance.now() - started >= protection.timeoutMs) {
    throw new ProviderTextProtectionError('blocked');
  }
  const prefix = excludeAssistantPrefix(message) || message.unfinished === true;
  const write: DestinationWrite = {
    destination,
    scope: 'owner',
    source: 'assistant_reply',
    payload: prefix ? 'approved_prefix' : 'canonical_text',
    binding,
  };
  if (
    !decideDestinationWrite(write, {
      ...write,
      proof: prefix ? 'prefix_checked' : 'clean',
      version: destinationPolicyVersion,
    }).ok
  )
    throw new ProviderTextProtectionError('blocked');
}

/** Failure status text is host-owned; only the interrupted assistant content needs this gate. */
export function authorizeAssistantFailureContent<T extends readonly unknown[] | undefined>(
  req: { config?: AssistantConfig; user?: Owner },
  userId: string,
  messageId: string,
  conversationId: string,
  content: T,
): T | undefined {
  try {
    authorizeAssistantPersistence(req.config, req.user, userId, {
      messageId,
      conversationId,
      content,
      unfinished: true,
    });
    return content;
  } catch (error) {
    if (!isAssistantProtectionError(error)) throw error;
    return undefined;
  }
}

function requiresReplay(job: ReplayJob): boolean {
  return job.metadata.assistantProtected === true || job.metadata.assistantBatch === true;
}

function permitsIncrementalReplay(config: AssistantConfig | undefined, job: ReplayJob): boolean {
  const policy = config?.config?.outputProtection?.assistantText;
  return (
    policy != null &&
    job.metadata.assistantBatch === true &&
    job.metadata.assistantPolicyDigest === policyDigest(policy) &&
    createAssistantProtection(policy).batching != null
  );
}

/** A stored snapshot is not fresh release evidence. Reinspect under the authorized current policy. */
export function authorizeAssistantResume(
  req: { config?: AssistantConfig; user?: Owner },
  job: ReplayJob,
  state: ResumeState | null,
): ResumeState | null {
  const required = requiresReplay(job);
  if (!required && req.config?.config?.outputProtection?.assistantText == null) return state;
  if (state == null) return null;
  try {
    if (
      req.user == null ||
      req.user.tenantId !== job.metadata.tenantId ||
      req.user.id !== job.metadata.userId
    )
      return null;
    if (!permitsIncrementalReplay(req.config, job)) {
      if (req.config?.config?.outputProtection?.assistantText == null) return null;
      const user = state.userMessage;
      return {
        runSteps: [],
        aggregatedContent: [],
        conversationId: job.metadata.conversationId ?? job.streamId,
        responseMessageId: job.metadata.responseMessageId ?? state.responseMessageId,
        ...(user && {
          userMessage: {
            messageId: user.messageId,
            parentMessageId: user.parentMessageId,
            conversationId: job.metadata.conversationId ?? job.streamId,
          },
        }),
      };
    }
    authorizeAssistantPersistence(
      req.config,
      req.user,
      job.metadata.userId,
      {
        messageId: state.responseMessageId ?? job.metadata.responseMessageId ?? `${job.createdAt}`,
        conversationId: state.conversationId ?? job.metadata.conversationId ?? job.streamId,
        content: state.aggregatedContent,
        unfinished: true,
      },
      required,
      'interactive_output',
    );
    return state;
  } catch (error) {
    if (!isAssistantProtectionError(error)) throw error;
    return null;
  }
}

export function protectsAssistantReplay(
  config: AssistantConfig | undefined,
  job: ReplayJob,
): boolean {
  return requiresReplay(job) || config?.config?.outputProtection?.assistantText != null;
}

function projectFinalMessage(
  message: FinalMessageFields | null | undefined,
): FinalMessageFields | null | undefined {
  if (message == null) return message;
  return {
    messageId: message.messageId,
    parentMessageId: message.parentMessageId,
    conversationId: message.conversationId,
    text: message.text,
    isCreatedByUser: message.isCreatedByUser,
    unfinished: message.unfinished,
    ...(typeof message.privacyRevision === 'string' && {
      privacyRevision: message.privacyRevision,
    }),
  };
}

/** Only primary reply content can inherit the assistant text decision. */
function projectAssistantFinal(
  event: FinalEvent & { generationProtocolVersion?: number },
): FinalEvent & { generationProtocolVersion?: number } {
  const reply = event.responseMessage;
  const response = projectFinalMessage(reply);
  if (reply && response) {
    response.content = reply.content?.map((part) => {
      if (
        part != null &&
        typeof part === 'object' &&
        'type' in part &&
        part.type === 'text' &&
        'text' in part
      ) {
        return { type: 'text', text: part.text };
      }
      // The existing guard checks fixed notices and denies unsupported parts.
      return part;
    });
    response.error = reply.error ? true : undefined;
    const reason = reply.finish_reason;
    if (
      reason === Constants.CANCELLED_FINISH_REASON ||
      reason === Constants.ASSISTANT_OUTPUT_BLOCKED_FINISH_REASON ||
      reason === Constants.ASSISTANT_OUTPUT_FAILED_FINISH_REASON
    ) {
      response.finish_reason = reason;
    }
  }
  return {
    final: true,
    generationProtocolVersion: event.generationProtocolVersion,
    generationCreatedAt: event.generationCreatedAt,
    terminalStatus: event.terminalStatus,
    reconcile: event.reconcile,
    reconcileReason: event.reconcileReason,
    aborted: event.aborted,
    earlyAbort: event.earlyAbort,
    conversation: event.conversation && { conversationId: event.conversation.conversationId },
    requestMessage: projectFinalMessage(event.requestMessage),
    responseMessage: response,
    ...(event.error && { error: { message: withheldNotice } }),
  };
}

/** Uncertified streams can deliver control frames and a checked FINAL, not producer events. */
export function projectAssistantReplayEvent(
  req: { config?: AssistantConfig; user?: Owner },
  job: ReplayJob,
  event: AssistantReplayFrame,
): AssistantReplayFrame | null {
  if (!protectsAssistantReplay(req.config, job)) return event;
  if ('final' in event && event.final === true) return projectAssistantFinal(event);
  if ('error' in event && !('event' in event) && !('final' in event)) {
    return {
      error: withheldNotice,
      ...('generationProtocolVersion' in event && {
        generationProtocolVersion: event.generationProtocolVersion,
      }),
    };
  }
  if (permitsIncrementalReplay(req.config, job)) return event;
  if ('event' in event) return null;
  if ('sync' in event && event.sync === true) {
    return {
      ...event,
      resumeState: authorizeAssistantResume(req, job, event.resumeState),
      pendingEvents: [],
    };
  }
  return event;
}

/** Each attachment checks its own replay sequence; a later attempt starts without prior evidence. */
export function createAssistantReplayGuard(
  req: { config?: AssistantConfig; user?: Owner },
  job: ReplayJob,
): (event: AssistantReplayFrame) => boolean {
  if (!protectsAssistantReplay(req.config, job)) {
    return () => true;
  }
  const config = req.config?.config?.outputProtection?.assistantText;
  const policy = config == null ? undefined : createAssistantProtection(config);
  const limit = policy?.maxCharacters ?? 0;
  const overlap = policy?.batching == null ? undefined : policy.batching.maxMatchChars - 1;
  let text = '';
  let length = 0;
  let denied = false;
  const retain = () => {
    if (overlap != null) text = text.slice(-overlap);
  };
  const check = (candidate: Projection) => {
    if (req.user == null || req.user.tenantId !== job.metadata.tenantId) return false;
    authorizeAssistantPersistence(
      req.config,
      req.user,
      job.metadata.userId,
      {
        ...candidate,
        messageId: job.metadata.responseMessageId ?? `${job.createdAt}`,
        conversationId: job.metadata.conversationId ?? job.streamId,
      },
      true,
      'interactive_output',
    );
    return true;
  };
  const verify = (event: AssistantReplayFrame): boolean => {
    if ('sync' in event && event.sync === true) {
      if (event.resumeState != null) {
        const state = event.resumeState;
        if (!authorizeAssistantResume(req, job, state)) return false;
        text = assistantParts(state.aggregatedContent, limit, () => undefined);
        length = text.length;
        retain();
      }
      return (
        !('pendingEvents' in event) ||
        (Array.isArray(event.pendingEvents) && event.pendingEvents.every(verify))
      );
    }
    if ('final' in event && 'responseMessage' in event && event.responseMessage != null) {
      const reply = event.responseMessage;
      if (
        (reply.unfinished ||
          excludeAssistantPrefix({
            isCreatedByUser: reply.isCreatedByUser,
            finish_reason:
              typeof reply.finish_reason === 'string' ? reply.finish_reason : undefined,
          })) &&
        !permitsIncrementalReplay(req.config, job)
      ) {
        const emptyAbort =
          'aborted' in event &&
          event.aborted === true &&
          (reply.text == null || reply.text === '') &&
          (reply.content == null || (Array.isArray(reply.content) && reply.content.length === 0));
        if (!emptyAbort) return false;
      }
      return check({
        ...reply,
        finish_reason: typeof reply.finish_reason === 'string' ? reply.finish_reason : undefined,
        tenantId: typeof reply.tenantId === 'string' ? reply.tenantId : undefined,
      });
    }
    if ('event' in event && event.event === 'on_message_delta') {
      if (!permitsIncrementalReplay(req.config, job)) return false;
      const { data } = event;
      if (typeof data !== 'object' || data == null) return false;
      const { delta } = data;
      if (
        typeof delta !== 'object' ||
        delta == null ||
        !('content' in delta) ||
        !Array.isArray(delta.content)
      )
        return false;
      const deltaText = assistantParts(delta.content, limit - length);
      length += deltaText.length;
      text += deltaText;
      const allowed = check({ text, unfinished: true });
      retain();
      return allowed;
    }
    return (
      !('event' in event) ||
      (permitsIncrementalReplay(req.config, job) && event.event !== 'on_reasoning_delta')
    );
  };
  return (event) => {
    if (denied) return false;
    try {
      denied = !verify(event);
    } catch (error) {
      if (!isAssistantProtectionError(error)) throw error;
      denied = true;
    }
    return !denied;
  };
}

/** Old assistant text is not trusted merely because the host loaded it. */
export function inspectAssistantHistory(
  protection: AssistantProtection,
  messages: readonly BaseMessage[],
  signal: AbortSignal,
): void {
  let remaining = protection.maxAttemptBytes;
  const deadline = performance.now() + protection.timeoutMs;
  for (const message of messages) {
    const type = message._getType();
    if (type !== 'ai' && type !== 'human') throw new ProviderTextProtectionError('unsupported');
    const assistant = type === 'ai' ? (message as AIMessage) : undefined;
    if (
      assistant != null &&
      (assistant.tool_calls?.length ||
        assistant.invalid_tool_calls?.length ||
        Object.keys(assistant.additional_kwargs).some((key) => !historyKeys.has(key)))
    ) {
      throw new ProviderTextProtectionError('unsupported');
    }

    let content = '';
    if (typeof message.content === 'string') {
      if (assistant == null) continue;
      content = message.content;
      remaining -= content.length * 4;
      if (remaining < 0) throw new ProviderTextProtectionError('overflow');
    } else {
      let parts: string[] | undefined;
      for (const part of message.content) {
        if (
          typeof part === 'string' ||
          part.type !== 'text' ||
          typeof part.text !== 'string' ||
          Object.keys(part).some((key) => key !== 'type' && key !== 'text')
        ) {
          throw new ProviderTextProtectionError('unsupported');
        }
        if (assistant == null || part.text === '') continue;
        remaining -= part.text.length * 4;
        if (remaining < 0) throw new ProviderTextProtectionError('overflow');
        if (content === '') content = part.text;
        else (parts ??= [content]).push(part.text);
      }
      if (parts != null) content = parts.join('');
    }
    if (content === '') continue;
    if (signal.aborted) throw new ProviderTextProtectionError('cancelled');
    if (performance.now() >= deadline) throw new ProviderTextProtectionError('timeout');
    if (protection.classify(content) !== 'prose')
      throw new ProviderTextProtectionError('unsupported');
    const result = protection.inspect({
      version: 1,
      content,
      target: { source: 'message', field: 'text', provenance: 'model' },
      signal,
    });
    if (!result.ok) throw new ProviderTextProtectionError(result.error.code);
    if (result.value.content !== content) throw new ProviderTextProtectionError('blocked');
    if (performance.now() >= deadline) throw new ProviderTextProtectionError('timeout');
  }
}
