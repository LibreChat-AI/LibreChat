import { createHash } from 'node:crypto';
import { ForkOptions } from 'librechat-data-provider';
import type {
  HandoffForkFact,
  HandoffIntent,
  HandoffScope,
  HandoffStore,
} from '@librechat/data-schemas';
import type { SerializableJobData } from '~/stream/interfaces/IJobStore';
import type { createNativeFork } from './fork';
import { getSafeErrorMetadata } from '~/utils/errors';

type HandoffTurn = Parameters<HandoffStore['bind']>[3];
type Fork = ReturnType<typeof createNativeFork>['forkConversationWithAnchor'];
type Options = Pick<Parameters<Fork>[0], 'filters' | 'legacyPii' | 'interfaceConfig'>;
type Draft = Omit<HandoffIntent, 'inputDigest'> & { input: string };
type Refused = { status: 'denied' | 'unconfirmed' };
type Copied = { status: 'copied'; fact: HandoffForkFact };
type Result = Refused | Copied;
type Attempt = Refused | (Copied & { acknowledged: boolean });
type Prepared = Refused | (Copied & { admission?: HandoffAdmission });
type Observe = (turn: HandoffTurn) => Promise<void>;

/** Server-only capability. Never construct it from a chat request body. */
export interface HandoffAdmission {
  bind(
    scope: HandoffScope,
    input: string,
    turn: HandoffTurn,
    signal: AbortSignal,
  ): Promise<Observe>;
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
  _isAgentTrigger?: boolean;
};

export function checkHandoffRequest(req: Shape, scheduled: boolean): void {
  const body = req.body;
  if (
    scheduled ||
    req._isAgentTrigger ||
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

/** A refused handoff must not create synthetic history on the copy. */
export function handoffFailureWriter<Args extends unknown[], Result>(
  handoff: HandoffAdmission | undefined,
  hasStarted: () => boolean,
  save: (...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result | void> {
  if (handoff == null) return save;
  return async (...args) => {
    if (hasStarted()) return save(...args);
  };
}

type Started = {
  conversationId?: string | null;
  parentMessageId?: string | null;
  messageId: string;
};

export async function bindHandoffTurn(
  handoff: HandoffAdmission,
  scope: HandoffScope,
  text: string,
  turn: HandoffTurn,
  signal: AbortSignal,
  readJob: () => Promise<SerializableJobData | null | undefined>,
): Promise<{
  verify: (message: Started, response: string, historyLeaf: string | undefined) => void;
  observe: (message: Started, response: string) => Promise<void>;
}> {
  const observe = await handoff.bind(scope, text, turn, signal);
  const matches = (message: Started, response: string) =>
    message.conversationId === turn.conversationId &&
    message.parentMessageId === turn.parentMessageId &&
    message.messageId === turn.userMessageId &&
    response === turn.responseMessageId;
  return {
    verify(message, response, historyLeaf) {
      if (signal.aborted || historyLeaf !== turn.parentMessageId || !matches(message, response)) {
        throw notAdmitted();
      }
    },
    async observe(message, response) {
      if (!matches(message, response)) return;
      const job = await readJob();
      if (
        job?.createdEventEmitted === true &&
        job.streamId === turn.generationId &&
        job.createdAt === turn.generationCreatedAt &&
        job.userId === scope.userId &&
        job.tenantId === scope.tenantId &&
        job.conversationId === turn.conversationId &&
        job.idempotencyClientRequestId === turn.clientRequestId &&
        job.userMessage != null &&
        matches(job.userMessage, job.responseMessageId ?? '')
      ) {
        await observe(turn);
      }
    },
  };
}

interface Ports {
  store: HandoffStore;
  /** Check current source visibility and permission to use the exact stored target agent. */
  authorize(scope: HandoffScope, intent: HandoffIntent): Promise<Options | false>;
  fork: Fork;
  logger: { error(message: string, metadata: object): void };
}

interface Handoff {
  /** Issue from an already-authorized server selection. Copy and replay require fresh authority. */
  issue(scope: HandoffScope, draft: Draft): Promise<{ id: string }>;
  copy(scope: HandoffScope, id: string, input: string): Promise<Result>;
  prepare(scope: HandoffScope, id: string, input: string): Promise<Prepared>;
}

function digest(input: string): string {
  return createHash('sha256').update(input, 'utf16le').digest('hex');
}

function active(intent: HandoffIntent): boolean {
  return intent.expiresAt.getTime() > Date.now();
}

/** Does not admit, enqueue or start a turn, including on replay. */
export function createSessionHandoff({ store, authorize, fork, logger }: Ports): Handoff {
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
      if (!options || !active(intent)) return { status: 'denied' };
      const { conversationId, anchor, lineage } = intent.selection;
      const result = await fork({
        filters: options.filters,
        legacyPii: options.legacyPii,
        interfaceConfig: options.interfaceConfig,
        originalConvoId: conversationId,
        targetMessageId: anchor,
        requestUserId: scope.userId,
        option: ForkOptions.DIRECT_PATH,
        expectedLineage: lineage,
        transcriptOnly: true,
      });
      if (result.status === 'anchor_not_selected') return { status: 'denied' };
      if (
        result.status !== 'copied' ||
        result.anchor.sourceMessageId !== anchor ||
        !(await store.record(scope, id, claim, result))
      ) {
        return { status: 'unconfirmed' };
      }
      if (!(await authorize(scope, structuredClone(intent))) || !active(intent)) {
        return { status: 'denied' };
      }
      return { status: 'copied', fact: result, acknowledged: true };
    } catch (error) {
      logger.error('Session handoff copy not confirmed', getSafeErrorMetadata(error));
      return { status: 'unconfirmed' };
    }
  }

  const handoff: Handoff = {
    async issue(scope, draft) {
      const { selection, targetAgent, expiresAt, input } = structuredClone(draft);
      const { conversationId, anchor, lineage } = selection;
      const intent = {
        selection: { conversationId, anchor, lineage },
        targetAgent,
        expiresAt,
        inputDigest: digest(input),
      };
      if (
        !active(intent) ||
        !targetAgent ||
        !conversationId ||
        !anchor ||
        lineage[lineage.length - 1] !== anchor ||
        new Set(lineage).size !== lineage.length
      ) {
        throw new TypeError('Invalid handoff intent');
      }
      return store.issue({ ...scope }, intent);
    },
    async copy(scope, id, input) {
      const result = await copy(scope, id, input);
      return result.status === 'copied' ? { status: 'copied', fact: result.fact } : result;
    },
    async prepare(scope, id, input) {
      const owner = { ...scope };
      const attempt = await copy(owner, id, input);
      if (attempt.status !== 'copied') return attempt;
      const result = { status: 'copied', fact: attempt.fact } as const;
      // Reading a recorded copy never authorizes a fresh generation.
      if (!attempt.acknowledged) return result;
      const {
        conversationId,
        anchor: { messageId },
      } = result.fact;
      const confirmedDigest = digest(input);
      return {
        ...result,
        admission: {
          async bind(principal, text, resolved, signal) {
            const turn = { ...resolved };
            if (
              signal.aborted ||
              principal.userId !== owner.userId ||
              principal.tenantId !== owner.tenantId ||
              turn.conversationId !== conversationId ||
              turn.parentMessageId !== messageId ||
              typeof text !== 'string' ||
              digest(text) !== confirmedDigest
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
                  (await store.bind(owner, id, confirmedDigest, turn)) &&
                  (await allowed())
                ) {
                  return async (observed) => {
                    if (
                      !(Object.keys(turn) as (keyof HandoffTurn)[]).every(
                        (key) => turn[key] === observed[key],
                      )
                    ) {
                      return;
                    }
                    try {
                      await store.settle(owner, id, turn);
                    } catch (error) {
                      logger.error(
                        'Session handoff receipt not confirmed',
                        getSafeErrorMetadata(error),
                      );
                    }
                  };
                }
              }
            } catch (error) {
              logger.error('Session handoff admission not confirmed', getSafeErrorMetadata(error));
            }
            throw notAdmitted();
          },
        },
      };
    },
  };
  return handoff;
}
