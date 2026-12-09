import { logger } from '@librechat/data-schemas';
import type { LocatorTraversalReporter } from '../../protection/diagnostics';
import type { ContextEntry, TurnContextAgent } from './registry';
import type {
  ResolveMCPConfig,
  ToolGroupReaders,
  PendingContextAnchor,
  TurnContextDb,
  TurnContextRequest,
} from './prepare';
import type { TurnContextMessage } from './anchor';
import type { ToolPlan } from './tools';
import { assertModelBoundContent } from '../../middleware/modelBoundContent';
import { applyTurnContext, readEntries, renderAnchor } from './anchor';
import { readConversationAnchor, sampleToolGroups } from './prepare';
import { isStableContextEnabled } from '../promptCache';
import { planTools } from './tools';

type FilterConfig = Parameters<typeof assertModelBoundContent>[0];
type RunAgent = TurnContextAgent;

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

/** What a HITL pause keeps of the turn context, so the resumed run renders the same system prompt. */
export interface TurnContextPin {
  /** The message whose summary the segment starts after; null for the conversation. */
  messageId: string | null;
  /** The anchor itself while this turn's segment may not be stored yet. */
  anchor?: ContextEntry[];
  withheld: string[];
  /** The branch reaches deferred tools through the dispatcher. */
  dispatch?: boolean;
}

/** The pinned context of a paused turn, read back for its resumed run. */
export interface ResumedTurnContext {
  primary: RunAgent;
  block: string;
  memoryTexts: string[];
  pending?: PendingContextAnchor;
  tools: () => ToolPlan | undefined;
}

/**
 * Reads the anchor a paused turn rendered its system prompt from, as the pause pinned it on the
 * job: from the pin itself when the turn opened the segment, else from the conversation the
 * resume already read or the summary message (at most one read). Memory switched off at the pause
 * stays withheld. Undefined, leaving the prompt live, without a pin or when the anchor is gone.
 */
export async function prepareResumedTurnContext({
  req,
  agent,
  conversationId,
  pin,
  db,
  resolveMCPConfig,
  readers = {},
}: {
  req: ResumeRequest;
  agent: RunAgent | null | undefined;
  conversationId?: string;
  pin?: TurnContextPin | null;
  db: ResumeDb;
  resolveMCPConfig?: ResolveMCPConfig;
  readers?: ToolGroupReaders;
}): Promise<ResumedTurnContext | undefined> {
  const userId = req.user?.id;
  if (agent == null || pin == null || !userId || !isStableContextEnabled(req.config)) {
    return undefined;
  }
  try {
    const toolGroups = sampleToolGroups(agent, resolveMCPConfig, readers, req.user);
    let anchor: readonly ContextEntry[] | null | undefined = pin.anchor;
    if (anchor == null && pin.messageId == null) {
      anchor = await readConversationAnchor({ req, conversationId, db });
    } else if (anchor == null && conversationId && typeof db.getMessages === 'function') {
      const rows = await db.getMessages(
        { conversationId, user: userId, messageId: pin.messageId as string },
        'messageId contextAnchor',
      );
      anchor = rows?.[0]?.contextAnchor;
    }
    if (anchor == null) {
      logger.warn('[turnContext] The paused turn context anchor is gone; the prompt stays live');
      return undefined;
    }
    const entries = readEntries(anchor);
    const { block, memoryTexts } = renderAnchor(entries, new Set(pin.withheld), agent);
    const groups = await toolGroups;
    const dispatch = pin.dispatch === true;
    const tools =
      groups != null && (dispatch || groups.groups.size > 0)
        ? planTools({ agent, anchor: entries, toolGroups: groups, dispatch })
        : undefined;
    return {
      primary: agent,
      block,
      memoryTexts,
      tools: () => tools,
      pending:
        pin.anchor != null && conversationId
          ? { messageId: pin.messageId, conversationId, anchor: entries }
          : undefined,
    };
  } catch (error) {
    logger.warn(
      '[turnContext] Failed to read the paused turn context; the prompt stays live',
      error,
    );
    return undefined;
  }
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
  applyTurnContext(resumed.primary, { block: resumed.block, tools: resumed.tools() });
  assertModelBoundContent({
    onTraversalFailure,
    filters: req.config?.filters,
    legacyPii: req.config?.messageFilter?.pii,
    agents: [resumed.primary],
    memories: resumed.memoryTexts,
  });
  return resumed.pending;
}
