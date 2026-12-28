import { logger } from '@librechat/data-schemas';
import {
  skillEditTitle,
  SKILL_BODY_MAX_LENGTH,
  isUserEditableSkillSource,
} from 'librechat-data-provider';
import type { SkillLearningMode } from 'librechat-data-provider';
import type { HookCallback } from '@librechat/agents';
import type {
  LearningAgent,
  SkillLearningDeps,
  SkillLearningEntry,
  SkillLearningState,
  SkillLearningBranch,
  SkillLearningTarget,
  SkillWriteOrigin,
} from './state';
import type { ResolvedToolApprovalHook } from '~/agents/hitl/hooks';
import type { TurnSource } from '~/agents/scope';
import type { ServerRequest } from '~/types';
import {
  SKILL_MD,
  MAX_AUTHORING_BYTES,
  resolveSkillMdWrite,
  validateSkillMdLimits,
  parseSkillAuthoringPath,
} from '~/skills/markdown';
import {
  WRITE_TOOLS,
  readConfig,
  WRITE_TOOL_SET,
  isSuggestedReason,
  effectiveLearningMode,
} from './mode';
import { branches, release, states, noteSkillUsed, getSkillLearningState } from './state';
import { CREATE_FILE_TOOL_NAME, EDIT_FILE_TOOL_NAME } from '~/agents/tools';
import { applyHostTextEdits } from '~/agents/files/processing';
import { isTemporaryTurn } from '~/conversations/retention';
import { collectPolicyAgents } from '~/agents/hitl/byom';
import { holdReason, isTrustedTool } from './provenance';
import { SKILL_FILE_PREFIX } from '~/agents/skills';
import { normalizeEditArgs } from '~/agents/edits';
import { isTriggered } from '~/agents/chat/origin';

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
 * The skill must be the caller's own editable skill. Its author stands in for the EDIT check, which
 * would cost a permission read at a site that makes none today; the write gate still decides the
 * write, so a collaborator with EDIT is reviewed as before and only goes without the footer.
 */
export function shouldGuideSkill({
  req,
  skill,
  authoring,
  subagent = false,
}: {
  req?: TurnSource;
  skill: GuidedSkill;
  /** Skill file authoring is registered for the agent the prime is for. */
  authoring: boolean;
  /** The prime is for a subagent. */
  subagent?: boolean;
}): boolean {
  const userId = req?.user?.id;
  if (!authoring || subagent || userId == null || isTriggered(req)) {
    return false;
  }
  if (skill.author?.toString() !== userId || !isUserEditableSkillSource(skill.source)) {
    return false;
  }
  const state = getSkillLearningState(req);
  if (state?.temporary ?? isTemporaryTurn(req)) {
    return false;
  }
  return effectiveLearningMode(skill.learning, state?.config ?? readConfig(req)) !== 'off';
}

type RunInput = Parameters<typeof resolveSkillLearningRun>[0];

/** A resumed chat has approval decisions but no complete branch to trust for automatic edits. */
export function resolveChatSkillLearning({
  client,
  agents,
  deps,
  ...turn
}: Pick<RunInput, 'agents' | 'deps'> & {
  client: {
    options: { req: ServerRequest };
    conversationId?: string;
    responseMessageId?: string;
    branchRows?: SkillLearningBranch['rows'];
    message_file_map?: SkillLearningBranch['files'];
    previous_summary?: unknown;
  };
} & ({ messages: SkillLearningBranch['messages'] } | { reviewed: RunInput['reviewed'] })):
  | SkillLearningRun
  | undefined {
  return resolveSkillLearningRun({
    req: client.options.req,
    agents,
    deps,
    conversationId: client.conversationId,
    messageId: client.responseMessageId,
    ...('messages' in turn
      ? {
          branch: {
            messages: turn.messages,
            rows: client.branchRows,
            files: client.message_file_map,
            compacted: client.previous_summary != null,
          },
        }
      : turn),
  });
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
  const isKnownToCaller = (
    row: SkillLearningTarget,
    scope: ReadonlySet<string> | undefined,
  ): boolean => {
    if (row.author != null && row.author.toString() === req.user?.id) {
      return true;
    }
    return scope != null && scope.has(row._id.toString());
  };
  const hasDeploymentSkill = (scope: ReadonlySet<string> | undefined, name: string): boolean => {
    if (!scope || !deps.getDeploymentSkillById) {
      return false;
    }
    for (const skillId of scope) {
      if (deps.getDeploymentSkillById(skillId)?.name === name) {
        return true;
      }
    }
    return false;
  };
  return async (input, signal) => {
    if (!WRITE_TOOL_SET.has(input.toolName)) {
      return {};
    }
    const rawPath = input.toolInput?.path;
    if (typeof rawPath !== 'string' || !rawPath.startsWith(SKILL_FILE_PREFIX)) {
      return {};
    }
    const id = input.toolUseId;
    const agentId = input.executingAgentId;
    const deny = (reason: string): Decision => {
      state.ledger.delete(id);
      return { decision: 'deny', reason };
    };
    if (state.temporary) {
      return deny('Skills cannot be changed in a temporary chat');
    }
    const parsedPath = parseSkillAuthoringPath(rawPath);
    if (typeof parsedPath === 'string') {
      return deny(parsedPath);
    }
    const { skillName: name, relativePath } = parsedPath;
    const isSkillMd = relativePath === SKILL_MD;
    const isCreate = input.toolName === CREATE_FILE_TOOL_NAME;
    const isEdit = input.toolName === EDIT_FILE_TOOL_NAME;
    const args = (input.toolInput ?? {}) as Record<string, unknown>;

    if (isCreate) {
      if (typeof args.content !== 'string') {
        return deny(
          'content is required. If the file is large, your response may have been cut off at the ' +
            'output token limit before content finished. Keep the main file lean and move bulky ' +
            'sections (templates, schemas, long docs) into separate files written in their own calls.',
        );
      }
      if (Buffer.byteLength(args.content, 'utf8') > MAX_AUTHORING_BYTES) {
        return deny(`content exceeds ${MAX_AUTHORING_BYTES} byte limit`);
      }
      if (isSkillMd) {
        const limitError = validateSkillMdLimits({ skillName: name, content: args.content });
        if (limitError) {
          return deny(limitError);
        }
      }
    }

    let parsedEdits: ReturnType<typeof normalizeEditArgs> | undefined;
    if (isEdit) {
      parsedEdits = normalizeEditArgs(args as Parameters<typeof normalizeEditArgs>[0]);
      if (typeof parsedEdits === 'string') {
        return deny(parsedEdits);
      }
      for (const edit of parsedEdits) {
        if (Buffer.byteLength(edit.new_text, 'utf8') > MAX_AUTHORING_BYTES) {
          return deny(`edited content exceeds ${MAX_AUTHORING_BYTES} byte limit`);
        }
        if (isSkillMd && edit.new_text.length > SKILL_BODY_MAX_LENGTH) {
          const limitError = validateSkillMdLimits({ skillName: name, content: edit.new_text });
          if (limitError) {
            return deny(limitError);
          }
        }
      }
    }

    /** Only a targeted `SKILL.md` edit can apply unreviewed. */
    const candidate = isEdit && isSkillMd;
    const scope = agentId != null ? scopes.get(agentId) : undefined;
    try {
      const rows = await deps.findSkillsByName(name);
      const ids = new Set<string>();
      const targets = new Map<string, SkillLearningTarget>();
      const editableRows: SkillLearningTarget[] = [];
      let hasKnownUneditable = false;
      let hasKnownReadOnly = hasDeploymentSkill(scope, name);

      await Promise.all(
        rows.map(async (row) => {
          if (!reachable(row, agentId)) {
            return;
          }
          const skillId = row._id.toString();
          const known = isKnownToCaller(row, scope);
          const canEdit = await deps.canEditSkill({ req, skillId });
          if (!canEdit) {
            if (known) {
              hasKnownUneditable = true;
            }
            return;
          }
          if (!isUserEditableSkillSource(row.source)) {
            if (known) {
              hasKnownReadOnly = true;
            }
            return;
          }
          editableRows.push(row);
          if (effectiveLearningMode(row.learning, state.config) !== 'off') {
            ids.add(skillId);
            targets.set(skillId, row);
          }
        }),
      );

      if (ids.size === 0) {
        if (editableRows.length > 0) {
          state.ledger.delete(id);
          return {};
        }
        if (hasKnownUneditable || hasKnownReadOnly) {
          if (isCreate && isSkillMd && args.overwrite !== true) {
            return deny(
              `Skill "${name}" already exists. Use edit_file for targeted changes, or pass overwrite: true only if replacing the entire ${SKILL_FILE_PREFIX}${name}/${SKILL_MD} is intended.`,
            );
          }
          if (hasKnownUneditable) {
            return deny('Insufficient permissions to edit this skill.');
          }
          return deny(
            isSkillMd
              ? 'Externally managed skills are read-only.'
              : 'Externally managed skill files are read-only.',
          );
        }
        if (!state.config.requireReviewForModelEdits) {
          state.ledger.delete(id);
          return {};
        }
        if (deps.canCreateSkill && !(await deps.canCreateSkill({ req }))) {
          return deny(
            isCreate
              ? 'Insufficient permissions to create skills.'
              : `Skill "${name}" not found or not accessible.`,
          );
        }
        if (isCreate && isSkillMd) {
          const resolved = resolveSkillMdWrite({
            content: args.content as string,
            skillName: name,
            existing: null,
          });
          if (resolved.status === 'error') {
            return deny(resolved.error);
          }
          const limitError = validateSkillMdLimits({
            skillName: name,
            content: resolved.content,
            description: resolved.description,
            frontmatter: resolved.frontmatter,
          });
          if (limitError) {
            return deny(limitError);
          }
        }
        return ask(state, id, { name, ids, agentId, verdict: 'ask', reason: 'required' });
      }

      const hasKnownTarget = Array.from(targets.values()).some((row) =>
        isKnownToCaller(row, scope),
      );

      if (isCreate && isSkillMd && args.overwrite !== true && hasKnownTarget) {
        return deny(
          `Skill "${name}" already exists. Use edit_file for targeted changes, or pass overwrite: true only if replacing the entire ${SKILL_FILE_PREFIX}${name}/${SKILL_MD} is intended.`,
        );
      }

      if (isSkillMd && (isEdit || hasKnownTarget)) {
        if (!skillEditTitle(args.title)) {
          return deny('Provide a short title describing what changed in SKILL.md.');
        }
        if (!req.user?.id || deps.historyConfigured === false) {
          return deny('Skill history is not configured.');
        }
        const [candidateTarget] =
          editableRows.length === 1 && targets.size === 1 ? targets.values() : [];
        const singleTarget =
          candidateTarget && isKnownToCaller(candidateTarget, scope) ? candidateTarget : undefined;
        const snapshot =
          singleTarget && deps.getSkillById
            ? await deps.getSkillById(singleTarget._id.toString())
            : null;
        if (isCreate) {
          const resolved = resolveSkillMdWrite({
            content: args.content as string,
            skillName: name,
            existing: snapshot ?? { name, description: name, body: '' },
          });
          if (resolved.status === 'error') {
            return deny(resolved.error);
          }
          const limitError = validateSkillMdLimits({
            skillName: name,
            content: resolved.content,
            description: resolved.description,
            frontmatter: resolved.frontmatter,
          });
          if (limitError) {
            return deny(limitError);
          }
        } else if (isEdit && Array.isArray(parsedEdits) && snapshot) {
          let preview: { content: string } | undefined;
          try {
            preview = await applyHostTextEdits(
              snapshot.body ?? '',
              parsedEdits,
              req.config?.endpoints?.agents?.hostFileEdits,
              signal,
            );
          } catch (editError) {
            if (signal?.aborted) {
              throw editError;
            }
          }
          if (preview) {
            if (Buffer.byteLength(preview.content, 'utf8') > MAX_AUTHORING_BYTES) {
              return deny(`edited content exceeds ${MAX_AUTHORING_BYTES} byte limit`);
            }
            const resolved = resolveSkillMdWrite({
              content: preview.content,
              skillName: name,
              existing: snapshot,
            });
            if (resolved.status === 'error') {
              return deny(resolved.error);
            }
            const limitError = validateSkillMdLimits({
              skillName: name,
              content: resolved.content,
              description: resolved.description,
              frontmatter: resolved.frontmatter,
            });
            if (limitError) {
              return deny(limitError);
            }
          }
        }
      } else if (isSkillMd && isCreate) {
        const resolved = resolveSkillMdWrite({
          content: args.content as string,
          skillName: name,
          existing: null,
        });
        if (resolved.status === 'error') {
          return deny(resolved.error);
        }
        const limitError = validateSkillMdLimits({
          skillName: name,
          content: resolved.content,
          description: resolved.description,
          frontmatter: resolved.frontmatter,
        });
        if (limitError) {
          return deny(limitError);
        }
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
          if (deps.suggestionsConfigured === false) {
            return deny('Skill history is not configured.');
          }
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
