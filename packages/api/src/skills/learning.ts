import { logger } from '@librechat/data-schemas';
import { resolveSkillLearningConfig } from 'librechat-data-provider';
import type {
  SkillLearningMode,
  ResolvedSkillLearningConfig,
  TSkillLearningConfig,
} from 'librechat-data-provider';
import type { HookCallback } from '@librechat/agents';
import type { ResolvedToolApprovalHook } from '~/agents/hitl/hooks';
import type { PolicyAgentTree } from '~/agents/hitl/byom';
import type { ServerRequest } from '~/types';
import { CREATE_FILE_TOOL_NAME, EDIT_FILE_TOOL_NAME } from '~/agents/tools';
import { isTemporaryTurn } from '~/conversations/retention';
import { collectPolicyAgents } from '~/agents/hitl/byom';
import { SKILL_FILE_PREFIX } from '~/agents/skills';

/** Tools that can write a skill when their path is under `skills/`. */
const WRITE_TOOLS: readonly string[] = [CREATE_FILE_TOOL_NAME, EDIT_FILE_TOOL_NAME];
const WRITE_TOOL_SET = new Set(WRITE_TOOLS);

/** Why a skill write was held for review; stable codes the card and Settings can show. */
export type SkillLearningReason = 'review' | 'required' | 'unresolved';

/** What the hook decided for one tool call. Phase 1 only asks; `automatic` arrives later. */
export interface SkillLearningEntry {
  /** Skill name from the reviewed path. */
  name: string;
  /** Ids the reviewed path could resolve to; `undefined` when the hook could not resolve it. */
  ids?: ReadonlySet<string>;
  verdict: 'ask';
  reason: SkillLearningReason;
  /** The agent that made the call, recorded on the revision. */
  agentId?: string;
}

/** Per-request learning state shared by the approval hook and the write handler. */
export interface SkillLearningState {
  config: ResolvedSkillLearningConfig;
  temporary: boolean;
  /** Where reviewed writes come from, recorded on their revisions. */
  origin: SkillWriteOrigin;
  /** Verdicts by tool call id, written by the hook before it returns. */
  ledger: Map<string, SkillLearningEntry>;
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
}

export interface SkillLearningDeps {
  /** Every skill with this name in the caller's tenant (names are unique per author only). */
  findSkillsByName: (name: string) => Promise<SkillLearningTarget[]>;
  /** The handler's own EDIT check. */
  canEditSkill: (params: { req: ServerRequest; skillId: string }) => Promise<boolean>;
}

/** An initialized agent as far as learning needs it, with its subagents. */
export interface LearningAgent extends PolicyAgentTree<LearningAgent> {
  id?: string;
  skillAuthoringAvailable?: boolean;
  /** Skills the agent's write handler can resolve by name (its catalog scope). */
  accessibleSkillIds?: readonly SkillId[];
}

export interface SkillLearningRun {
  state: SkillLearningState;
  /** Policy layer: turns tool approval on in `bypass` mode when the endpoint did not. */
  layer: true;
  /** Runtime `PreToolUse` hook; `canAsk: false` turns its asks into denies. */
  hook: (canAsk: boolean) => HookCallback<'PreToolUse'>;
  /** Admission-only description of the hook, so pause admission knows these tools can ask. */
  admission: ResolvedToolApprovalHook[];
}

const states = new WeakMap<object, SkillLearningState>();

/** Effective mode of a stored setting under the admin config. `off` keeps today's behavior. */
export function effectiveLearningMode(
  stored: SkillLearningMode | null | undefined,
  config: ResolvedSkillLearningConfig,
): SkillLearningMode {
  if (!config.enabled) {
    return 'off';
  }
  let mode: SkillLearningMode = stored ?? 'off';
  if (mode === 'off' && config.requireReviewForModelEdits) {
    mode = 'review';
  }
  if (mode === 'automatic' && config.maxMode === 'review') {
    mode = 'review';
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
}: {
  req: ServerRequest;
  /** The run's agents, primary first. */
  agents: ReadonlyArray<LearningAgent | null | undefined>;
  /** Called only when the gate is built, so a disabled feature loads nothing. */
  deps: SkillLearningDeps | (() => SkillLearningDeps);
  /** Recorded on revisions of reviewed writes. */
  conversationId?: string;
  messageId?: string;
}): SkillLearningRun | undefined {
  const config = readConfig(req);
  if (!config.enabled) {
    return undefined;
  }
  const authors = new Set<string>();
  const scopes = new Map<string, Set<string>>();
  for (const agent of collectPolicyAgents(agents)) {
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
  let state = states.get(req);
  if (!state) {
    const origin: SkillWriteOrigin = { conversationId, messageId, agentId: agents[0]?.id };
    state = { config, origin, temporary: isTemporaryTurn(req), ledger: new Map() };
    states.set(req, state);
  }
  const decide = createDecision({
    req,
    state,
    scopes,
    deps: typeof deps === 'function' ? deps() : deps,
  });
  const admissionHook: HookCallback<'PreToolUse'> = async () => ({ decision: 'ask' });
  return {
    state,
    layer: true,
    hook: (canAsk) => wrapHook(decide, canAsk),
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

type Decision = Awaited<ReturnType<HookCallback<'PreToolUse'>>>;

function ask(state: SkillLearningState, id: string, entry: SkillLearningEntry): Decision {
  state.ledger.set(id, entry);
  return {
    decision: 'ask',
    reason: `The assistant wants to change the skill "${entry.name}"`,
    allowedDecisions: ['approve', 'reject'],
  };
}

function createDecision({
  req,
  state,
  deps,
  scopes,
}: {
  req: ServerRequest;
  state: SkillLearningState;
  deps: SkillLearningDeps;
  /** Each authoring agent's resolvable skill ids. */
  scopes: ReadonlyMap<string, ReadonlySet<string>>;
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
    const name = skillNameFromPath(input.toolInput?.path);
    if (!name) {
      return {};
    }
    const id = input.toolUseId;
    const agentId = input.executingAgentId;
    if (state.temporary) {
      state.ledger.delete(id);
      return { decision: 'deny', reason: 'Skills cannot be changed in a temporary chat' };
    }
    try {
      const rows = await deps.findSkillsByName(name);
      const ids = new Set<string>();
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
          }
        }),
      );
      if (ids.size > 0) {
        return ask(state, id, { name, ids, agentId, verdict: 'ask', reason: 'review' });
      }
      if (state.config.requireReviewForModelEdits) {
        return ask(state, id, { name, ids, agentId, verdict: 'ask', reason: 'required' });
      }
      state.ledger.delete(id);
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

export type SkillWriteAuthorization =
  | { ok: true; mode: SkillLearningMode; reviewed: false }
  | {
      ok: true;
      mode: SkillLearningMode;
      reviewed: true;
      origin: SkillWriteOrigin;
      revisions: ResolvedSkillLearningConfig['revisions'];
    }
  | { ok: false; error: string };

/**
 * Handler-side authority for a model write to a skill, run after any approval. A write to a
 * skill whose effective mode is not `off` must carry a hook verdict for this call that names the
 * same skill; anything else (a hook that errored or never ran, a route without the gate, an
 * edited or retargeted approval) is refused.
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
    return {
      ok: false,
      error: `Changes to skill "${name}" need review, and this call was not reviewed. Retry the edit so it can be reviewed.`,
    };
  }
  return {
    ok: true,
    mode,
    reviewed: true,
    origin: { ...state?.origin, ...(entry.agentId != null && { agentId: entry.agentId }) },
    revisions: config.revisions,
  };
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
