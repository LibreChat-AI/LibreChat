import { Constants } from 'librechat-data-provider';
import type { MessageMethods, IMessage } from '@librechat/data-schemas';
import type { SerializableJobData } from '~/stream/interfaces/IJobStore';
import type { GenerationJob } from '~/types/stream';
import { isTriggered } from '~/agents/chat/origin';

export const COMPLETION_MESSAGE_SELECT = '-_id messageId parentMessageId isCreatedByUser';

type Edge = Pick<IMessage, 'messageId' | 'parentMessageId' | 'isCreatedByUser'>;
type Target = { status: 'missing' | 'unsafe' } | { status: 'ready'; id: string };

/** Only extend an unambiguous lineage that still reaches the conversation's newest row.
 * A user-only tip is already occupied, even though it has no assistant response yet. */
export function completionParent(messages: Edge[], anchor: string): Target {
  let tip: Edge | undefined;
  const children = new Map<string, Edge | null>();
  for (const row of messages) {
    if (row.messageId === anchor) tip = row;
    if (row.parentMessageId != null) {
      children.set(row.parentMessageId, children.has(row.parentMessageId) ? null : row);
    }
  }
  if (tip == null) return { status: 'missing' };
  const visited = new Set<string>();
  while (!visited.has(tip.messageId)) {
    visited.add(tip.messageId);
    const child = children.get(tip.messageId);
    if (child === null) return { status: 'unsafe' };
    if (child === undefined) {
      return tip.isCreatedByUser === false && tip === messages[messages.length - 1]
        ? { status: 'ready', id: tip.messageId }
        : { status: 'unsafe' };
    }
    tip = child;
  }
  return { status: 'unsafe' };
}

/** Whether another turn began since `seen`, the epoch read while the parent was idle. A turn saves
 * its user message before its answer, so until it ends its branch looks unsafe to extend. */
export async function turnBegan(
  deps: {
    getGenerationJob: (conversationId: string) => Promise<{ createdAt?: number } | null>;
    getGenerationEpoch?: (conversationId: string) => Promise<number>;
  },
  conversationId: string,
  seen: number | undefined,
): Promise<boolean> {
  const epoch =
    deps.getGenerationEpoch == null
      ? (await deps.getGenerationJob(conversationId))?.createdAt
      : await deps.getGenerationEpoch(conversationId);
  return epoch !== seen;
}

const DEFAULT_APPEND_MAX_TURNS = 16;

const automaticTypes = ['subagent.completion', 'background-tool.completion'];

export function isAutomaticCompletion(type?: string): boolean {
  return type != null && automaticTypes.includes(type);
}

export function isForegroundAppend(req: { body: Record<string, unknown> }): boolean {
  const body = req.body;
  return (
    !isTriggered(req) &&
    typeof body.parentMessageId === 'string' &&
    body.parentMessageId !== Constants.NO_PARENT &&
    body.parentMessageId.length > 0 &&
    !body.isEdited &&
    !body.isRegenerate &&
    !body.isContinued &&
    !body.isTemporary &&
    !body.compact &&
    body.editedContent == null &&
    body.responseMessageId == null &&
    body.overrideParentMessageId == null &&
    (body.overrideUserMessageId == null ||
      (typeof body.messageId === 'string' &&
        body.overrideUserMessageId === `${body.messageId}${Constants.COMMON_DIVIDER}0`)) &&
    body.overrideConvoId == null &&
    body.expectedPredecessorCreatedAt == null &&
    body.recoverySteerId == null
  );
}

export async function resolveForegroundAppend(input: {
  userId: string;
  conversationId: string;
  parent: string;
  getMessages: MessageMethods['getMessages'];
  getEpoch: () => Promise<number>;
  maxTurns?: number;
  getJob: () => Promise<Pick<
    SerializableJobData,
    'status' | 'userMessage' | 'terminalPersistencePending'
  > | null>;
}): Promise<{ parent: string; epoch: number } | { status: 'pending' | 'ambiguous' }> {
  const epoch = await input.getEpoch();
  const scope = { user: input.userId, conversationId: input.conversationId };
  const children = (parentMessageId: string) =>
    input.getMessages(
      { ...scope, parentMessageId },
      '-_id messageId isCreatedByUser trigger.event.type',
      { sort: false, limit: 2 },
    );
  let parent = input.parent;
  const [job, initial] = await Promise.all([input.getJob(), children(parent)]);
  let rows = initial;
  const active =
    job?.status === 'running' ||
    job?.status === 'requires_action' ||
    job?.terminalPersistencePending === true;
  const turn = job?.userMessage;
  const wakeupParent =
    active && isAutomaticCompletion(turn?.trigger?.event?.type) ? turn?.parentMessageId : undefined;
  const max = input.maxTurns ?? DEFAULT_APPEND_MAX_TURNS;
  for (let i = 0; i <= max; i++) {
    if (parent === wakeupParent) return { status: 'pending' };
    if (rows.length > 1) {
      if (rows.some((row) => isAutomaticCompletion(row.trigger?.event?.type))) {
        return { status: 'ambiguous' };
      }
      // Two ordinary branches can fill the unsorted sample before a wake-up appears.
      const automatic = await input.getMessages(
        { ...scope, parentMessageId: parent, 'trigger.event.type': { $in: automaticTypes } },
        '-_id messageId',
        { sort: false, limit: 1 },
      );
      return automatic.length ? { status: 'ambiguous' } : { parent, epoch };
    }
    const row = rows[0];
    if (
      rows.length !== 1 ||
      row.isCreatedByUser !== true ||
      !isAutomaticCompletion(row.trigger?.event?.type)
    ) {
      return { parent, epoch };
    }
    if (i === max) return { status: 'ambiguous' };
    const responses = await children(row.messageId);
    if (responses.length !== 1 || responses[0].isCreatedByUser !== false) {
      return { status: 'ambiguous' };
    }
    parent = responses[0].messageId;
    rows = await children(parent);
  }
  return { status: 'ambiguous' };
}

export function assertForegroundAppendReady(
  result: Awaited<ReturnType<typeof resolveForegroundAppend>>,
): asserts result is { parent: string; epoch: number } {
  if (!('status' in result)) return;
  if (result.status === 'pending') {
    throw Object.assign(new Error('Waiting for an automatic completion.'), {
      code: 'SERVER_NOT_READY',
    });
  }
  throw Object.assign(new Error('Refresh the conversation before sending another message.'), {
    status: 409,
    code: 'COMPLETION_BRANCH_CHANGED',
  });
}

export async function prepareForegroundAppend(input: {
  req: Parameters<typeof isForegroundAppend>[0];
  userId: string;
  conversationId: string;
  parent: string;
  isNewConvo: boolean;
  isRecoveredSteerRequest: boolean;
  getMessages: MessageMethods['getMessages'];
  getEpoch: () => Promise<number>;
  maxTurns?: number;
  getJob: () => Promise<Pick<GenerationJob, 'status' | 'metadata'> | undefined>;
}): Promise<{ parent: string; epoch?: number }> {
  if (input.isNewConvo || input.isRecoveredSteerRequest || !isForegroundAppend(input.req)) {
    return { parent: input.parent };
  }
  const result = await resolveForegroundAppend({
    ...input,
    getJob: async () => {
      const job = await input.getJob();
      return job == null
        ? null
        : {
            status: job.status,
            userMessage: job.metadata?.userMessage,
            terminalPersistencePending: job.metadata?.terminalPersistencePending,
          };
    },
  });
  assertForegroundAppendReady(result);
  input.req.body.parentMessageId = result.parent;
  return result;
}

export function foregroundAppendRetry(error: { code?: string } | null, epoch?: number) {
  if (
    error?.code !== 'SERVER_NOT_READY' &&
    (epoch == null || error?.code !== 'GENERATION_PREDECESSOR_MISMATCH')
  )
    return;
  return {
    retryAfter: '1',
    status: 503,
    body: {
      code: 'SERVER_NOT_READY',
      error: 'The conversation changed before your message could be sent. Please retry shortly.',
    },
  };
}
