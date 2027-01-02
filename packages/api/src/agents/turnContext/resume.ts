import { logger } from '@librechat/data-schemas';
import type {
  PendingContextAnchor,
  ResolveMCPConfig,
  ToolGroupReaders,
  TurnContextDb,
  TurnContextRequest,
} from './prepare';
import type { LocatorTraversalReporter } from '../../protection/diagnostics';
import type { ContextEntry, TurnContextAgent } from './registry';
import type { MCPInstructionsOptions } from '~/mcp/types';
import type { TurnContextMessage } from './anchor';
import type { TurnContextPin } from './pin';
import type { ToolPlan } from './tools';
import { applyTurnContext, readEntries, renderAnchor, readConversationAnchor } from './anchor';
import { findHiddenGroups, isServerKey, isToolGroupKey, planTools } from './tools';
import { collectLiveContext, createSendSnapshot, findGone } from './registry';
import { assertModelBoundContent } from '../../middleware/modelBoundContent';
import { hydrateMissingMCPAccess, sampleToolGroups } from './prepare';
import { AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE } from '../errors';
import { getSafeErrorMetadata } from '~/utils/errors';
import { ContextPartKeys } from '../systemParts';
import { getMessageFilterPii } from '../policy';
import { isMemory } from './memories';

type FilterConfig = Parameters<typeof assertModelBoundContent>[0];
type ResumeAgent = TurnContextAgent & Pick<MCPInstructionsOptions, 'requestScopedConnections'>;

/** The request fields a resume reads, with the filters of the content inspection. */
export interface ResumeRequest extends TurnContextRequest {
  config?: TurnContextRequest['config'] & {
    filters?: FilterConfig['filters'];
    messageFilter?: Parameters<typeof getMessageFilterPii>[0] extends
      | { messageFilter?: infer M }
      | undefined
      ? M
      : { pii?: FilterConfig['legacyPii'] };
  };
}

/** The database methods a resume uses. */
export interface ResumeDb extends Pick<TurnContextDb, 'getConvoContextAnchor' | 'getRoleByName'> {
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
  agent: ResumeAgent;
  primary?: ResumeAgent;
  block: string;
  memoryBlock: string;
  memoryTexts: string[];
  keepLiveMemory?: boolean;
  pending?: PendingContextAnchor;
  tools?: () => ToolPlan | undefined;
}

function getPinnedMemoryUpdates(pin: TurnContextPin): string[] {
  return (pin.memoryUpdates ?? []).filter(
    (entry): entry is string => typeof entry === 'string' && entry.length > 0,
  );
}

function assertPinnedMemoryUpdatesAllowed(
  req: ResumeRequest,
  memoryUpdates: string[],
  onTraversalFailure?: LocatorTraversalReporter,
): void {
  if (memoryUpdates.length === 0) {
    return;
  }
  assertModelBoundContent({
    onTraversalFailure,
    filters: req.config?.filters,
    legacyPii: getMessageFilterPii(req.config as Parameters<typeof getMessageFilterPii>[0]),
    memories: memoryUpdates,
  });
}

/**
 * Reads the anchor a paused turn rendered its system prompt from, as the pause pinned it on the
 * job: from the pin itself when the turn opened the segment, else from the conversation the
 * resume already read or the summary message (at most one read). Memory switched off at the pause
 * stays withheld. Undefined, leaving the prompt live, without a pin or when the anchor is gone.
 */
export function prepareResumedTurnContext({
  req,
  agent,
  conversationId,
  pin,
  db,
  resolveMCPConfig,
  readers = {},
  canUseMemories,
  onTraversalFailure,
}: {
  req: ResumeRequest;
  agent: ResumeAgent | null | undefined;
  conversationId?: string;
  pin?: TurnContextPin | null;
  db: ResumeDb;
  resolveMCPConfig?: ResolveMCPConfig;
  readers?: ToolGroupReaders;
  /** Rechecks current memory eligibility (config, personalization, role) before rendering pinned memory. */
  canUseMemories?: () => Promise<boolean>;
  onTraversalFailure?: LocatorTraversalReporter;
}): Promise<ResumedTurnContext | undefined> | undefined {
  const userId = req.user?.id;
  if (agent == null || pin == null || !userId) {
    return undefined;
  }
  return readPinnedContext({
    req,
    agent,
    conversationId,
    pin,
    db,
    userId,
    resolveMCPConfig,
    readers,
    canUseMemories,
    onTraversalFailure,
  });
}

async function readPinnedContext({
  req,
  agent,
  conversationId,
  pin,
  db,
  userId,
  resolveMCPConfig,
  readers,
  canUseMemories,
  onTraversalFailure,
}: {
  req: ResumeRequest;
  agent: ResumeAgent;
  conversationId?: string;
  pin: TurnContextPin;
  db: ResumeDb;
  userId: string;
  resolveMCPConfig?: ResolveMCPConfig;
  readers: ToolGroupReaders;
  canUseMemories?: () => Promise<boolean>;
  onTraversalFailure?: LocatorTraversalReporter;
}): Promise<ResumedTurnContext | undefined> {
  const memoryUpdates = getPinnedMemoryUpdates(pin);
  const hasMemoryUpdates = pin.hasMemoryUpdates === true || memoryUpdates.length > 0;
  let memoryAllowed: boolean | undefined;
  if (canUseMemories != null && hasMemoryUpdates) {
    memoryAllowed = await checkResumeMemoryAccess(canUseMemories);
    if (!memoryAllowed) {
      throw new ResumeMemoryAccessError();
    }
  }
  assertPinnedMemoryUpdatesAllowed(req, memoryUpdates, onTraversalFailure);
  const toolGroupsPromise = sampleToolGroups(
    agent,
    resolveMCPConfig,
    readers,
    req.user,
    req.config,
  );
  void toolGroupsPromise.catch(() => {});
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
  const entries = readEntries(anchor).filter(
    (entry) => pin.keepLiveMemory !== true || !isMemory(entry),
  );
  const withheld = new Set(pin.withheld);
  /** The turn read memories, but what it stored of them is gone by now. */
  const keepLiveMemory =
    pin.keepLiveMemory === true ||
    (pin.memory != null &&
      !hasMemoryUpdates &&
      !withheld.has(ContextPartKeys.memory) &&
      !entries.some(isMemory));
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
  const updates = readEntries(pin.updates);
  const groups = await hydrateMissingMCPAccess(
    [...entries, ...updates],
    await toolGroupsPromise,
    resolveMCPConfig,
    readers,
    req.user,
    db.getRoleByName,
  );
  /** The project was compared before the run was claimed, and files are looked up again later. */
  const live = collectLiveContext(createSendSnapshot({ agent, req, toolGroups: groups }));
  const isSkills = ({ key }: ContextEntry) => key === ContextPartKeys.skills;
  const isKept = (entry: ContextEntry) => isSkills(entry) || isToolGroupKey(entry.key);
  /** As with memory: the checkpointed messages cannot be changed any more. */
  if (
    findGone(updates.filter(isKept), live).size > 0 ||
    (groups && findHiddenGroups(updates, groups).length > 0)
  ) {
    throw new Error('Access to something this run was told of was revoked while it was paused');
  }
  if (findGone(entries.filter(isSkills), live).size > 0) {
    withheld.add(ContextPartKeys.skills);
  }
  const { block, memoryBlock, memoryTexts } = renderAnchor(entries, withheld, agent);
  if (!groups && updates.some(({ key, value }) => value != null && isServerKey(key))) {
    throw Object.assign(
      new Error('Access to the MCP servers of this run could not be checked. Try again.'),
      { code: AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE, status: 503 },
    );
  }
  if (anchor == null) {
    logger.warn('[turnContext] The paused turn context anchor is gone; the prompt stays live');
    return undefined;
  }
  const dispatch = pin.dispatch === true;
  const hasAnchoredGroups = entries.some(({ key }) => isToolGroupKey(key));
  const tools =
    groups != null && (dispatch || hasAnchoredGroups)
      ? planTools({ agent, anchor: entries, toolGroups: groups, dispatch })
      : undefined;
  return {
    agent,
    primary: agent,
    block,
    memoryBlock,
    memoryTexts: [...memoryTexts, ...memoryUpdates],
    ...(keepLiveMemory && { keepLiveMemory }),
    tools: () => tools,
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
  const primary = resumed.primary ?? resumed.agent;
  applyTurnContext(primary, {
    block: resumed.block,
    keepLiveMemory: resumed.keepLiveMemory,
    tools: resumed.tools?.(),
  });
  assertModelBoundContent({
    onTraversalFailure,
    filters: req.config?.filters,
    legacyPii: getMessageFilterPii(req.config as Parameters<typeof getMessageFilterPii>[0]),
    agents: [primary],
    memories: resumed.memoryTexts,
  });
  return resumed.pending;
}
