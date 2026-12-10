import yaml from 'js-yaml';
import { isDeepStrictEqual } from 'node:util';
import { Constants } from '@librechat/agents';
import { logger } from '@librechat/data-schemas';
import {
  actionDelimiter,
  isEphemeralAgentId,
  resolveSkillLearningConfig,
  PermissionBits,
  Constants as ProviderConstants,
} from 'librechat-data-provider';
import type {
  SkillLearningMode,
  TSkillLearningStamp,
  TSkillLearningConfig,
  SkillLearningHoldReason,
  ResolvedSkillLearningConfig,
} from 'librechat-data-provider';
import type { HookCallback } from '@librechat/agents';
import type { ResolvedToolApprovalHook } from '~/agents/hitl/hooks';
import type { PolicyAgentTree } from '~/agents/hitl/byom';
import type { ServerRequest } from '~/types';
import { CREATE_FILE_TOOL_NAME, EDIT_FILE_TOOL_NAME } from '~/agents/tools';
import { matchesToolApprovalPatterns } from '~/agents/hitl/policy';
import { isTemporaryTurn } from '~/conversations/retention';
import { collectPolicyAgents } from '~/agents/hitl/byom';
import { SKILL_FILE_PREFIX } from '~/agents/skills';

/** Tools that can write a skill when their path is under `skills/`. */
const WRITE_TOOLS: readonly string[] = [CREATE_FILE_TOOL_NAME, EDIT_FILE_TOOL_NAME];
const WRITE_TOOL_SET = new Set(WRITE_TOOLS);
const SKILL_MD = 'SKILL.md';
const DAY_MS = 24 * 60 * 60 * 1000;
const OBJECT_ID = /^[0-9a-f]{24}$/i;

/**
 * Hold reasons an automatic-mode `SKILL.md` edit is queued for the author for, so the turn goes
 * on. The others (`collaborator`, `unresolved`, `file`) still stop for a person: the editor is
 * not the author, the target could not be checked, or the write is not a targeted edit.
 */
const SUGGESTED_REASONS: ReadonlySet<SkillLearningHoldReason> = new Set([
  'unused',
  'always_apply',
  'shared',
  'tainted',
  'subagent',
  'turn_cap',
  'daily_cap',
  'frontmatter',
  'growth',
]);

/** Whether an edit held for `reason` is stored as a suggestion instead of paused or refused. */
export function isSuggestedReason(reason: SkillLearningHoldReason): boolean {
  return SUGGESTED_REASONS.has(reason);
}

/** Why a skill write was held for review; stable codes the card and Settings can show. */
export type SkillLearningReason = 'review' | 'required' | SkillLearningHoldReason;

/** What the hook decided for one tool call. */
export interface SkillLearningEntry {
  /** Skill name from the reviewed path. */
  name: string;
  /** Ids the reviewed path could resolve to; `undefined` when the hook could not resolve it. */
  ids?: ReadonlySet<string>;
  /**
   * `automatic`: the hook let the write through unreviewed; `ask`: a person reviewed it;
   * `suggest`: the hook queued the edit for the author, and the handler stores it unapplied.
   */
  verdict: 'ask' | 'automatic' | 'suggest';
  reason: SkillLearningReason;
  /** The agent that made the call, recorded on the revision. */
  agentId?: string;
}

/** A skill the conversation used, as far as the taint check needs it. */
export interface UsedSkill {
  name?: string;
  author?: { toString(): string } | null;
  source?: string | null;
}

/**
 * Where a run's conversation came from, so the gate can tell whether it read content from
 * outside it. A run without one counts as having read some: an API or trigger route, and a
 * resumed turn, whose earlier tool results are in the checkpoint rather than in hand.
 */
export interface SkillLearningBranch {
  /** The branch's messages: the formatted payload, or the stored messages on a resume. */
  messages?: ReadonlyArray<unknown> | null;
  /** Files by message id, as the client attached them to the branch. */
  files?: Readonly<Record<string, ReadonlyArray<unknown> | null | undefined>> | null;
  /** The branch starts at a compaction checkpoint, so its earlier turns are only a summary. */
  compacted?: boolean;
  /**
   * The stored rows `messages` was formatted from. Formatting folds a row's extracted file text
   * (`fileContext`) and event payload (`trigger`) into plain text and drops its files and
   * attachments, so those are read here.
   */
  rows?: ReadonlyArray<unknown> | null;
}

/** Why a conversation counts as having read content from outside it. */
export type TaintSource =
  | 'unknown'
  | 'trigger'
  | 'files'
  | 'tool'
  | 'skill'
  | 'agent'
  | 'web_search'
  | 'unresolved';

/** Per-request learning state shared by the approval hook and the write handler. */
export interface SkillLearningState {
  config: ResolvedSkillLearningConfig;
  temporary: boolean;
  /** Where reviewed writes come from, recorded on their revisions. */
  origin: SkillWriteOrigin;
  /** Verdicts by tool call id, written by the hook before it returns. */
  ledger: Map<string, SkillLearningEntry>;
  /** The agent the user talks to; only its writes can apply unreviewed. */
  primaryAgentId?: string;
  /** Tool calls holding one of the turn's automatic slots. */
  slots: Set<string>;
  /** Tool calls whose automatic write landed; their slots stay taken. */
  applied: Set<string>;
  /** First untrusted source seen during the turn; sticky. */
  taint?: TaintSource;
  /** Memoized branch check, run on the first automatic candidate only. */
  branchTaint?: Promise<TaintSource | undefined>;
  /** Access entries of each skill the gate looked up, per run. */
  shared: Map<string, Promise<ReadonlyArray<SkillAccessEntry>>>;
}

export interface SkillWriteOrigin {
  conversationId?: string;
  messageId?: string;
  agentId?: string;
}

type SkillId = { toString(): string };

/** A skill row as far as learning needs it. */
export interface SkillLearningTarget {
  _id: SkillId;
  author?: SkillId | null;
  learning?: SkillLearningMode | null;
  source?: string | null;
  alwaysApply?: boolean | null;
}

export interface SkillLearningDeps {
  /** Every skill with this name in the caller's tenant (names are unique per author only). */
  findSkillsByName: (name: string) => Promise<SkillLearningTarget[]>;
  /** The handler's own EDIT check. */
  canEditSkill: (params: { req: ServerRequest; skillId: string }) => Promise<boolean>;
  /** The same rows by id, for skills earlier turns of the branch loaded. */
  getSkillsByIds?: (ids: string[]) => Promise<SkillLearningTarget[]>;
  /** Which of the caller's skills anyone else can edit, in one read (the catalog check). */
  findSharedSkillIds?: (skillIds: string[], ownerId: string) => Promise<string[]>;
  /** Of the caller's own agents, those anyone else can edit (whose instructions they can set). */
  findEditableSharedAgentIds?: (agentIds: string[], ownerId: string) => Promise<string[]>;
  /** Access entries of a skill, to tell whether anyone besides its author can reach it. */
  findSkillAccess?: (skillId: string) => Promise<SkillAccessEntry[]>;
}

/** An access entry of a skill, as far as the sharing checks need it. */
export interface SkillAccessEntry {
  principalType?: string;
  principalId?: SkillId | null;
  permBits?: number;
}

/** A skill a prime put in the agent's context. */
interface PrimedSkill {
  _id?: SkillId;
  name?: string;
  author?: SkillId | null;
  source?: string | null;
}

/** A tool definition as far as learning needs it. */
interface LearningTool {
  name?: string;
  toolType?: string;
}

/** An initialized agent as far as learning needs it, with its subagents. */
export interface LearningAgent extends PolicyAgentTree<LearningAgent> {
  id?: string;
  /** Database id of a stored agent, which its access entries name. */
  _id?: SkillId;
  /** The agent's tools; an MCP or action tool puts its server's text in the prompt. */
  toolDefinitions?: readonly LearningTool[];
  toolRegistry?: ReadonlyMap<string, LearningTool>;
  /** The agent's author; another user's agent brings instructions the caller did not write. */
  author?: SkillId | null;
  skillAuthoringAvailable?: boolean;
  /** The provider's own web search or URL retrieval is on for this agent. */
  providerWebSearch?: boolean;
  /** Files the agent reads this turn: the request's, and its own context files. */
  requestAttachments?: readonly unknown[];
  currentRequestAttachments?: readonly unknown[];
  agentContextAttachments?: readonly unknown[];
  /** Skills the agent's write handler can resolve by name (its catalog scope). */
  accessibleSkillIds?: readonly SkillId[];
  manualSkillPrimes?: readonly PrimedSkill[];
  alwaysApplySkillPrimes?: readonly PrimedSkill[];
}

export interface SkillLearningRun {
  state: SkillLearningState;
  /** Policy layer: turns tool approval on in `bypass` mode when the endpoint did not. */
  layer: true;
  /** Runtime `PreToolUse` hook; `canAsk: false` turns its asks into denies. */
  hook: (canAsk: boolean) => HookCallback<'PreToolUse'>;
  /** `PostToolUse`/`PostToolUseFailure` hook that marks the turn on any untrusted tool. */
  track: HookCallback<'PostToolUse'> & HookCallback<'PostToolUseFailure'>;
  /**
   * `PostToolBatch` hook that gives back the slots of the batch's calls that did not write: one
   * another hook denied or the user rejected never reaches `track`.
   */
  batch: HookCallback<'PostToolBatch'>;
  /** Admission-only description of the hook, so pause admission knows these tools can ask. */
  admission: ResolvedToolApprovalHook[];
}

const states = new WeakMap<object, SkillLearningState>();
/** Skills used by a request, recorded before the gate exists (primes run at initialization). */
const usedByRequest = new WeakMap<object, Map<string, UsedSkill>>();
/** Inputs of the branch check, kept until the first automatic candidate needs them. */
const branches = new WeakMap<SkillLearningState, BranchInputs>();

interface BranchInputs {
  req: ServerRequest;
  branch?: SkillLearningBranch;
  agents: LearningAgent[];
  deps: SkillLearningDeps;
}

/** Effective mode of a stored setting under the admin config. `off` keeps today's behavior. */
export function effectiveLearningMode(
  stored: SkillLearningMode | null | undefined,
  config: ResolvedSkillLearningConfig,
): SkillLearningMode {
  if (!config.enabled) {
    return 'off';
  }
  const mode: SkillLearningMode = stored ?? 'off';
  /** The admin's review requirement reviews every model edit, whatever the author chose. */
  if (config.requireReviewForModelEdits) {
    return 'review';
  }
  if (mode === 'automatic' && config.maxMode === 'review') {
    return 'review';
  }
  return mode;
}

/** Name of the skill a `skills/{name}/...` path writes, or `undefined` for any other path. */
export function skillNameFromPath(path: unknown): string | undefined {
  if (typeof path !== 'string' || !path.startsWith(SKILL_FILE_PREFIX)) {
    return undefined;
  }
  const name = path.slice(SKILL_FILE_PREFIX.length).split('/')[0];
  return name || undefined;
}

function isSkillMdPath(path: unknown, name: string): boolean {
  return path === `${SKILL_FILE_PREFIX}${name}/${SKILL_MD}`;
}

function readConfig(req?: ServerRequest): ResolvedSkillLearningConfig {
  const skills = req?.config?.endpoints?.agents?.skills as
    | { learning?: TSkillLearningConfig }
    | undefined;
  return resolveSkillLearningConfig(skills?.learning);
}

/** The learning state of a request, when its run gate was built. */
export function getSkillLearningState(req?: ServerRequest): SkillLearningState | undefined {
  return req ? states.get(req) : undefined;
}

/**
 * Records that the request put a skill in the model's context (the `skill` tool loaded it), so
 * an automatic edit can tell a skill in use from one the model only names. No work while
 * learning is off.
 */
export function noteSkillUsed(
  req: ServerRequest | undefined,
  skill: { _id?: SkillId; id?: string } & UsedSkill,
): void {
  const id = skill._id?.toString() ?? skill.id;
  if (!req || !id || !readConfig(req).enabled) {
    return;
  }
  let used = usedByRequest.get(req);
  if (!used) {
    used = new Map();
    usedByRequest.set(req, used);
  }
  used.set(id, { name: skill.name, author: skill.author, source: skill.source });
}

/** A skill as far as the learning footer needs it. */
export interface GuidedSkill {
  learning?: SkillLearningMode | null;
  source?: string | null;
  author?: { toString(): string } | null;
}

/**
 * Whether a skill's prime ends with the learning footer. Every prime site asks this one question:
 * the model-invoked `skill` call, a `$` or always-apply prime, and history re-priming. It is true
 * when a model write to the skill could be reviewed: learning is on, the skill's effective mode is
 * not `off`, the agent can author skill files, and a person is there to answer it. That excludes a
 * temporary turn, a run a trigger started (an event actor or a schedule) and a subagent.
 *
 * The skill must be the caller's own inline skill. Its author stands in for the EDIT check, which
 * would cost a permission read at a site that makes none today; the write gate still decides the
 * write, so a collaborator with EDIT is reviewed as before and only goes without the footer.
 */
export function shouldGuideSkill({
  req,
  skill,
  authoring,
  subagent = false,
}: {
  req?: ServerRequest & { _isAgentTrigger?: boolean };
  skill: GuidedSkill;
  /** Skill file authoring is registered for the agent the prime is for. */
  authoring: boolean;
  /** The prime is for a subagent. */
  subagent?: boolean;
}): boolean {
  const userId = req?.user?.id;
  if (!authoring || subagent || userId == null || req?._isAgentTrigger === true) {
    return false;
  }
  if (skill.author?.toString() !== userId || (skill.source != null && skill.source !== 'inline')) {
    return false;
  }
  const state = getSkillLearningState(req);
  if (state?.temporary ?? isTemporaryTurn(req)) {
    return false;
  }
  return effectiveLearningMode(skill.learning, state?.config ?? readConfig(req)) !== 'off';
}

/**
 * Builds the learning gate for one request, or `undefined` when learning is disabled or no
 * agent in the run can author skills (zero work). Every admission site (chat, resume, event
 * actor) and `createRun` share the result through the request, so the hook and the handler see
 * one ledger.
 */
export function resolveSkillLearningRun({
  req,
  agents,
  deps,
  conversationId,
  messageId,
  branch,
  reviewed,
}: {
  req: ServerRequest;
  /** The run's agents, primary first. */
  agents: ReadonlyArray<LearningAgent | null | undefined>;
  /** Called only when the gate is built, so a disabled feature loads nothing. */
  deps: SkillLearningDeps | (() => SkillLearningDeps);
  /** Recorded on revisions of reviewed writes. */
  conversationId?: string;
  messageId?: string;
  /** The conversation the run continues; without one no edit applies unreviewed. */
  branch?: SkillLearningBranch;
  /** On a resume, the decisions the user just made on the paused calls. */
  reviewed?: { decisions: ReadonlyArray<{ tool_call_id: string; decision: string }> } | null;
}): SkillLearningRun | undefined {
  const config = readConfig(req);
  if (!config.enabled) {
    return undefined;
  }
  const authors = new Set<string>();
  const scopes = new Map<string, Set<string>>();
  const policyAgents = collectPolicyAgents(agents);
  for (const agent of policyAgents) {
    if (agent.skillAuthoringAvailable === true && agent.id) {
      authors.add(agent.id);
      /** A lazy subagent's ids arrive only when it loads, so it has no scope here. */
      if (agent.accessibleSkillIds != null) {
        const scope = scopes.get(agent.id) ?? new Set<string>();
        for (const skillId of agent.accessibleSkillIds) {
          scope.add(skillId.toString());
        }
        scopes.set(agent.id, scope);
      }
    }
  }
  if (authors.size === 0) {
    return undefined;
  }
  const resolvedDeps = typeof deps === 'function' ? deps() : deps;
  let state = states.get(req);
  if (!state) {
    const primary = agents[0];
    const origin: SkillWriteOrigin = { conversationId, messageId, agentId: primary?.id };
    state = {
      config,
      origin,
      primaryAgentId: primary?.id,
      temporary: isTemporaryTurn(req),
      ledger: new Map(),
      slots: new Set(),
      applied: new Set(),
      shared: new Map(),
    };
    states.set(req, state);
    for (const prime of [
      ...(primary?.manualSkillPrimes ?? []),
      ...(primary?.alwaysApplySkillPrimes ?? []),
    ]) {
      noteSkillUsed(req, prime);
    }
  }
  if (!branches.has(state) || branch != null) {
    branches.set(state, { req, branch, agents: policyAgents, deps: resolvedDeps });
  }
  /** Calls a person approved on the card: written as reviewed, whatever the replay decides. */
  const approved = new Set(
    (reviewed?.decisions ?? [])
      .filter((item) => item.decision === 'approve')
      .map((item) => item.tool_call_id),
  );
  const decide = createDecision({ req, state, scopes, deps: resolvedDeps, approved });
  const admissionHook: HookCallback<'PreToolUse'> = async () => ({ decision: 'ask' });
  const current = state;
  const track = (async (input: {
    toolName: string;
    toolInput?: Record<string, unknown>;
    toolUseId?: string;
  }) => {
    if (current.taint == null && !isTrustedTool(req, current, input.toolName, input.toolInput)) {
      current.taint = 'tool';
    }
    /** A cleared call that ended without writing (no match, conflict, error) frees its slot. */
    if (input.toolUseId != null && !current.applied.has(input.toolUseId)) {
      release(current, input.toolUseId);
    }
    return {};
  }) as SkillLearningRun['track'];
  const batch: SkillLearningRun['batch'] = async (input) => {
    for (const entry of input.entries) {
      if (!current.applied.has(entry.toolUseId)) {
        release(current, entry.toolUseId);
      }
    }
    return {};
  };
  return {
    state,
    layer: true,
    hook: (canAsk) => wrapHook(decide, canAsk),
    track,
    batch,
    admission: [
      {
        hook: admissionHook,
        matcher: `^(${WRITE_TOOLS.join('|')})$`,
        agentIds: authors,
        toolNames: WRITE_TOOLS,
      },
    ],
  };
}

/**
 * Tools whose results stay inside the conversation: the `skill` tool (a skill from someone else
 * is checked separately), skill file writes, reads of skills the conversation used, and the
 * admin's `trustedTools`.
 */
function isTrustedTool(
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
 * inline skill. Computed once per run, on the first automatic candidate.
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
    if ((req as { _isAgentTrigger?: boolean })._isAgentTrigger === true) {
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
      if (!isEphemeralAgentId(agent.id) && agent._id != null) {
        stored.push(agent._id.toString());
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
      for (const id of agent.accessibleSkillIds ?? []) {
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
        const synced = row.source != null && row.source !== 'inline';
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
function foreignSkill(req: ServerRequest): boolean {
  const userId = req.user?.id;
  for (const skill of usedByRequest.get(req)?.values() ?? []) {
    /** Deployment skills come from the operator, like the agent's instructions. */
    if (skill.source === 'deployment') {
      continue;
    }
    if (
      skill.author?.toString() !== userId ||
      (skill.source != null && skill.source !== 'inline')
    ) {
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

type Decision = Awaited<ReturnType<HookCallback<'PreToolUse'>>>;

function ask(state: SkillLearningState, id: string, entry: SkillLearningEntry): Decision {
  state.ledger.set(id, entry);
  return {
    decision: 'ask',
    reason: `The assistant wants to change the skill "${entry.name}"`,
    allowedDecisions: ['approve', 'reject'],
  };
}

/** Gives back an automatic slot the hook granted but the write did not use. */
function release(state: SkillLearningState, toolCallId: string): void {
  state.slots.delete(toolCallId);
}

/**
 * Records that files reached the model mid-turn (a steer with attachments), which no tool hook
 * sees, so no later edit in the turn applies unreviewed.
 */
export function noteSkillLearningFiles(
  req: ServerRequest | undefined,
  files: readonly unknown[],
): void {
  const state = getSkillLearningState(req);
  if (state && files.length > 0) {
    state.taint ??= 'files';
  }
}

/** Records that a cleared automatic write landed, so its slot stays taken for the turn. */
export function markAutomaticWriteApplied(
  req: ServerRequest | undefined,
  toolCallId: string,
): void {
  getSkillLearningState(req)?.applied.add(toolCallId);
}

/**
 * Why an automatic-mode write must be held for review, or `undefined` when it may apply.
 * Checks run cheapest first; the branch check and the sharing reads run only when every
 * synchronous rule already passed.
 */
async function holdReason({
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

function createDecision({
  req,
  state,
  deps,
  scopes,
  approved,
}: {
  req: ServerRequest;
  state: SkillLearningState;
  deps: SkillLearningDeps;
  /** Each authoring agent's resolvable skill ids. */
  scopes: ReadonlyMap<string, ReadonlySet<string>>;
  /** Tool call ids a person approved before this resume. */
  approved: ReadonlySet<string>;
}): HookCallback<'PreToolUse'> {
  /**
   * Whether the handler could write this row for the agent: the handler resolves a name inside
   * the agent's scope, or falls back to the caller's own skill of that name. An agent whose scope
   * is not known here (unattributed, or a lazy subagent) matches every row, so the hook can
   * over-ask but never miss a target.
   */
  const reachable = (row: SkillLearningTarget, agentId?: string): boolean => {
    if (row.author != null && row.author.toString() === req.user?.id) {
      return true;
    }
    const scope = agentId != null ? scopes.get(agentId) : undefined;
    return scope == null || scope.has(row._id.toString());
  };
  return async (input) => {
    if (!WRITE_TOOL_SET.has(input.toolName)) {
      return {};
    }
    const path = input.toolInput?.path;
    const name = skillNameFromPath(path);
    if (!name) {
      return {};
    }
    const id = input.toolUseId;
    const agentId = input.executingAgentId;
    if (state.temporary) {
      state.ledger.delete(id);
      return { decision: 'deny', reason: 'Skills cannot be changed in a temporary chat' };
    }
    /** Only a targeted `SKILL.md` edit can apply unreviewed. */
    const candidate = input.toolName === EDIT_FILE_TOOL_NAME && isSkillMdPath(path, name);
    try {
      const rows = await deps.findSkillsByName(name);
      const ids = new Set<string>();
      const targets = new Map<string, SkillLearningTarget>();
      await Promise.all(
        rows.map(async (row) => {
          if (row.source != null && row.source !== 'inline') {
            return;
          }
          if (effectiveLearningMode(row.learning, state.config) === 'off') {
            return;
          }
          if (!reachable(row, agentId)) {
            return;
          }
          const skillId = row._id.toString();
          if (await deps.canEditSkill({ req, skillId })) {
            ids.add(skillId);
            targets.set(skillId, row);
          }
        }),
      );
      if (ids.size === 0) {
        if (state.config.requireReviewForModelEdits) {
          return ask(state, id, { name, ids, agentId, verdict: 'ask', reason: 'required' });
        }
        state.ledger.delete(id);
        return {};
      }
      /** The replay of a call the user approved: their approval is the review, so it is not
       *  re-decided (a resumed run has no branch and would queue it as a suggestion). */
      if (approved.has(id)) {
        return ask(state, id, { name, ids, agentId, verdict: 'ask', reason: 'review' });
      }
      const [target] = targets.values();
      const automatic =
        targets.size === 1 && effectiveLearningMode(target.learning, state.config) === 'automatic';
      if (!automatic) {
        return ask(state, id, { name, ids, agentId, verdict: 'ask', reason: 'review' });
      }
      let held = candidate ? await holdReason({ req, state, deps, row: target, agentId }) : 'file';
      /**
       * Hooks of one batch run concurrently, so the per-turn cap is taken with a check and an add
       * that no await separates, once every other rule has passed.
       */
      if (!held && state.slots.size >= state.config.maxAutomaticEditsPerTurn) {
        held = 'turn_cap';
      }
      if (held) {
        logger.info('[skillLearning] skill_learning_held', {
          skillId: target._id.toString(),
          reason: held,
          conversationId: state.origin.conversationId,
          agentId,
        });
        if (isSuggestedReason(held)) {
          state.ledger.set(id, { name, ids, agentId, verdict: 'suggest', reason: held });
          return {};
        }
        return ask(state, id, { name, ids, agentId, verdict: 'ask', reason: held });
      }
      state.slots.add(id);
      state.ledger.set(id, { name, ids, agentId, verdict: 'automatic', reason: 'review' });
      return {};
    } catch (error) {
      logger.warn('[skillLearning] Could not resolve the skill target; asking instead', {
        tool: input.toolName,
        message: error instanceof Error ? error.name : 'unknown',
      });
      return ask(state, id, { name, agentId, verdict: 'ask', reason: 'unresolved' });
    }
  };
}

/** The hook never throws (the SDK treats a throw as no decision), and turns ask into deny when
 * the run cannot pause. */
function wrapHook(decide: HookCallback<'PreToolUse'>, canAsk: boolean): HookCallback<'PreToolUse'> {
  return async (input, signal) => {
    let output: Decision;
    try {
      output = await decide(input, signal);
    } catch {
      output = { decision: 'deny', reason: 'Skill review could not be prepared' };
    }
    if (canAsk || output.decision !== 'ask') {
      return output;
    }
    return {
      decision: 'deny',
      reason: `${output.reason ?? 'This skill change needs review'}, and this run cannot wait for one`,
    };
  };
}

/** Limits a write the hook let through unreviewed must still meet, checked on the fresh row. */
export interface AutomaticWriteCheck {
  /** Frontmatter blocks of the stored and the new `SKILL.md`; `null` when there is none. */
  before: { block: string | null; body: string };
  after: { block: string | null; body: string };
  /** Committed automatic edits of the skill in the last day. */
  countToday: () => Promise<number>;
}

export type SkillWriteAuthorization =
  | { ok: true; mode: SkillLearningMode; reviewed: false }
  | {
      ok: true;
      mode: SkillLearningMode;
      reviewed: true;
      /** The write applies without review; the handler must still pass `checkAutomaticWrite`. */
      automatic: boolean;
      /** The edit is stored for the author to approve; the handler must not write the skill. */
      suggest: boolean;
      /** Why an automatic-mode write was held, recorded on its revision. */
      held?: SkillLearningHoldReason;
      origin: SkillWriteOrigin;
      revisions: ResolvedSkillLearningConfig['revisions'];
    }
  | { ok: false; error: string };

/**
 * Handler-side authority for a model write to a skill, run after any approval. A write to a
 * skill whose effective mode is not `off` must carry a hook verdict for this call that names the
 * same skill; anything else (a hook that errored or never ran, a route without the gate, an
 * edited or retargeted approval) is refused. An unreviewed verdict holds only while the skill is
 * still in `automatic` mode.
 */
export function authorizeSkillWrite({
  req,
  toolCallId,
  name,
  skill,
}: {
  req?: ServerRequest;
  toolCallId: string;
  name: string;
  /** The skill the handler resolved, or `null` when the write creates a new one. */
  skill: SkillLearningTarget | null;
}): SkillWriteAuthorization {
  const state = getSkillLearningState(req);
  const config = state?.config ?? readConfig(req);
  if (!config.enabled) {
    return { ok: true, mode: 'off', reviewed: false };
  }
  /** A new skill has no stored mode; only the admin's review requirement can gate it. */
  let mode: SkillLearningMode = config.requireReviewForModelEdits ? 'review' : 'off';
  if (skill) {
    mode = effectiveLearningMode(skill.learning, config);
  }
  if (mode === 'off') {
    return { ok: true, mode, reviewed: false };
  }
  const entry = state?.ledger.get(toolCallId);
  const id = skill?._id.toString();
  /** A review taken when no skill of that name existed covers the caller's own skill created
   *  since, as when one approved batch creates a skill and then writes its files. */
  const created =
    entry?.ids?.size === 0 && skill?.author != null && skill.author.toString() === req?.user?.id;
  const matches =
    entry != null &&
    entry.name === name &&
    (entry.ids == null || id == null || created || entry.ids.has(id));
  if (!matches) {
    /** No gate on this route (an API such as Chat Completions): a retry can never be reviewed. */
    if (!state) {
      return {
        ok: false,
        error: `Changes to skill "${name}" need review, which this conversation cannot ask for. Do not retry; tell the user to change the skill from its page.`,
      };
    }
    return {
      ok: false,
      error: `Changes to skill "${name}" need review, and this call was not reviewed. Retry the edit so it can be reviewed.`,
    };
  }
  const automatic = entry.verdict === 'automatic';
  /** Content from outside can arrive between the hook and this write; it voids the verdict. */
  const stale =
    automatic &&
    (mode !== 'automatic' || state?.taint != null || (req != null && foreignSkill(req)));
  if (stale) {
    release(state as SkillLearningState, toolCallId);
    state?.ledger.delete(toolCallId);
    return {
      ok: false,
      error: `Skill "${name}" can no longer change without review in this conversation. Retry the edit so it can be reviewed.`,
    };
  }
  const suggest = entry.verdict === 'suggest';
  /** A queued edit belongs to a skill in `automatic` mode; once it left that, review it afresh. */
  if (suggest && mode !== 'automatic') {
    state?.ledger.delete(toolCallId);
    return {
      ok: false,
      error: `Skill "${name}" can no longer queue changes in this conversation. Retry the edit so it can be reviewed.`,
    };
  }
  const held =
    !automatic && mode === 'automatic' && entry.reason !== 'review' && entry.reason !== 'required'
      ? entry.reason
      : undefined;
  return {
    ok: true,
    mode,
    reviewed: true,
    automatic,
    suggest,
    ...(held != null && { held }),
    origin: { ...state?.origin, ...(entry.agentId != null && { agentId: entry.agentId }) },
    revisions: config.revisions,
  };
}

/**
 * The limits an unreviewed write must meet on the stored row, after the hook let it through:
 * the frontmatter is byte-identical (which pins the name, the description and every privilege
 * field), the body grows by at most `maxGrowthChars`, and the skill is under its daily cap. A
 * failed check gives back the turn's slot and refuses with text the model can act on.
 */
export async function checkAutomaticWrite({
  req,
  toolCallId,
  name,
  check,
}: {
  req?: ServerRequest;
  toolCallId: string;
  name: string;
  check: AutomaticWriteCheck;
}): Promise<{ ok: true } | { ok: false; reason: SkillLearningHoldReason; error: string }> {
  const state = getSkillLearningState(req);
  const config = state?.config ?? readConfig(req);
  const refuse = (reason: SkillLearningHoldReason, error: string) => {
    if (state) {
      release(state, toolCallId);
    }
    logger.info('[skillLearning] skill_learning_held', { reason, stage: 'handler' });
    return { ok: false as const, reason, error };
  };
  if (!sameFrontmatter(check.before.block, check.after.block)) {
    return refuse(
      'frontmatter',
      `Automatic edits to skill "${name}" may change only the body below the frontmatter. Keep the frontmatter exactly as it is.`,
    );
  }
  if (check.after.body.length - check.before.body.length > config.maxGrowthChars) {
    return refuse(
      'growth',
      `Automatic edits to skill "${name}" may add at most ${config.maxGrowthChars} characters. Make a smaller, targeted change.`,
    );
  }
  let today: number;
  try {
    today = await check.countToday();
  } catch {
    return refuse('unresolved', `Skill "${name}" could not be checked. Try again later.`);
  }
  if (today >= config.maxAutomaticEditsPerSkillPerDay) {
    return refuse(
      'daily_cap',
      `Skill "${name}" already took its automatic edits for today. Do not retry; tell the user the change can be made by hand.`,
    );
  }
  return { ok: true };
}

/**
 * Whether two frontmatter blocks say the same thing. Byte equality first; otherwise both are
 * parsed and compared as data, so a body edit to a skill whose stored YAML is formatted
 * differently from the writer's output (quoting, spacing) is not mistaken for a field change.
 */
function sameFrontmatter(before: string | null, after: string | null): boolean {
  if (before === after) {
    return true;
  }
  if (before == null || after == null) {
    return false;
  }
  try {
    return isDeepStrictEqual(yaml.load(before), yaml.load(after));
  } catch {
    return false;
  }
}

/** Start of the daily cap's window. */
export function automaticCapSince(now: number = Date.now()): Date {
  return new Date(now - DAY_MS);
}

/** The structured audit line of an applied learning write. Carries no content. */
export function logSkillLearningApplied(
  stamp: TSkillLearningStamp,
  origin: SkillWriteOrigin,
): void {
  logger.info(
    stamp.verdict === 'suggested'
      ? '[skillLearning] skill_learning_suggested'
      : '[skillLearning] skill_learning_applied',
    {
      skillId: stamp.skillId,
      fromVersion: stamp.fromVersion,
      ...(stamp.verdict !== 'suggested' && { toVersion: stamp.toVersion }),
      mode: stamp.mode,
      verdict: stamp.verdict,
      ...(stamp.held != null && { held: stamp.held }),
      conversationId: origin.conversationId,
      agentId: origin.agentId,
    },
  );
}

/** Whether the learning gate can make an event actor's run pause. */
export function canSkillLearningPause(
  req: ServerRequest | undefined,
  agents: ReadonlyArray<LearningAgent | null | undefined>,
): boolean {
  return (
    readConfig(req).enabled &&
    collectPolicyAgents(agents).some((agent) => agent.skillAuthoringAvailable === true)
  );
}
