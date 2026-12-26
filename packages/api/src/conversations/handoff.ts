import { createHash } from 'node:crypto';
import {
  ForkOptions,
  isEphemeralAgentId,
  DEFAULT_HANDOFF_RECEIPT_DAYS,
} from 'librechat-data-provider';
import type {
  HandoffForkFact,
  HandoffIntent,
  HandoffScope,
  HandoffStore,
} from '@librechat/data-schemas';
import type { RequestHandler } from 'express';
import type { TerminalJobClaim } from '~/stream/GenerationJobManager';
import type { createNativeFork } from './fork';
import type { GenerationJob } from '~/types';
import { getSafeErrorMetadata } from '~/utils/errors';
import { isTriggered } from '~/agents/chat/origin';
import { isEnabled } from '~/utils/common';

type HandoffTurn = Parameters<HandoffStore['bind']>[3];
type Fork = ReturnType<typeof createNativeFork>['forkConversationWithAnchor'];
type Options = Pick<Parameters<Fork>[0], 'filters' | 'legacyPii' | 'interfaceConfig'>;
type Draft = Omit<HandoffIntent, 'inputDigest'> & { input: string };
type Refused = { status: 'denied'; freshProposal?: true } | { status: 'unconfirmed' };
type Copied = { status: 'copied'; fact: HandoffForkFact };
type Result = Refused | Copied;
type Replay = Copied & { confirmed?: never; targetAgent?: never };
type Attempt =
  | Refused
  | (Copied & ({ acknowledged: false } | { acknowledged: true; targetAgent: string }));
type Prepared = Refused | Replay | (Copied & { targetAgent: string; confirmed: ConfirmedHandoff });
type Receipt = { id: string; settle(turn: HandoffTurn): Promise<void> };
type Publication = { persistenceFailed: boolean; publicationFenced?: true };
type Claim = Pick<TerminalJobClaim, 'streamId' | 'createdAt' | 'status'>;
type Logger = { error(message: string, metadata: object): void };

/** A copy that was just made for a confirmed proposal, whose one first turn may still start. */
export interface ConfirmedHandoff {
  id: string;
  conversationId: string;
  parentMessageId: string;
  /** Of the input as it was approved, and of the text its turn sends, which can be redacted. */
  inputDigest: string;
  textDigest: string;
}

/** Server-only capability. Never construct it from a chat request body. */
export interface HandoffAdmission {
  bind(
    scope: HandoffScope,
    input: string,
    turn: HandoffTurn,
    signal: AbortSignal,
  ): Promise<Receipt>;
}

function notAdmitted(): Error {
  return Object.assign(new Error('Session handoff admission was not confirmed.'), {
    code: 'HANDOFF_NOT_ADMITTED',
    status: 409,
  });
}

type Shape = {
  body: {
    conversationId?: string;
    clientRequestId?: string;
    parentMessageId?: string;
    overrideConvoId?: string;
    overrideUserMessageId?: string;
    overrideParentMessageId?: string;
    responseMessageId?: string;
    editedContent?: unknown;
    isRegenerate?: boolean;
    isContinued?: boolean;
    compact?: boolean;
    recoverySteerId?: string;
    endpointOption?: { endpoint?: string };
  };
};

export function checkHandoffRequest(
  req: Shape,
  scheduled: boolean,
  handoff: HandoffAdmission | undefined,
): void {
  if (handoff == null) return;
  const body = req.body;
  if (
    scheduled ||
    isTriggered(req) ||
    body.endpointOption?.endpoint !== 'agents' ||
    !body.conversationId ||
    body.conversationId === 'new' ||
    !body.parentMessageId ||
    typeof body.clientRequestId !== 'string' ||
    !body.clientRequestId ||
    body.clientRequestId.startsWith('steer-recovery:') ||
    body.overrideConvoId != null ||
    body.overrideUserMessageId != null ||
    body.overrideParentMessageId != null ||
    body.responseMessageId != null ||
    body.editedContent != null ||
    body.isRegenerate ||
    body.isContinued ||
    body.compact ||
    body.recoverySteerId != null
  ) {
    throw notAdmitted();
  }
}

export async function beginOrdinaryTurn(
  handoff: HandoffAdmission | undefined,
  begin: () => Promise<void>,
): Promise<void> {
  if (handoff == null) await begin();
}

export function sendEarlyGenerationStarted(
  handoff: HandoffAdmission | undefined,
  queued: boolean,
  send: () => void,
): void {
  if (handoff == null && !queued) send();
}

/** A refused handoff must not create synthetic history on the copy. */
export function handoffFailureWriter<Args extends unknown[], Result>(
  handoff: HandoffAdmission | undefined,
  hasRegisteredTurn: () => boolean,
  save: (...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result | void> {
  if (handoff == null) return save;
  return async (...args) => {
    if (hasRegisteredTurn()) return save(...args);
  };
}

type Message = {
  conversationId?: string | null;
  parentMessageId?: string | null;
  messageId: string;
};

/** Bind the resolved identity before provider catalog discovery or tool initialization. */
export async function admitResolvedAgent(
  agent: { id: string },
  admit?: (id: string) => Promise<void>,
): Promise<void> {
  if (admit == null) return;
  if (typeof agent.id !== 'string' || !agent.id || isEphemeralAgentId(agent.id)) {
    throw notAdmitted();
  }
  await admit(agent.id);
}

interface BoundTurn {
  admitAgent(agentId: string): Promise<void>;
  announce(agentId: string | null, send: () => void): void;
  verify(message: Message, response: string, historyLeaf: string | undefined): void;
  pauseReceipt(): [] | [undefined, string];
  complete(
    claim: Claim,
    response: Message,
    publication: Publication,
    unfinished: boolean,
  ): Promise<void>;
}

export function createHandoffTurn(
  handoff: HandoffAdmission | undefined,
  scope: { userId: string; tenantId?: string | null },
  text: string,
  ids: Omit<HandoffTurn, 'agentId'>,
  signal: AbortSignal,
  begin: () => Promise<void>,
): BoundTurn | undefined {
  if (handoff == null) return;
  const principal = { userId: scope.userId, tenantId: scope.tenantId ?? undefined };
  let attempted = false;
  let turn: HandoffTurn | undefined;
  let receipt: Receipt | undefined;
  let verified = false;
  return {
    async admitAgent(agentId: string) {
      if (attempted || signal.aborted) throw notAdmitted();
      attempted = true;
      const resolved = { ...ids, agentId };
      const confirm = await handoff.bind(principal, text, resolved, signal);
      if (signal.aborted) throw notAdmitted();
      await begin();
      if (signal.aborted) throw notAdmitted();
      turn = resolved;
      receipt = confirm;
    },
    announce(agentId, send) {
      if (turn == null || agentId !== turn.agentId || signal.aborted) throw notAdmitted();
      send();
    },
    verify(message: Message, response: string, historyLeaf: string | undefined) {
      if (
        turn == null ||
        signal.aborted ||
        verified ||
        historyLeaf !== turn.parentMessageId ||
        message.conversationId !== turn.conversationId ||
        message.parentMessageId !== turn.parentMessageId ||
        message.messageId !== turn.userMessageId ||
        response !== turn.responseMessageId
      ) {
        throw notAdmitted();
      }
      verified = true;
    },
    pauseReceipt() {
      return verified && receipt != null && !signal.aborted ? [undefined, receipt.id] : [];
    },
    async complete(claim, response, publication, unfinished) {
      if (
        turn != null &&
        verified &&
        terminalMatches(turn, claim, response, publication, unfinished)
      ) {
        await receipt?.settle(turn);
      }
    },
  };
}

/** Publish the terminal claim before confirming handoff completion. */
export function publishHandoffTerminal<Result extends Publication>(
  handoff: BoundTurn | undefined,
  claim: Claim,
  response: Message,
  unfinished: boolean,
  publish: () => Promise<Result>,
): Promise<Result> {
  const pending = publish();
  if (handoff == null) return pending;
  return pending.then(async (publication) => {
    await handoff.complete(claim, response, publication, unfinished);
    return publication;
  });
}

export function handoffResumeFence<T extends object>(
  observe: ReturnType<typeof recoverHandoffReceipt>,
  providerExecutionId: string | undefined,
  options: T,
): T & { expectedProviderExecutionId?: string } {
  return observe == null
    ? options
    : { ...options, expectedProviderExecutionId: providerExecutionId };
}

export function handoffMessageLimiters(
  ip: RequestHandler,
  user: RequestHandler,
  settings: { LIMIT_MESSAGE_IP?: string; LIMIT_MESSAGE_USER?: string },
): RequestHandler[] {
  const limiters: RequestHandler[] = [];
  if (isEnabled(settings.LIMIT_MESSAGE_IP)) limiters.push(ip);
  if (isEnabled(settings.LIMIT_MESSAGE_USER)) limiters.push(user);
  return limiters;
}

function terminalMatches(
  turn: HandoffTurn,
  claim: Claim,
  response: Message,
  publication: Publication,
  unfinished: boolean,
): boolean {
  return (
    claim.streamId === turn.generationId &&
    claim.createdAt === turn.generationCreatedAt &&
    claim.status === 'complete' &&
    response.conversationId === turn.conversationId &&
    response.parentMessageId === turn.userMessageId &&
    response.messageId === turn.responseMessageId &&
    !publication.persistenceFailed &&
    !publication.publicationFenced &&
    !unfinished
  );
}

async function settleReceipt(
  store: HandoffStore,
  scope: HandoffScope,
  id: string,
  turn: HandoffTurn,
  logger: Logger,
) {
  try {
    await store.settle(scope, id, turn);
  } catch (error) {
    logger.error('Session handoff receipt not confirmed', getSafeErrorMetadata(error));
  }
}

type Saved = Message & {
  user?: string;
  tenantId?: string | null;
  agent_id?: string;
  error?: boolean;
  unfinished?: boolean;
};

/** A paused generation can recover only an observer. The exact Mongo CAS still owns settlement. */
export function recoverHandoffReceipt(
  scope: HandoffScope,
  job: Pick<GenerationJob, 'createdAt' | 'metadata' | 'streamId' | 'status'>,
  id: string,
  conversationId: string,
  agentId: string | undefined,
  loadStore: () => Promise<HandoffStore>,
  logger: Logger,
):
  | ((claim: TerminalJobClaim, response: Saved, publication: Publication) => Promise<void>)
  | undefined {
  const meta = job.metadata;
  if (
    job.status !== 'requires_action' ||
    id !== meta.idempotencyClientRequestId ||
    meta.userId !== scope.userId ||
    meta.tenantId !== scope.tenantId ||
    meta.endpoint !== 'agents' ||
    !agentId ||
    agentId !== meta.agent_id ||
    job.streamId !== conversationId ||
    meta.conversationId !== conversationId ||
    meta.userMessage?.conversationId !== conversationId ||
    !meta.userMessage.parentMessageId ||
    !meta.userMessage.messageId ||
    !meta.responseMessageId
  )
    return;
  const turn = {
    agentId,
    conversationId,
    parentMessageId: meta.userMessage.parentMessageId,
    clientRequestId: id,
    userMessageId: meta.userMessage.messageId,
    responseMessageId: meta.responseMessageId,
    generationId: job.streamId,
    generationCreatedAt: job.createdAt,
  };
  return async (claim, response, publication) => {
    if (
      claim.userId !== scope.userId ||
      claim.conversationId !== conversationId ||
      response.user !== scope.userId ||
      (response.tenantId ?? undefined) !== scope.tenantId ||
      response.agent_id !== agentId ||
      response.error !== false ||
      !terminalMatches(turn, claim, response, publication, response.unfinished !== false)
    )
      return;
    try {
      await settleReceipt(await loadStore(), scope, id, turn, logger);
    } catch (error) {
      logger.error('Session handoff receipt store unavailable', getSafeErrorMetadata(error));
    }
  };
}

interface Ports {
  store: HandoffStore;
  /** Check current source visibility and permission to use the exact stored target agent. */
  authorize(scope: HandoffScope, intent: HandoffIntent): Promise<Options | false>;
  fork: Fork;
  logger: { error(message: string, metadata: object): void };
  /** How long the receipt of a copied chat stays readable. */
  receiptDays?: number;
}

const DAY_MS = 24 * 60 * 60_000;

interface Handoff {
  /** Issue from an already-authorized server selection. Copy and replay require fresh authority. */
  issue(scope: HandoffScope, draft: Draft): Promise<{ id: string }>;
  copy(scope: HandoffScope, id: string, input: string): Promise<Result>;
  /** `text` is what the first turn sends, where that differs from the approved input. */
  prepare(scope: HandoffScope, id: string, input: string, text?: string): Promise<Prepared>;
  /** Lets one turn start on the copy, in the process that executes it. */
  admit(scope: HandoffScope, confirmed: ConfirmedHandoff): HandoffAdmission;
}

function digest(input: string): string {
  return createHash('sha256').update(input, 'utf16le').digest('hex');
}

function active(intent: HandoffIntent): boolean {
  return intent.expiresAt.getTime() > Date.now();
}

/** Does not admit, enqueue or start a turn, including on replay. */
export function createSessionHandoff({
  store,
  authorize,
  fork,
  logger,
  receiptDays = DEFAULT_HANDOFF_RECEIPT_DAYS,
}: Ports): Handoff {
  async function copy(principal: HandoffScope, id: string, input: string): Promise<Attempt> {
    const scope = { ...principal };
    try {
      const entry = await store.read(scope, id);
      if (entry == null || entry.intent.inputDigest !== digest(input)) return { status: 'denied' };
      const { intent, fact } = entry;
      if (!(await authorize(scope, structuredClone(intent))) || !active(intent)) {
        return { status: 'denied' };
      }
      if (fact != null) return { status: 'copied', fact, acknowledged: false };

      // Only this call's acknowledged claim can invoke the native copy. Never release it.
      const claim = await store.claim(scope, id);
      if (claim == null) return { status: 'unconfirmed' };
      const options = await authorize(scope, structuredClone(intent));
      if (!options || !active(intent)) return { status: 'denied', freshProposal: true };
      const { conversationId, anchor, lineage, transcript } = intent.selection;
      const result = await fork({
        filters: options.filters,
        legacyPii: options.legacyPii,
        interfaceConfig: options.interfaceConfig,
        originalConvoId: conversationId,
        targetMessageId: anchor,
        requestUserId: scope.userId,
        option: ForkOptions.DIRECT_PATH,
        expectedLineage: lineage,
        expectedTranscript: transcript,
        sourceTenantId: scope.tenantId,
        transcriptOnly: true,
      });
      if (result.status === 'anchor_not_selected') return { status: 'denied', freshProposal: true };
      if (
        result.status !== 'copied' ||
        result.anchor.sourceMessageId !== anchor ||
        !(await store.record(scope, id, claim, result, {
          deadline: intent.expiresAt,
          keepUntil: new Date(Date.now() + receiptDays * DAY_MS),
        }))
      ) {
        return { status: 'unconfirmed' };
      }
      if (!(await authorize(scope, structuredClone(intent))) || !active(intent)) {
        return { status: 'unconfirmed' };
      }
      return {
        status: 'copied',
        fact: result,
        acknowledged: true,
        targetAgent: intent.targetAgent,
      };
    } catch (error) {
      logger.error('Session handoff copy not confirmed', getSafeErrorMetadata(error));
      return { status: 'unconfirmed' };
    }
  }

  const handoff: Handoff = {
    async issue(scope, draft) {
      const { selection, targetAgent, expiresAt, input } = structuredClone(draft);
      const { conversationId, anchor, lineage, transcript } = selection;
      const intent = {
        selection: { conversationId, anchor, lineage, transcript },
        targetAgent,
        expiresAt,
        inputDigest: digest(input),
      };
      if (
        !active(intent) ||
        !targetAgent ||
        !conversationId ||
        !anchor ||
        typeof transcript !== 'string' ||
        !/^[a-f0-9]{64}$/.test(transcript) ||
        lineage[lineage.length - 1] !== anchor ||
        new Set(lineage).size !== lineage.length
      ) {
        throw new TypeError('Invalid handoff intent');
      }
      return store.issue({ ...scope }, intent);
    },
    async copy(scope, id, input) {
      const result = await copy(scope, id, input);
      return result.status === 'copied'
        ? { status: 'copied', fact: result.fact }
        : { status: result.status };
    },
    async prepare(scope, id, input, text = input) {
      const attempt = await copy(scope, id, input);
      if (attempt.status !== 'copied') return attempt;
      const result = { status: 'copied', fact: attempt.fact } as const;
      // Reading a recorded copy never authorizes a fresh generation.
      if (!attempt.acknowledged) return result;
      const { conversationId, anchor } = result.fact;
      return {
        ...result,
        targetAgent: attempt.targetAgent,
        confirmed: {
          id,
          conversationId,
          parentMessageId: anchor.messageId,
          inputDigest: digest(input),
          textDigest: digest(text),
        },
      };
    },
    admit(scope, confirmed) {
      const owner = { ...scope };
      const { id, conversationId, parentMessageId, inputDigest, textDigest } = confirmed;
      return {
        async bind(principal, text, resolved, signal) {
          const turn = { ...resolved };
          if (
            signal.aborted ||
            principal.userId !== owner.userId ||
            principal.tenantId !== owner.tenantId ||
            turn.conversationId !== conversationId ||
            turn.parentMessageId !== parentMessageId ||
            typeof text !== 'string' ||
            digest(text) !== textDigest
          ) {
            throw notAdmitted();
          }
          try {
            const entry = await store.read(owner, id);
            if (entry?.fact?.conversationId === conversationId && entry.admission == null) {
              const { intent } = entry;
              const allowed = async () =>
                (await authorize(owner, structuredClone(intent))) &&
                active(intent) &&
                !signal.aborted;
              if (
                intent.targetAgent === turn.agentId &&
                (await allowed()) &&
                (await store.bind(owner, id, inputDigest, turn)) &&
                (await allowed())
              ) {
                return {
                  id,
                  async settle(completed) {
                    if (
                      !(Object.keys(turn) as (keyof HandoffTurn)[]).every(
                        (key) => turn[key] === completed[key],
                      )
                    )
                      return;
                    await settleReceipt(store, owner, id, turn, logger);
                  },
                };
              }
            }
          } catch (error) {
            logger.error('Session handoff admission not confirmed', getSafeErrorMetadata(error));
          }
          throw notAdmitted();
        },
      };
    },
  };
  return handoff;
}
