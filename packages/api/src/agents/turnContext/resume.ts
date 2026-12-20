import { logger } from '@librechat/data-schemas';
import type { PendingContextAnchor, TurnContextDb, TurnContextRequest } from './prepare';
import type { LocatorTraversalReporter } from '../../protection/diagnostics';
import type { ContextEntry, TurnContextAgent } from './registry';
import type { TurnContextMessage } from './anchor';
import type { TurnContextPin } from './pin';
import { applyTurnContext, readEntries, renderAnchor, readConversationAnchor } from './anchor';
import { assertModelBoundContent } from '../../middleware/modelBoundContent';
import { isStableContextEnabled } from '../promptCache';
import { getSafeErrorMetadata } from '~/utils/errors';
import { ContextPartKeys } from '../systemParts';

type FilterConfig = Parameters<typeof assertModelBoundContent>[0];

/** The request fields a resume reads, with the filters of the content inspection. */
export interface ResumeRequest extends TurnContextRequest {
  config?: TurnContextRequest['config'] & {
    filters?: FilterConfig['filters'];
    messageFilter?: { pii?: FilterConfig['legacyPii'] };
  };
}

/** The database methods a resume uses. */
export interface ResumeDb extends Pick<TurnContextDb, 'getConvoContextAnchor'> {
  getMessages?: (
    filter: { conversationId: string; user: string; messageId: string },
    select: string,
  ) => Promise<Pick<TurnContextMessage, 'contextAnchor'>[] | null | undefined>;
}

/** Thrown when resuming a paused turn whose checkpointed history contains memory updates after memory access was revoked. */
export class ResumeMemoryAccessError extends Error {
  readonly code = 'RESUME_MEMORY_ACCESS_REVOKED';

  constructor() {
    super('Memory access was revoked while this run was paused and cannot be resumed safely.');
    this.name = 'ResumeMemoryAccessError';
  }
}

async function checkResumeMemoryAccess(canUseMemories: () => Promise<boolean>): Promise<boolean> {
  try {
    return await canUseMemories();
  } catch (error) {
    logger.warn(
      '[turnContext] Failed to verify memory authorization on resume; withholding memory',
      getSafeErrorMetadata(error),
    );
    return false;
  }
}

/** The pinned context of a paused turn, read back for its resumed run. */
export interface ResumedTurnContext {
  agent: TurnContextAgent;
  block: string;
  memoryBlock: string;
  memoryTexts: string[];
  pending?: PendingContextAnchor;
}

/**
 * Reads the anchor a paused turn rendered its system prompt from, as the pause pinned it on the
 * job: from the pin itself when the turn opened the segment, else from the conversation the
 * resume already read or the summary message (at most one read). Memory switched off at the pause
 * stays withheld. Undefined, leaving the prompt live, without a pin or when the anchor is gone;
 * synchronously without the setting.
 */
export function prepareResumedTurnContext({
  req,
  agent,
  conversationId,
  pin,
  db,
  canUseMemories,
}: {
  req: TurnContextRequest;
  agent: TurnContextAgent | null | undefined;
  conversationId?: string;
  pin?: TurnContextPin | null;
  db: ResumeDb;
  /** Rechecks current memory eligibility (config, personalization, role) before rendering pinned memory. */
  canUseMemories?: () => Promise<boolean>;
}): Promise<ResumedTurnContext | undefined> | undefined {
  const userId = req.user?.id;
  if (agent == null || pin == null || !userId) {
    return undefined;
  }
  if (!isStableContextEnabled(req.config)) {
    if (canUseMemories == null || pin.hasMemoryUpdates !== true) {
      return undefined;
    }
    return checkResumeMemoryAccess(canUseMemories).then((allowed) => {
      if (!allowed) {
        throw new ResumeMemoryAccessError();
      }
      return undefined;
    });
  }
  return readPinnedContext({ req, agent, conversationId, pin, db, userId, canUseMemories });
}

async function readPinnedContext({
  req,
  agent,
  conversationId,
  pin,
  db,
  userId,
  canUseMemories,
}: {
  req: TurnContextRequest;
  agent: TurnContextAgent;
  conversationId?: string;
  pin: TurnContextPin;
  db: ResumeDb;
  userId: string;
  canUseMemories?: () => Promise<boolean>;
}): Promise<ResumedTurnContext | undefined> {
  let memoryAllowed: boolean | undefined;
  if (canUseMemories != null && pin.hasMemoryUpdates === true) {
    memoryAllowed = await checkResumeMemoryAccess(canUseMemories);
    if (!memoryAllowed) {
      throw new ResumeMemoryAccessError();
    }
  }
  let anchor: readonly ContextEntry[] | null | undefined = pin.anchor;
  try {
    if (anchor == null && pin.messageId == null) {
      anchor = await readConversationAnchor({ req, conversationId, db });
    } else if (anchor == null && conversationId && typeof db.getMessages === 'function') {
      const rows = await db.getMessages(
        { conversationId, user: userId, messageId: pin.messageId as string },
        'messageId contextAnchor',
      );
      anchor = rows?.[0]?.contextAnchor;
    }
  } catch (error) {
    logger.error(
      '[turnContext] Failed to read the paused turn context anchor',
      getSafeErrorMetadata(error),
    );
    throw error;
  }
  if (anchor == null) {
    logger.warn('[turnContext] The paused turn context anchor is gone; the prompt stays live');
    return undefined;
  }
  const entries = readEntries(anchor);
  const withheld = new Set(pin.withheld);
  if (
    canUseMemories != null &&
    !withheld.has(ContextPartKeys.memory) &&
    entries.some(({ key, value }) => key === ContextPartKeys.memory && value != null)
  ) {
    memoryAllowed ??= await checkResumeMemoryAccess(canUseMemories);
    if (!memoryAllowed) {
      withheld.add(ContextPartKeys.memory);
    }
  }
  const { block, memoryBlock, memoryTexts } = renderAnchor(entries, withheld, agent);
  return {
    agent,
    block,
    memoryBlock,
    memoryTexts,
    pending:
      pin.anchor != null && conversationId
        ? { messageId: pin.messageId, conversationId, anchor: entries }
        : undefined,
  };
}

/**
 * Renders the resumed run's primary agent from the paused turn's anchor and inspects the memory
 * it carries.
 * @returns the anchor still to store, if the paused turn opened its segment
 */
export function applyResumedTurnContext(
  resumed: ResumedTurnContext | undefined,
  req: ResumeRequest,
  onTraversalFailure?: LocatorTraversalReporter,
): PendingContextAnchor | undefined {
  if (resumed == null) {
    return undefined;
  }
  applyTurnContext(resumed.agent, resumed);
  assertModelBoundContent({
    onTraversalFailure,
    filters: req.config?.filters,
    legacyPii: req.config?.messageFilter?.pii,
    agents: [resumed.agent],
    memories: resumed.memoryTexts,
  });
  return resumed.pending;
}
