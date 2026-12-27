import { Constants } from '@librechat/agents';
import {
  actionDelimiter,
  isUserEditableSkillSource,
  isEphemeralAgentId,
  PermissionBits,
  ResourceType,
  Constants as ProviderConstants,
} from 'librechat-data-provider';
import type { SkillLearningHoldReason } from 'librechat-data-provider';
import type { AllMethods } from '@librechat/data-schemas';
import type {
  UsedSkill,
  TaintSource,
  LearningAgent,
  SkillLearningDeps,
  SkillLearningState,
  SkillLearningBranch,
  SkillLearningTarget,
} from './state';
import type { ServerRequest } from '~/types';
import { OBJECT_ID, WRITE_TOOL_SET, skillNameFromPath } from './mode';
import { matchesToolApprovalPatterns } from '~/agents/hitl/policy';
import { branches, noteSkillUsed, usedByRequest } from './state';
import { isTriggered } from '~/agents/chat/origin';

/** A skill's own sharing check includes readers. Other inputs matter when someone can edit them. */
export function createSkillLearningDeps(
  db: Pick<
    AllMethods,
    | 'listSkillLearningTargets'
    | 'getSkillLearningTargets'
    | 'findEntriesByResource'
    | 'findSharedResourceIds'
  > &
    Partial<Pick<AllMethods, 'getSkillById'>>,
  canEditSkill: SkillLearningDeps['canEditSkill'],
  options: Pick<
    SkillLearningDeps,
    | 'checkSkillUse'
    | 'canCreateSkill'
    | 'getDeploymentSkillIdByName'
    | 'historyConfigured'
    | 'suggestionsConfigured'
  > & {
    skillRevisions?: { createSkillSuggestion?: unknown } | null;
  },
): SkillLearningDeps {
  let historyConfigured = options?.historyConfigured;
  if (historyConfigured === undefined && options && 'skillRevisions' in options) {
    historyConfigured = options.skillRevisions != null;
  }
  let suggestionsConfigured = options?.suggestionsConfigured;
  if (suggestionsConfigured === undefined && options && 'skillRevisions' in options) {
    suggestionsConfigured = options.skillRevisions?.createSkillSuggestion != null;
  }
  return {
    checkSkillUse: options.checkSkillUse,
    findSkillsByName: db.listSkillLearningTargets,
    getSkillsByIds: db.getSkillLearningTargets,
    ...(db.getSkillById ? { getSkillById: (id) => db.getSkillById!(id) } : {}),
    findSkillAccess: (skillId) => db.findEntriesByResource(ResourceType.SKILL, skillId),
    findSharedSkillIds: (skillIds, ownerId) =>
      db.findSharedResourceIds(ResourceType.SKILL, skillIds, ownerId, PermissionBits.EDIT),
    findEditableSharedAgentIds: (agentIds, ownerId) =>
      db.findSharedResourceIds(ResourceType.AGENT, agentIds, ownerId, PermissionBits.EDIT),
    canEditSkill,
    ...(options?.canCreateSkill ? { canCreateSkill: options.canCreateSkill } : {}),
    ...(options?.getDeploymentSkillIdByName
      ? { getDeploymentSkillIdByName: options.getDeploymentSkillIdByName }
      : {}),
    ...(historyConfigured !== undefined ? { historyConfigured } : {}),
    ...(suggestionsConfigured !== undefined ? { suggestionsConfigured } : {}),
  };
}

/**
 * Tools whose results stay inside the conversation: the `skill` tool (a skill from someone else
 * is checked separately), skill file writes, reads of skills the conversation used, and the
 * admin's `trustedTools`.
 */
export function isTrustedTool(
  req: ServerRequest,
  state: SkillLearningState,
  toolName: string,
  toolInput?: Record<string, unknown>,
  /** Skills earlier turns of the branch loaded, checked by id once the scan ends. */
  loaded?: ReadonlySet<string>,
): boolean {
  if (toolName === Constants.SKILL_TOOL) {
    return true;
  }
  const name = skillNameFromPath(toolInput?.path);
  if (name != null && WRITE_TOOL_SET.has(toolName)) {
    return true;
  }
  if (name != null && toolName === Constants.READ_FILE) {
    if (loaded?.has(name)) {
      return true;
    }
    for (const used of usedByRequest.get(req)?.values() ?? []) {
      if (used.name === name) {
        return true;
      }
    }
  }
  return matchesToolApprovalPatterns(state.config.trustedTools, toolName);
}

/** Whether the agent has an MCP or action tool that the admin's `trustedTools` does not cover. */
function hasServerTool(state: SkillLearningState, agent: LearningAgent): boolean {
  for (const tool of [...(agent.toolDefinitions ?? []), ...(agent.toolRegistry?.values() ?? [])]) {
    const name = tool.name ?? '';
    const server =
      tool.toolType === 'mcp' ||
      tool.toolType === 'action' ||
      name.includes(ProviderConstants.mcp_delimiter) ||
      name.includes(actionDelimiter);
    if (server && !matchesToolApprovalPatterns(state.config.trustedTools, name)) {
      return true;
    }
  }
  return false;
}

/**
 * Content parts a branch may hold without having read anything from outside it. Anything else
 * (images, files, media, summaries, provider parts) taints: the scan is an allowlist.
 */
const TRUSTED_PART_TYPES = new Set([
  'text',
  'think',
  'text_delta',
  'tool_call',
  'activity_label',
  'agent_update',
  'error',
  'steer',
]);

/**
 * One pass over the branch: the first source from outside the conversation, and the ids of the
 * skills earlier turns loaded. Fails closed: no branch counts as tainted.
 */
function scanBranch(
  req: ServerRequest,
  state: SkillLearningState,
  branch?: SkillLearningBranch,
): { taint?: TaintSource; skillIds: Set<string> } {
  const skillIds = new Set<string>();
  const loaded = new Set<string>();
  /** A compacted branch keeps only a summary of its earlier turns, whose sources are unknown. */
  if (branch?.messages == null || branch.compacted === true) {
    return { taint: 'unknown', skillIds };
  }
  for (const files of Object.values(branch.files ?? {})) {
    if (files != null && files.length > 0) {
      return { taint: 'files', skillIds };
    }
  }
  for (const raw of branch.rows ?? []) {
    const row = raw as {
      trigger?: unknown;
      fileContext?: unknown;
      files?: unknown;
      attachments?: unknown;
    } | null;
    if (row == null || typeof row !== 'object') {
      continue;
    }
    if (row.trigger != null) {
      return { taint: 'trigger', skillIds };
    }
    const attachments = Array.isArray(row.attachments) ? row.attachments : [];
    if (attachments.some((item) => (item as { type?: string } | null)?.type === 'web_search')) {
      return { taint: 'web_search', skillIds };
    }
    if (
      (typeof row.fileContext === 'string' && row.fileContext.length > 0) ||
      hasItems(row.files) ||
      attachments.length > 0
    ) {
      return { taint: 'files', skillIds };
    }
  }
  const scanParts = (parts: ReadonlyArray<unknown>): TaintSource | undefined => {
    for (const raw of parts) {
      const part = raw as {
        type?: string;
        tool_call?: { name?: string; args?: unknown; skillId?: string };
        files?: unknown;
        media?: unknown;
        citations?: unknown;
        annotations?: unknown;
      } | null;
      if (part == null || typeof part !== 'object') {
        continue;
      }
      if (part.type == null || !TRUSTED_PART_TYPES.has(part.type)) {
        return part.type === 'summary' ? 'unknown' : 'files';
      }
      /** A steer can carry files, and provider-native search leaves citations on the text. */
      if (hasItems(part.files) || hasItems(part.media)) {
        return 'files';
      }
      if (hasItems(part.citations) || hasItems(part.annotations)) {
        return 'web_search';
      }
      const call = part.tool_call;
      if (call?.name == null) {
        continue;
      }
      if (call.name === Constants.SKILL_TOOL) {
        if (call.skillId == null) {
          /** A loaded skill that cannot be identified may be anyone's. */
          return 'skill';
        }
        skillIds.add(call.skillId);
        const skillName = parseArgs(call.args)?.skillName;
        if (typeof skillName === 'string') {
          loaded.add(skillName);
        }
        continue;
      }
      if (!isTrustedTool(req, state, call.name, parseArgs(call.args), loaded)) {
        return 'tool';
      }
    }
    return undefined;
  };
  for (const raw of branch.messages) {
    const message = raw as { content?: unknown; files?: unknown; attachments?: unknown } | null;
    if (message == null || typeof message !== 'object') {
      continue;
    }
    if (hasItems(message.files) || hasItems(message.attachments)) {
      return { taint: 'files', skillIds };
    }
    if (Array.isArray(message.content)) {
      const taint = scanParts(message.content);
      if (taint) {
        return { taint, skillIds };
      }
    }
  }
  return { skillIds };
}

function hasItems(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0;
}

function parseArgs(args: unknown): Record<string, unknown> | undefined {
  if (typeof args === 'string') {
    try {
      return JSON.parse(args) as Record<string, unknown>;
    } catch {
      return undefined;
    }
  }
  return args != null && typeof args === 'object' ? (args as Record<string, unknown>) : undefined;
}

/**
 * Whether anyone besides the author can reach the skill (a share or a public grant), or with
 * `edit`, change it. Fails closed: without the lookup every skill counts as shared.
 */
async function isShared(
  state: SkillLearningState,
  deps: SkillLearningDeps,
  skillId: string,
  author: string,
  edit = false,
): Promise<boolean> {
  const findSkillAccess = deps.findSkillAccess;
  if (!findSkillAccess) {
    return true;
  }
  let entries = state.shared.get(skillId);
  if (!entries) {
    entries = findSkillAccess(skillId);
    state.shared.set(skillId, entries);
  }
  return (await entries).some(
    (entry) =>
      (entry.principalType !== 'user' || entry.principalId?.toString() !== author) &&
      (!edit || ((entry.permBits ?? 0) & PermissionBits.EDIT) !== 0),
  );
}

/**
 * Whether the conversation read anything from outside it: attachments, untrusted tools, a
 * third-party agent, provider web search, or a skill that is not the caller's own unshared
 * editable skill. Computed once per run, on the first automatic candidate.
 */
function checkBranch(state: SkillLearningState): Promise<TaintSource | undefined> {
  state.branchTaint ??= (async () => {
    const inputs = branches.get(state);
    if (!inputs) {
      return 'unknown';
    }
    const { req, branch, agents, deps } = inputs;
    const userId = req.user?.id;
    /** An event, channel or schedule run starts from text the caller did not type in the chat. */
    if (isTriggered(req)) {
      return 'trigger';
    }
    const stored: string[] = [];
    for (const agent of agents) {
      if (agent.providerWebSearch === true) {
        return 'web_search';
      }
      /** Tool descriptions and server instructions of MCP servers and actions reach the prompt
       *  without any call, so an untrusted one counts as read. */
      if (hasServerTool(state, agent)) {
        return 'tool';
      }
      if (
        hasItems(agent.requestAttachments) ||
        hasItems(agent.currentRequestAttachments) ||
        hasItems(agent.agentContextAttachments)
      ) {
        return 'files';
      }
      const author = agent.author?.toString();
      if (!isEphemeralAgentId(agent.id) && (author == null || author !== userId)) {
        return 'agent';
      }
      const storedId = (agent._id ?? agent.learningAclId)?.toString();
      if (!isEphemeralAgentId(agent.id) && storedId != null) {
        stored.push(storedId);
      }
    }
    const scan = scanBranch(req, state, branch);
    if (scan.taint) {
      return scan.taint;
    }
    /** A collaborator with edit access to one of the caller's agents writes its instructions. */
    if (stored.length > 0) {
      const editable = deps.findEditableSharedAgentIds
        ? await deps.findEditableSharedAgentIds(stored, userId ?? '')
        : stored;
      if (editable.length > 0) {
        return 'agent';
      }
    }
    const used = usedByRequest.get(req) ?? new Map<string, UsedSkill>();
    const unknown = [...scan.skillIds].filter((id) => !used.has(id));
    /** The catalog puts every active skill's description in the prompt, loaded or not. Ids that
     *  are not database ids are operator deployment skills. */
    const catalog = new Set<string>();
    for (const agent of agents) {
      for (const id of agent.shownSkillIds ?? agent.accessibleSkillIds ?? []) {
        const key = id.toString();
        if (OBJECT_ID.test(key) && !used.has(key)) {
          catalog.add(key);
        }
      }
    }
    const lookup = [...new Set([...unknown, ...catalog])];
    if (lookup.length > 0) {
      const rows = (await deps.getSkillsByIds?.(lookup)) ?? [];
      const byId = new Map(rows.map((row) => [row._id.toString(), row]));
      for (const id of unknown) {
        const row = byId.get(id);
        /** A skill an earlier turn loaded that can no longer be identified may be anyone's. */
        if (!row) {
          return 'skill';
        }
        noteSkillUsed(req, row);
      }
      const own: string[] = [];
      for (const id of catalog) {
        const row = byId.get(id);
        if (!row || row.source === 'deployment') {
          continue;
        }
        const synced = !isUserEditableSkillSource(row.source);
        if (synced || row.author?.toString() !== userId) {
          return 'skill';
        }
        own.push(id);
      }
      /** A collaborator with edit access to one of the caller's own skills writes its description;
       *  a read-only share does not. */
      if (own.length > 0) {
        const shared = deps.findSharedSkillIds
          ? await deps.findSharedSkillIds(own, userId ?? '')
          : own;
        if (shared.length > 0) {
          return 'skill';
        }
      }
    }
    return foreignSkill(req) ? 'skill' : undefined;
  })().catch(() => 'unresolved' as const);
  return state.branchTaint;
}

/** Whether any skill the request used is someone else's or synced from outside (GitHub, Notion). */
export function foreignSkill(req: ServerRequest): boolean {
  const userId = req.user?.id;
  for (const skill of usedByRequest.get(req)?.values() ?? []) {
    /** Deployment skills come from the operator, like the agent's instructions. */
    if (skill.source === 'deployment') {
      continue;
    }
    if (skill.author?.toString() !== userId || !isUserEditableSkillSource(skill.source)) {
      return true;
    }
  }
  return false;
}

/** Whether a skill the request used, other than `skillId`, can be edited by someone else. */
async function otherSharedSkillUsed(
  state: SkillLearningState,
  deps: SkillLearningDeps,
  req: ServerRequest,
  skillId: string,
): Promise<boolean> {
  const userId = req.user?.id ?? '';
  const ids = [...(usedByRequest.get(req)?.keys() ?? [])].filter((id) => id !== skillId);
  /** Only someone who can edit a skill can put text in its body; a read-only share cannot. */
  const shared = await Promise.all(ids.map((id) => isShared(state, deps, id, userId, true)));
  return shared.some(Boolean);
}

/**
 * Why an automatic-mode write must be held for review, or `undefined` when it may apply.
 * Checks run cheapest first; the branch check and the sharing reads run only when every
 * synchronous rule already passed.
 */
export async function holdReason({
  req,
  state,
  deps,
  row,
  agentId,
}: {
  req: ServerRequest;
  state: SkillLearningState;
  deps: SkillLearningDeps;
  row: SkillLearningTarget;
  agentId?: string;
}): Promise<SkillLearningHoldReason | undefined> {
  const userId = req.user?.id;
  const skillId = row._id.toString();
  /** Ownership first: whoever makes the call, another user's edit stays theirs to approve. */
  if (userId == null || row.author?.toString() !== userId) {
    return 'collaborator';
  }
  /** An unattributed call cannot be shown to come from the agent the user talks to. */
  if (agentId == null || agentId !== state.primaryAgentId) {
    return 'subagent';
  }
  if (row.alwaysApply === true) {
    return 'always_apply';
  }
  if (state.taint != null) {
    return 'tainted';
  }
  const taint = await checkBranch(state);
  if (taint === 'unresolved') {
    return 'unresolved';
  }
  /** Skills can load after the cached branch check, so their owners are checked every time. */
  if (taint != null || state.taint != null || foreignSkill(req)) {
    return 'tainted';
  }
  /** The branch check above also records the skills earlier turns loaded. */
  if (!usedByRequest.get(req)?.has(skillId)) {
    return 'unused';
  }
  if (await isShared(state, deps, skillId, userId)) {
    return 'shared';
  }
  /** Another user's reach into a skill in context makes its body third-party text. */
  if (await otherSharedSkillUsed(state, deps, req, skillId)) {
    return 'tainted';
  }
  return undefined;
}
