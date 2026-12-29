import {
  DEFAULT_PII_REDACTION_MAX_CHARACTERS,
  ErrorTypes,
  isFailurePart,
  PRIVATE_TEXT_MARKER,
  decideDestinationWrite,
  destinationPolicyVersion,
} from 'librechat-data-provider';
import type {
  DestinationEvidence,
  DestinationWrite,
  FiltersConfig,
  MessageFilterPiiConfig,
} from 'librechat-data-provider';
import type { RequestHandler, Request, Response } from 'express';
import type { MessageMethods } from '@librechat/data-schemas';
import type { PrivateTextCipher, TextKey } from './crypto';
import type { AssistantConfig } from '../assistant';
import type { UserTextKeyOptions } from './keys';
import {
  DISCORD_EVENT_SOURCE,
  SUBSCRIPTION_SOURCE,
  readEventSource,
  readTurnKind,
} from '../../agents/chat/origin';
import { ContentFilterError, isContentFilterError } from '../../middleware/contentFilter';
import { createWriterKeys, findPrivateTexts, messageText, replacesText } from './redact';
import { createPrivateTextCipher, createUserTextCipher } from './crypto';
import { inspectContent, inspectLargeContent } from '../runtime';
import { FIXED_SCHEDULE_DISPATCH_PATH } from '../../crypto/jwt';
import { authorizeAssistantPersistence } from '../assistant';
import { UNPROTECTED } from '../label';

interface PrivateTextMessage {
  messageId?: string;
  conversationId?: string | null;
  isCreatedByUser?: boolean;
  text?: string;
  privacyRevision?: string;
  privateTextTokens?: readonly string[];
}

interface TextOwner {
  readonly userId: string;
  readonly tenantId: string;
}

interface Capture extends TextOwner {
  readonly revision: string;
  readonly text: string;
  readonly envelope: string;
  /** The owner's own key, in base64. Absent for text under the deployment's text key. */
  readonly key?: string;
  readonly cipher: PrivateTextCipher;
  readonly admission: Promise<boolean>;
  readonly admit: (allowed: boolean) => void;
  readonly skipModel: () => void;
  readonly admissionState: () => boolean | undefined;
}

const storedMarker = new RegExp(PRIVATE_TEXT_MARKER, 'g');
const wholeMarker = new RegExp(`^${PRIVATE_TEXT_MARKER}$`);

const captures = new WeakMap<object, Capture>();

function capture(req: object, protectedText: SealedPrivateText & Pick<Capture, 'cipher'>): void {
  let resolveAdmission!: (allowed: boolean) => void;
  let admissionResult: boolean | undefined;
  const admission = new Promise<boolean>((resolve) => {
    resolveAdmission = resolve;
  });
  captures.set(req, {
    ...protectedText,
    admission,
    admit: (allowed) => {
      if (admissionResult === undefined) {
        admissionResult = allowed;
        resolveAdmission(allowed);
      }
    },
    skipModel: () => resolveAdmission(false),
    admissionState: () => admissionResult,
  });
}

/** What the process that runs a turn needs of its protected text: the original only sealed. */
export type SealedPrivateText = Pick<
  Capture,
  'userId' | 'tenantId' | 'revision' | 'text' | 'envelope' | 'key'
>;

export function readSealedPrivateText(req: object): SealedPrivateText | undefined {
  const found = captures.get(req);
  if (!found) return undefined;
  const { userId, tenantId, revision, text, envelope, key } = found;
  return { userId, tenantId, revision, text, envelope, ...(key && { key }) };
}

/**
 * Goes on with text that the ingress of another process protected: under the owner's key where it
 * was handed over with the text, else under the deployment's text key.
 */
export function restorePrivateText(req: object, sealed: SealedPrivateText, shared: TextKey): void {
  const cipher =
    sealed.key == null
      ? createPrivateTextCipher(shared)
      : createUserTextCipher(Buffer.from(sealed.key, 'base64'));
  capture(req, { ...sealed, cipher });
}

const CONTROL_ROUTES = new Set([
  'abort',
  'steer',
  'queued-turns',
  'stream',
  'status',
  'active',
  'resume',
]);

/** Every submitted text path can be denied before its route-specific filter runs. */
export function isPreDenialTextSubmission(req: Request): boolean {
  return req.method === 'POST' && typeof req.body?.text === 'string';
}

/** Only a new message of a chat has an owner-view text sidecar: typed, or the prompt of a run. */
export function isPrivateTextChatSubmission(req: Request): boolean {
  if (req.method !== 'POST' || typeof req.body?.text !== 'string') {
    return false;
  }
  const path = req.originalUrl?.split('?', 1)[0]?.replace(/\/$/, '');
  const base = '/api/agents/chat';
  if (path === base || path === FIXED_SCHEDULE_DISPATCH_PATH) {
    return true;
  }
  if (path == null || !path.startsWith(`${base}/`)) {
    return false;
  }
  const child = path.slice(base.length + 1);
  return child.length > 0 && !child.includes('/') && !CONTROL_ROUTES.has(child.toLowerCase());
}

function unavailable(): ContentFilterError {
  return new ContentFilterError({
    detectorId: 'pii-pattern',
    ...UNPROTECTED,
    source: 'message',
    field: 'text',
    provenance: 'user',
    fragmentId: 'chat.text',
    fragmentPath: '/text',
  });
}

type PrivateTextRequest = Request & {
  config?: { filters?: FiltersConfig; messageFilter?: { pii?: MessageFilterPiiConfig } };
};

/** A denial may persist a turn before the regular message filter runs. Never store unfiltered PII. */
export function rejectUnprotectedDeniedMessage(req: PrivateTextRequest, res: Response): boolean {
  const filters = req.config?.filters;
  const legacyPii = req.config?.messageFilter?.pii;
  const text = req.body?.text;
  if (
    typeof text === 'string' &&
    req.config == null &&
    req.originalUrl?.split('?', 1)[0]?.startsWith('/api/agents/chat')
  ) {
    res.status(400).json({
      error: ErrorTypes.CONTENT_FILTER_BLOCK,
      message: 'Private details could not be protected. Nothing was sent to the model.',
      rule: UNPROTECTED.ruleId,
    });
    return true;
  }
  if (
    typeof text !== 'string' ||
    (filters?.messages?.pii == null && legacyPii == null) ||
    captures.get(req)?.text === text
  ) {
    return false;
  }
  try {
    const finding = inspectContent([messageText(text)], { filters, legacyPii });
    if (finding == null) {
      return false;
    }
  } catch {
    // A broken policy must not turn a denial into unfiltered storage.
  }
  res.status(400).json({
    error: ErrorTypes.CONTENT_FILTER_BLOCK,
    message: 'Private details could not be protected. Nothing was sent to the model.',
    rule: UNPROTECTED.ruleId,
  });
  return true;
}

/** What the deployment's text key seals names its owner. What a person's own key seals need not. */
const ownerBinding = (
  { version }: Pick<PrivateTextCipher, 'version'>,
  { userId, tenantId }: TextOwner,
): string[] => (version === 'v1' ? [userId, tenantId] : []);

/** Where a stored original belongs: it opens for that message, revision and filtered text only. */
export function privateTextBinding(
  cipher: Pick<PrivateTextCipher, 'version'>,
  owner: TextOwner,
  message: PrivateTextMessage,
): string[] {
  return [
    ...ownerBinding(cipher, owner),
    message.conversationId ?? '',
    message.messageId ?? '',
    message.privacyRevision ?? '',
    message.text ?? '',
  ];
}

/** Event sources that start a run with a text its owner wrote. The server names the source. */
const OWNER_EVENT_SOURCES: ReadonlySet<string> = new Set([
  SUBSCRIPTION_SOURCE,
  DISCORD_EVENT_SOURCE,
]);

/**
 * Whether the text of a turn is its owner's own: they sent it now, here or in Discord, or wrote it
 * into the schedule that is due or the subscription that an event matched. Each of these has the
 * same `clientRequestId` on each attempt, so its markers stay. No other turn counts, also not a
 * kind that comes later.
 */
function isOwnText(req: Request): boolean {
  const kind = readTurnKind(req) ?? 'user';
  if (kind === 'user' || kind === 'schedule') return true;
  const source = kind === 'event' ? readEventSource(req) : undefined;
  return source != null && OWNER_EVENT_SOURCES.has(source);
}

/** Installed only on the authenticated Agent chat router, before any content consumer. */
export function createPrivateTextIngress(
  options: UserTextKeyOptions & {
    getFilters(req: Request): FiltersConfig | undefined;
    getLegacyPii(req: Request): MessageFilterPiiConfig | undefined;
  },
): RequestHandler {
  const readKey = createWriterKeys(options);
  /** Short texts without a match go on in the same step. */
  return async (req, res, next) => {
    const policy = { filters: options.getFilters(req), legacyPii: options.getLegacyPii(req) };
    if (!replacesText(policy) || typeof req.body?.text !== 'string') {
      next();
      return;
    }
    const body = req.body as {
      text: string;
      clientRequestId?: string;
      files?: object[];
      quotes?: string[];
      isEdited?: boolean;
      isContinued?: boolean;
      isRegenerate?: boolean;
      compact?: boolean;
      overrideParentMessageId?: string;
      overrideConvoId?: string;
      addedConvo?: boolean;
      editedContent?: unknown;
      recoverySteerId?: string;
      responseMessageId?: string;
    };
    const request = req as Request & {
      user?: { id?: string; tenantId?: string | null };
    };
    if (
      req.path === '/resume' ||
      !isOwnText(req) ||
      body.isEdited ||
      body.isContinued ||
      body.isRegenerate ||
      body.compact ||
      body.editedContent != null ||
      body.recoverySteerId != null ||
      (typeof body.clientRequestId === 'string' &&
        body.clientRequestId.startsWith('steer-recovery:')) ||
      body.overrideParentMessageId ||
      body.overrideConvoId ||
      body.addedConvo ||
      body.files?.length ||
      body.quotes?.length
    ) {
      next();
      return;
    }
    try {
      const limit =
        policy.filters?.messages?.pii?.maxCharacters ?? DEFAULT_PII_REDACTION_MAX_CHARACTERS;
      if (body.text.length > limit) {
        // The limit applies to replacement. Inspect the whole message before passing it on.
        if (await inspectLargeContent([messageText(body.text)], policy)) throw unavailable();
        next();
        return;
      }
      const found = findPrivateTexts([body.text], policy);
      if (!found) {
        next();
        return;
      }
      const userId = request.user?.id;
      const tenantId = request.user?.tenantId ?? '';
      if (
        !userId ||
        typeof body.clientRequestId !== 'string' ||
        body.clientRequestId.length > 256
      ) {
        throw unavailable();
      }
      const { key, cipher } = await readKey(userId);
      const revision = cipher.revision([body.clientRequestId, body.text]);
      // A keyed, turn-specific namespace prevents unrelated historical placeholders aliasing.
      const [text] = found.write(({ type, index }) => `[${type}_${index}_${revision}]`);
      capture(req, {
        userId,
        tenantId,
        revision,
        text,
        envelope: cipher.seal(body.text, [revision]),
        key,
        cipher,
      });
      body.text = text;
      next();
    } catch {
      res.status(400).json({
        error: ErrorTypes.CONTENT_FILTER_BLOCK,
        message: 'Private details could not be protected. Nothing was sent to the model.',
        rule: UNPROTECTED.ruleId,
      });
    }
  };
}

type SubmissionRequest = { user?: { id?: string; tenantId?: string }; config?: AssistantConfig };

/** Only a user turn that will persist its sidecar advertises an owner-readable revision. */
export function stampPrivateTextMessage<T extends PrivateTextMessage>(
  req: SubmissionRequest | undefined,
  message: T,
  willPersist = true,
): T & { privacyRevision?: string } {
  const capture = req == null ? undefined : captures.get(req);
  if (capture == null || message.isCreatedByUser !== true) return message;
  const principal = req?.user;
  const write: DestinationWrite = {
    destination: 'interactive_output',
    scope: 'owner',
    source: 'user_message',
    payload: 'canonical_text',
    binding: policyBinding(principal?.id ?? '', principal?.tenantId ?? '', capture.revision),
  };
  if (
    capture.admissionState() === false ||
    message.text !== capture.text ||
    !decideDestinationWrite(write, {
      ...write,
      binding: policyBinding(capture.userId, capture.tenantId, capture.revision),
      version: destinationPolicyVersion,
      proof: 'redacted',
    }).ok
  )
    throw unavailable();
  if (willPersist) message.privacyRevision = capture.revision;
  return message;
}

/** Only the request that ran ingress may skip its exact, already-inspected submitted text. */
export function getPreinspectedPrivateText(req: Request): string | undefined {
  const capture = captures.get(req);
  return capture != null && req.body?.text === capture.text ? capture.text : undefined;
}

/** Only call with server-owned canonical rows; generic writes strip their private revision. */
export function getPrivateTextInspectionTokens(
  messages: readonly (PrivateTextMessage | null | undefined)[],
): ReadonlySet<string> {
  const tokens = new Set<string>();
  // Mirror the existing provider work and maximum transformed-text ceilings.
  if (messages.length > 4096) {
    return tokens;
  }
  for (const message of messages) {
    if (message?.isCreatedByUser !== true || typeof message.text !== 'string') {
      continue;
    }
    if (message.text.length > 524288) {
      return new Set();
    }
    if ((message.privateTextTokens?.length ?? 0) > 4096) {
      return new Set();
    }
    for (const token of message.privateTextTokens ?? []) {
      if (wholeMarker.test(token) && message.text.includes(token)) {
        tokens.add(token);
        if (tokens.size > 4096) {
          return new Set();
        }
      }
    }
    for (const match of message.text.matchAll(storedMarker)) {
      if (match[1] === message.privacyRevision) {
        tokens.add(match[0]);
        if (tokens.size > 4096) {
          return new Set();
        }
      }
    }
  }
  return tokens;
}

/** The preliminary job record precedes the created event and may be read by Stop. */
export function stampPreliminaryPrivateTextMessage<T extends PrivateTextMessage>(
  req: object | undefined,
  message: T | null,
): (T & { privacyRevision?: string }) | null {
  if (message == null) {
    return null;
  }
  const capture = req == null ? undefined : captures.get(req);
  if (capture != null && capture.text === message.text) {
    return { ...message, privacyRevision: capture.revision };
  }
  return message;
}

function policyBinding(userId: string, tenantId: string, writeId: string) {
  return {
    tenantId: tenantId === '' ? 'standalone' : `tenant:${tenantId}`,
    scopeId: userId,
    writeId,
  };
}

/** Encrypts against final server-resolved message identity, then commits both views in one write. */
export async function savePrivateTextMessage(
  save: MessageMethods['saveMessage'],
  req: SubmissionRequest | undefined,
  ...args: Parameters<MessageMethods['saveMessage']>
): ReturnType<MessageMethods['saveMessage']> {
  const [ctx, message, metadata] = args;
  const capture = req == null ? undefined : captures.get(req);
  if (message.isCreatedByUser !== true) {
    const user = req?.user;
    authorizeAssistantPersistence(
      req?.config,
      user?.id == null ? undefined : { id: user.id, tenantId: user.tenantId },
      ctx.userId,
      message,
    );
    return save(...args);
  }
  if (capture == null) {
    if (message.privacyRevision != null) throw unavailable();
    return save(...args);
  }
  const principal = req?.user;
  if (
    capture.admissionState() === false ||
    message.text !== capture.text ||
    principal?.id !== capture.userId ||
    (principal.tenantId ?? '') !== capture.tenantId
  ) {
    throw unavailable();
  }
  if (
    (message.tenantId != null && message.tenantId !== capture.tenantId) ||
    !message.messageId ||
    !message.conversationId ||
    message.newMessageId
  ) {
    throw unavailable();
  }
  const revision = capture.revision;
  const writeId = JSON.stringify([message.conversationId, message.messageId, revision]);
  const write: DestinationWrite = {
    destination: 'persisted_message',
    scope: 'owner',
    source: 'user_message',
    payload: 'canonical_text',
    binding: policyBinding(ctx.userId, capture.tenantId, writeId),
  };
  const evidence: DestinationEvidence = {
    ...write,
    binding: policyBinding(capture.userId, capture.tenantId, writeId),
    version: destinationPolicyVersion,
    proof: 'redacted',
  };
  if (!decideDestinationWrite(write, evidence).ok) throw unavailable();
  const { cipher } = capture;
  const original = cipher.open(capture.envelope, [...ownerBinding(cipher, capture), revision]);
  const envelope = cipher.seal(
    original,
    privateTextBinding(cipher, capture, { ...message, privacyRevision: revision }),
  );
  const sidecar: DestinationWrite = { ...write, payload: 'owner_original' };
  if (
    !decideDestinationWrite(sidecar, { ...evidence, payload: 'owner_original', proof: 'sealed' }).ok
  ) {
    throw unavailable();
  }
  const saved = await save(
    ctx,
    { ...message, tenantId: capture.tenantId || undefined },
    {
      ...metadata,
      privateText: { envelope, revision },
    },
  );
  if (
    saved?.privacyRevision !== revision ||
    saved.text !== capture.text ||
    saved.messageId !== message.messageId ||
    saved.conversationId !== message.conversationId
  ) {
    throw unavailable();
  }
  return saved;
}

/** An edited reply may reuse an existing protected parent, but cannot rewrite it. */
async function verifyEditedPrivateParent(
  get: MessageMethods['getPersistedPrivateTextId'],
  req: SubmissionRequest,
  edited: boolean,
  userId: string,
  message: Parameters<MessageMethods['saveMessage']>[1],
): Promise<{ _id: string } | undefined> {
  if (!edited || message.privacyRevision == null || captures.has(req)) return;
  const tenantId = req.user?.tenantId;
  if (
    !userId ||
    req.user?.id !== userId ||
    message.isCreatedByUser !== true ||
    (message.tenantId != null && message.tenantId !== tenantId) ||
    !message.privacyRevision ||
    !message.messageId ||
    !message.conversationId ||
    message.newMessageId ||
    typeof message.text !== 'string'
  ) {
    throw unavailable();
  }
  const id = await get({
    userId,
    tenantId,
    messageId: message.messageId,
    conversationId: message.conversationId,
    text: message.text,
    privacyRevision: message.privacyRevision,
  });
  if (!id) throw unavailable();
  return { _id: id };
}

type PausedMessage = Parameters<MessageMethods['saveMessage']>[1];
type SavedTurn = { message?: object | null; conversation?: object | null };

/** Verify a reused parent, or retry the writes needed before publishing a pause. */
export async function persistPausedUserMessage<Options>({
  req,
  edited,
  userId,
  message,
  client,
  get,
  save,
  recover,
  observe,
}: {
  req: SubmissionRequest;
  edited: boolean;
  userId: string;
  message: PausedMessage | null | undefined;
  client?: {
    skipSaveUserMessage?: boolean;
    skipSaveConvo?: boolean;
    getSaveOptions?: () => Options;
    saveMessageToDatabase?: (
      message: PausedMessage,
      options: Options,
      userId: string,
    ) => Promise<SavedTurn | null | undefined>;
  };
  get: MessageMethods['getPersistedPrivateTextId'];
  save: (message: PausedMessage) => ReturnType<MessageMethods['saveMessage']>;
  recover: (row: { _id?: unknown }, context: string) => Promise<unknown>;
  observe: (write: Promise<SavedTurn>) => void;
}): Promise<void> {
  if (client?.skipSaveUserMessage) return;
  if (!message) throw new Error('User message was unavailable before HITL pause');

  const parent = await verifyEditedPrivateParent(get, req, edited, userId, message);
  const context = 'api/server/controllers/agents/request.js';
  if (parent) {
    await recover(parent, `${context} - verified paused user reference`);
    return;
  }

  if (
    typeof client?.saveMessageToDatabase === 'function' &&
    typeof client.getSaveOptions === 'function'
  ) {
    // Retry both the message and conversation writes, and report them to the signal.
    const saved = await client.saveMessageToDatabase(message, client.getSaveOptions(), userId);
    if (!saved?.message) throw new Error('User message could not be persisted before HITL pause');
    if (!client.skipSaveConvo && !saved.conversation) {
      throw new Error('Conversation could not be persisted before HITL pause');
    }
    observe(Promise.resolve(saved));
    return;
  }

  const saved = await save(message);
  if (!saved) throw new Error('User message could not be persisted before HITL pause');
  await recover(saved, `${context} - recovered paused user reference`);
}

export async function saveTerminalUserMessage(
  store: Pick<MessageMethods, 'saveMessage' | 'getPersistedPrivateTextId'>,
  req: SubmissionRequest,
  edited: boolean,
  ...args: Parameters<MessageMethods['saveMessage']>
): Promise<{ _id?: unknown } | null | undefined> {
  return (
    (await verifyEditedPrivateParent(
      store.getPersistedPrivateTextId,
      req,
      edited,
      args[0].userId,
      args[1],
    )) ?? savePrivateTextMessage(store.saveMessage, req, ...args)
  );
}

/** Must complete before sendCompletion. Existing cancellation/deletion still owns the run. */
export async function requirePrivateTextPersistence(
  req: object | undefined,
  start: () => Promise<{ message?: PrivateTextMessage | null } | undefined>,
  onPersisted?: () => void,
): Promise<void> {
  const capture = req == null ? undefined : captures.get(req);
  if (capture == null) {
    return;
  }
  try {
    if (capture.admissionState() === false) {
      throw unavailable();
    }
    const result = await start();
    if (
      capture.admissionState() === false ||
      result?.message?.privacyRevision !== capture.revision ||
      result.message.text !== capture.text
    ) {
      throw unavailable();
    }
    capture.admit(true);
    onPersisted?.();
  } catch (error) {
    capture.admit(false);
    throw error;
  }
}

/** Optional model side effects share the turn's admission decision, without starting its write. */
export async function requirePrivateTextAdmission(
  req: object | undefined,
  signal?: AbortSignal,
): Promise<void> {
  const capture = req == null ? undefined : captures.get(req);
  if (capture == null) {
    return;
  }
  if (signal?.aborted) {
    throw unavailable();
  }
  let abort!: () => void;
  const cancelled = new Promise<boolean>((resolve) => {
    abort = () => resolve(false);
    signal?.addEventListener('abort', abort, { once: true });
  });
  try {
    if (!(await Promise.race([capture.admission, cancelled])) || signal?.aborted) {
      throw unavailable();
    }
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

export function rejectPrivateTextAdmission(req: object | undefined): void {
  if (req != null) {
    captures.get(req)?.admit(false);
  }
}

/** Leave a clean no-model turn pending for the parent write, not for auxiliary model calls. */
export function settlePrivateTextCompletion(
  req: object | undefined,
  content: readonly { type: string }[] | undefined,
  signal: AbortSignal | undefined,
  run:
    | {
        Graph?: { signal?: AbortSignal | null } | null;
        getHaltReason?: () => string | undefined;
        getInterrupt?: () => unknown;
      }
    | null
    | undefined,
  cancel?: () => unknown,
): void {
  const capture = req == null ? undefined : captures.get(req);
  if (capture == null || capture.admissionState() === true) {
    return;
  }
  if (
    capture.admissionState() === false ||
    content == null ||
    signal?.aborted ||
    run?.Graph?.signal?.aborted ||
    run?.getHaltReason?.() != null ||
    run?.getInterrupt?.() != null ||
    content.some(isFailurePart)
  ) {
    capture.admit(false);
    cancel?.();
    return;
  }
  capture.skipModel();
}

/** Stop before protected admission owns no persisted turn. Ordinary Stop retains its writer. */
export function bindPrivateTextPersistenceAbort(
  req: object | undefined,
  signal: AbortSignal | undefined,
  start: () => unknown,
  cancel: () => unknown,
): () => void {
  const abort = () => {
    const capture = req == null ? undefined : captures.get(req);
    if (capture != null && capture.admissionState() !== true) {
      capture.admit(false);
      cancel();
      return;
    }
    start();
  };
  if (signal?.aborted) {
    abort();
    return () => {};
  }
  signal?.addEventListener('abort', abort, { once: true });
  return () => signal?.removeEventListener('abort', abort);
}

/** Recovery may retain ordinary failures, but cannot revive an unadmitted protected turn. */
export async function savePrivateTextErrorTurn<T>(
  req: object | undefined,
  error: unknown,
  save: () => Promise<T>,
): Promise<T | undefined> {
  const capture = req == null ? undefined : captures.get(req);
  if (capture != null) {
    if (capture.admissionState() !== true && isContentFilterError(error)) {
      capture.admit(false);
    }
    if (capture.admissionState() === false) {
      return;
    }
  }
  return save();
}

/** Ordinary startup stays immediate; protected revisions are announced only after admission. */
export function deferPrivateTextStart(
  req: object | undefined,
  onStart: ((message: PrivateTextMessage, responseId: string, isNew: boolean) => void) | undefined,
  message: PrivateTextMessage,
  responseId: string,
  isNew: boolean,
): (() => void) | undefined {
  if (typeof onStart !== 'function') {
    return;
  }
  if (req == null || !captures.has(req)) {
    onStart(message, responseId, isNew);
    return;
  }
  let announced = false;
  return () => {
    if (!announced) {
      announced = true;
      onStart(message, responseId, isNew);
    }
  };
}

/** Runs only after the exact native payload passes its policy callback. */
export function getPrivateTextAdmission(
  req: object | undefined,
  start: (() => Promise<{ message?: PrivateTextMessage | null } | undefined>) | undefined,
  onPersisted?: () => void,
): (() => Promise<void>) | undefined {
  if (req == null || !captures.has(req)) {
    return;
  }
  if (start == null) {
    throw unavailable();
  }
  return () => requirePrivateTextPersistence(req, start, onPersisted);
}

/**
 * Stop has a different request and cannot retrieve the original plaintext. Verify
 * protected rows instead of rewriting their canonical text. Older job records may
 * omit the revision, so their prerequisite is an insert-only write.
 */
export async function saveAbortedUserMessage(
  store: Pick<MessageMethods, 'saveMessage' | 'getPersistedPrivateTextId'>,
  ctx: Parameters<MessageMethods['saveMessage']>[0],
  message: Parameters<MessageMethods['saveMessage']>[1],
  metadata: Parameters<MessageMethods['saveMessage']>[2],
  tenantId?: string,
  finalEvent?: { requestMessage?: { privacyRevision?: string } | null },
): Promise<{ _id?: unknown }> {
  const revision = message.privacyRevision;
  if (typeof revision !== 'string' || revision.length === 0) {
    if (!message.messageId || !message.conversationId) {
      throw unavailable();
    }
    const saved = await store.saveMessage(ctx, message, { ...metadata, insertOnly: true });
    if (
      saved == null ||
      saved.messageId !== message.messageId ||
      saved.conversationId !== message.conversationId ||
      saved.text !== message.text
    ) {
      throw unavailable();
    }
    if (typeof saved.privacyRevision === 'string' && saved.privacyRevision.length > 0) {
      if (typeof saved.text !== 'string') {
        throw unavailable();
      }
      const exists = await store.getPersistedPrivateTextId({
        userId: ctx.userId,
        tenantId,
        conversationId: message.conversationId,
        messageId: message.messageId,
        text: saved.text,
        privacyRevision: saved.privacyRevision,
      });
      if (!exists) {
        throw unavailable();
      }
      if (finalEvent?.requestMessage != null) {
        finalEvent.requestMessage.privacyRevision = saved.privacyRevision;
      }
    }
    return { _id: saved._id };
  }
  if (!message.messageId || !message.conversationId || typeof message.text !== 'string') {
    throw unavailable();
  }
  const persisted = await store.getPersistedPrivateTextId({
    userId: ctx.userId,
    tenantId,
    conversationId: message.conversationId,
    messageId: message.messageId,
    text: message.text,
    privacyRevision: revision,
  });
  if (!persisted) {
    throw unavailable();
  }
  return { _id: persisted };
}
