import type { SkillLearningMode, ResolvedSkillLearningConfig } from 'librechat-data-provider';
import type { SkillUseCheck, SkillUser } from '../access';
import type { PolicyAgentTree } from '~/agents/hitl/byom';
import type { SkillScope } from '~/agents/skills';
import type { SkillLearningReason } from './mode';
import type { ServerRequest } from '~/types';
import { readConfig } from './mode';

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

/** Full editable skill snapshot used by the learning gate to validate edits before asking. */
export interface SkillLearningSnapshot {
  _id: SkillId;
  name?: string;
  description?: string;
  body?: string;
  frontmatter?: Record<string, unknown>;
  alwaysApply?: boolean;
}

export interface SkillLearningDeps {
  checkSkillUse: SkillUseCheck;
  /** Every skill with this name in the caller's tenant (names are unique per author only). */
  findSkillsByName: (name: string) => Promise<SkillLearningTarget[]>;
  /** The handler's own EDIT check. */
  canEditSkill: (params: {
    req: ServerRequest;
    user: SkillUser;
    skillId: string;
  }) => Promise<boolean>;
  /** The handler's own CREATE check, for refusing new-skill writes before asking. */
  canCreateSkill?: (params: { req: ServerRequest; user: SkillUser }) => Promise<boolean>;
  /** Reads the current skill body/metadata so `edit_file` header/size errors can fail before asking. */
  getSkillById?: (id: string) => Promise<SkillLearningSnapshot | null>;
  /** Looks up an operator-managed deployment skill by name, so read-only targets refuse before asking. */
  getDeploymentSkillIdByName?: (name: string) => string | undefined;
  /** Whether skill revision persistence is configured; defaults to true when omitted. */
  historyConfigured?: boolean;
  /** Whether skill suggestion persistence is configured; defaults to true when omitted. */
  suggestionsConfigured?: boolean;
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
  /** The same id on a lazy subagent's metadata, which carries no `_id` of its own. */
  learningAclId?: SkillId;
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
  skillScope?: SkillScope;
  /** The skills the catalog showed this agent; its scope can hold more. */
  shownSkillIds?: readonly SkillId[];
  manualSkillPrimes?: readonly PrimedSkill[];
  alwaysApplySkillPrimes?: readonly PrimedSkill[];
}

export const states: WeakMap<object, SkillLearningState> = new WeakMap();
/** Skills used by a request, recorded before the gate exists (primes run at initialization). */
export const usedByRequest: WeakMap<object, Map<string, UsedSkill>> = new WeakMap();
/** Inputs of the branch check, kept until the first automatic candidate needs them. */
export const branches: WeakMap<SkillLearningState, BranchInputs> = new WeakMap();

export interface BranchInputs {
  req: ServerRequest;
  branch?: SkillLearningBranch;
  agents: LearningAgent[];
  deps: SkillLearningDeps;
}

/** The learning state of a request, when its run gate was built. */
export function getSkillLearningState(req?: object): SkillLearningState | undefined {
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

/** Gives back an automatic slot the hook granted but the write did not use. */
export function release(state: SkillLearningState, toolCallId: string): void {
  state.slots.delete(toolCallId);
}

/**
 * Records that files reached the model mid-turn (a steer with attachments), which no tool hook
 * sees, so no later edit in the turn applies unreviewed.
 */
export function noteSkillLearningFiles(req: object | undefined, files: readonly unknown[]): void {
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
