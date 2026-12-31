import { logger } from '@librechat/data-schemas';
import { HumanMessage } from '@librechat/agents/langchain/messages';
import {
  formatSkillCatalog,
  SkillToolDefinition,
  ReadFileToolDefinition,
  Constants as AgentConstants,
} from '@librechat/agents';
import {
  Tools,
  Constants,
  SkillsScope,
  isEphemeralAgentId,
  resolveAgentSkillsScope,
  SKILL_DESCRIPTION_MAX_LENGTH,
} from 'librechat-data-provider';
import type {
  Agent,
  SkillSource,
  SkillLearningMode,
  CodeWorkspaceOperation,
  CodeWorkspaceDescriptor,
} from 'librechat-data-provider';
import type { LCToolRegistry, LCTool, InjectedMessage } from '@librechat/agents';
import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type { AgentPluginSource } from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import type { Types } from 'mongoose';
import type { CommandSecretsDescription } from '~/code/command';
import type { CodeFileLocation } from '~/files/code/priming';
import type { DeploymentSkill } from '~/skills/deployment';
import type { StoredReferences } from '~/skills/codeEnv';
import type { CodeExecutionContext } from './execution';
import { getSkillToolDefinition, isSkillToolAvailable, registerCodeExecutionTools } from './tools';
import { CODE_FILE_CONTEXT_ROOTS, getCodeFileLocation } from '~/files/code/priming';
import { ContextPartKeys, contributeContext } from './systemParts';
import { recordConfiguredInstructions } from './instructionTail';
import { createSkillContentDigest } from './compatibility';
import { getLookupConcurrency } from '~/utils/concurrency';
import { toolkitParent } from '~/tools/toolkits/mapping';
import { isPluginSkillId } from '~/plugins/library/ids';
import { mapWithConcurrency } from '~/utils/promise';
import { logAxiosError } from '~/utils';

/**
 * Load a single skill by name, constrained to an ACL-accessible ID set.
 * Returns the full document (including `body`) so manual invocation can
 * prime SKILL.md without a second DB round-trip.
 *
 * `preferUserInvocable` (manual paths): on a same-name collision,
 * prefer the newest doc with `userInvocable !== false`.
 * `preferModelInvocable` (model paths — `skill` / `read_file`): on a
 * same-name collision, prefer the newest doc with
 * `disableModelInvocation !== true`. Both fall back to the newest match
 * so the explicit-rejection error paths still fire when only the
 * non-preferred variant exists.
 */
export type TGetSkillByName = (
  name: string,
  accessibleIds: Types.ObjectId[],
  options?: { preferUserInvocable?: boolean; preferModelInvocable?: boolean },
) => Promise<{
  _id: Types.ObjectId;
  name: string;
  body: string;
  /** Monotonic Skill document version used by checkpoint context compatibility. */
  version?: number;
  author: Types.ObjectId;
  /** Structured SKILL.md metadata retained for model-bound policy checks. */
  frontmatter?: Record<string, unknown>;
  /**
   * Skill-declared tool allowlist, forwarded verbatim from the skill doc.
   * Surfaced so the resolver can carry it onto `ResolvedManualSkill` for
   * future runtime enforcement without a second round-trip.
   */
  allowedTools?: string[];
  /**
   * Set when the skill was authored with `disable-model-invocation: true`.
   * The skill tool handler short-circuits on this so a model that names
   * such a skill (e.g. via hallucination or stale catalog) gets a clear
   * rejection instead of silently executing.
   */
  disableModelInvocation?: boolean;
  /**
   * Set when the skill was authored with `user-invocable: false`. The
   * manual-invocation resolver skips with a warn log so an API-direct
   * caller can't bypass the popover-side filter.
   */
  userInvocable?: boolean;
  /** True for deployment-directory skills that are loaded in memory. */
  deployment?: boolean;
  source?: SkillSource;
  /** The author's learning mode; absent means the admin default. */
  learning?: SkillLearningMode;
} | null>;

/** List skill summaries for catalog injection (paginated, omits body/frontmatter). */
export type TListSkillsByAccess = (params: {
  accessibleIds: Types.ObjectId[];
  limit: number;
  cursor?: string | null;
  /** The model's skill list instead of a page, see `ListSkillsByAccessParams.listed`. */
  listed?: { author?: string; on: string[]; off: string[]; allOn: boolean };
}) => Promise<{
  skills: Array<{
    _id: Types.ObjectId;
    name: string;
    description: string;
    author: Types.ObjectId;
    /**
     * When `true`, the skill is excluded from the catalog injected into
     * the agent's additional_instructions and the model cannot invoke it
     * via the `skill` tool. Manual `$` invocation is unaffected.
     */
    disableModelInvocation?: boolean;
    /**
     * When `false`, the skill is hidden from the `$` popover and rejected
     * by the manual-invocation resolver. Defaults to `true`.
     */
    userInvocable?: boolean;
    /** True for deployment-directory skills that are loaded in memory. */
    deployment?: boolean;
    /** A Marketplace copy; `disabled` is set by a security takedown. */
    marketplace?: { disabled?: boolean };
  }>;
  has_more?: boolean;
  after?: string | null;
}>;

const SKILL_CATALOG_LIMIT = 100;
const MIN_SKILL_CATALOG_LIMIT = 1;
/** Without it the model takes the list as every name it may call. */
const SHORTENED_CATALOG_NOTE =
  'This list is partial. A skill the user names that is not listed can still be invoked by that exact name.';
/** The SDK can shorten descriptions further to fit the overall context budget. */
const DEFAULT_CATALOG_DESCRIPTION_CHARS = 250;
/** Hard ceiling on skill names a model spec can request by config. */
const MAX_MODEL_SPEC_SKILLS = SKILL_CATALOG_LIMIT;
/**
 * Hard ceiling on skill names resolved per request via `$` popover or
 * `always-apply`. The popover realistically surfaces only a few per turn;
 * the cap is a defense-in-depth against a crafted payload fanning out into
 * many concurrent `getSkillByName` DB lookups.
 */
export const MAX_MANUAL_SKILLS = 10;

/**
 * Hard ceiling on `always-apply` skills primed per turn. Larger than
 * `MAX_MANUAL_SKILLS` because these are admin / author curated (not
 * per-request user input), so the defensive-payload concern is weaker —
 * but still bounded so a pathological team config can't push dozens of
 * skill bodies into every turn.
 */
export const MAX_ALWAYS_APPLY_SKILLS = 20;

/**
 * Combined hard ceiling applied in `injectSkillPrimes`. When the total
 * (manual + always-apply) exceeds this, always-apply gets truncated
 * first — manual invocation is explicit user intent and should never
 * be silently dropped.
 */
export const MAX_PRIMED_SKILLS_PER_TURN = 30;

/**
 * Hard ceiling on individual skill name length. Real skill names are
 * short slugs (e.g. `pptx`, `brand-guidelines`); anything beyond this is
 * a crafted payload. Filtered out before the DB round-trip so pathological
 * strings can't reach `getSkillByName` / Mongo's query planner.
 */
export const MAX_SKILL_NAME_LENGTH = 200;

/**
 * Canonical namespace prefix for skill files. Single source of truth for
 * three layers that must agree:
 * - the `read_file`/`create_file`/`edit_file` authoring namespace shown to
 *   the model (`skills/{skillName}/...`),
 * - the `handleReadFileCall` routing + bash-fallback paths in `handlers.ts`,
 * - the physical mount layout under `/mnt/data` (see `skillFiles.ts`, which
 *   primes bundled files at `skills/{skillName}/...` so bash and the
 *   model-facing namespace resolve to the same path on disk).
 *
 * Keep the trailing slash — call sites concatenate `${SKILL_FILE_PREFIX}${skillName}/...`.
 */
export const SKILL_FILE_PREFIX = 'skills/';

/** Whether a model-facing file path is routed to persistent LibreChat skill storage. */
export function isSkillFilePath(filePath: string): boolean {
  return filePath.startsWith(SKILL_FILE_PREFIX);
}

/**
 * Marker tagged onto every skill-primed message (as `additional_kwargs.source`
 * on a LangChain `HumanMessage`, or as `source` on the `InjectedMessage` that
 * `handleSkillToolCall` emits). Downstream filtering/telemetry keys off this,
 * so both construction paths must agree — keep the literal exported from one
 * place rather than repeated inline.
 */
export const SKILL_MESSAGE_SOURCE = 'skill';

/**
 * Discriminator tag on a skill prime message that records *why* the skill
 * was primed into the turn. Stored on `additional_kwargs.trigger` of the
 * `HumanMessage` produced by `injectSkillPrimes`; surfaced on UI
 * (pill variants) and accessible to downstream filtering / telemetry.
 */
export const SKILL_TRIGGER_MANUAL = 'manual';
/**
 * Reserved for the model-invoked path (runtime catalog → tool-call
 * resolution). Declared here so the `SkillTrigger` union and the pill
 * UI already speak in terms of three sources rather than growing a
 * fourth value later.
 */
export const SKILL_TRIGGER_MODEL = 'model';
export const SKILL_TRIGGER_ALWAYS_APPLY = 'always-apply';

export type SkillTrigger =
  | typeof SKILL_TRIGGER_MANUAL
  | typeof SKILL_TRIGGER_MODEL
  | typeof SKILL_TRIGGER_ALWAYS_APPLY;

/**
 * Predicate that identifies a LangChain message as one we spliced in via
 * `injectManualSkillPrimes` (or the equivalent model-invoked path). Callers
 * like `runMemory` use this to strip synthetic skill content from windows
 * that should only contain real user chat — without this filter, SKILL.md
 * bodies pollute memory extraction and crowd out genuine turns.
 */
export function isSkillPrimeMessage(msg: unknown): boolean {
  if (!msg || typeof msg !== 'object') {
    return false;
  }
  const kwargs = (msg as { additional_kwargs?: { source?: unknown } }).additional_kwargs;
  return !!kwargs && kwargs.source === SKILL_MESSAGE_SOURCE;
}

/**
 * Scopes user-accessible skill IDs to only those configured on the agent.
 *
 * Semantics (pinned by unit tests):
 * - `undefined` / `null` → not configured, returns the full accessible catalog.
 * - `[]` (empty array) → no allowlist, returns the full accessible catalog.
 *   Removing all selected skills in the builder restores the default full-catalog
 *   behavior while `skills_enabled` remains true.
 * - non-empty array of skill `_id` hex strings → intersection of accessible IDs
 *   and agent-configured IDs.
 *
 * @internal Building block for {@link resolveAgentScopedSkillIds}; runtime
 * call sites should prefer the resolver so the activation predicate
 * (`skillsCapabilityEnabled`, ephemeral toggle, persisted `skills_enabled`)
 * is enforced uniformly.
 */
export function scopeSkillIds<Id extends { toString(): string }>(
  accessibleSkillIds: Id[],
  agentSkills: string[] | null | undefined,
): Id[] {
  if (agentSkills == null) {
    return accessibleSkillIds;
  }
  if (agentSkills.length === 0) {
    return accessibleSkillIds;
  }
  const agentSet = new Set(agentSkills);
  return accessibleSkillIds.filter((oid) => agentSet.has(oid.toString()));
}

function normalizeSkillCatalogLimit(
  limit: number | undefined,
  max: number,
  fallback = max,
): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) {
    return fallback;
  }
  return Math.min(max, Math.max(MIN_SKILL_CATALOG_LIMIT, Math.floor(limit)));
}

export interface ResolveModelSpecSkillIdsParams {
  /** Skill names configured on a model spec. */
  names: string[];
  /** Full VIEW-accessible skill IDs for this user before model-spec scoping. */
  accessibleSkillIds: Types.ObjectId[];
  /** DB lookup: name → skill doc constrained to the user's accessible IDs. */
  getSkillByName?: TGetSkillByName;
  /** Source of the `concurrency` bounds; defaults apply when absent. */
  appConfig?: Pick<AppConfig, 'concurrency'>;
}

/**
 * Resolves model-spec skill names against the current user's accessible skill
 * set. Config is advisory: unrecognized, inaccessible, malformed, or errored
 * names are skipped with a warning so a stale model-spec entry never blocks
 * the actual chat request.
 */
export async function resolveModelSpecSkillIds({
  names,
  accessibleSkillIds,
  getSkillByName,
  appConfig,
}: ResolveModelSpecSkillIdsParams): Promise<Types.ObjectId[]> {
  if (!names.length || accessibleSkillIds.length === 0 || !getSkillByName) {
    return [];
  }

  const seenNames = new Set<string>();
  const uniqueNames: string[] = [];
  for (const name of names) {
    if (typeof name !== 'string') {
      continue;
    }
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > MAX_SKILL_NAME_LENGTH || seenNames.has(trimmed)) {
      continue;
    }
    seenNames.add(trimmed);
    uniqueNames.push(trimmed);
  }

  let boundedNames = uniqueNames;
  if (uniqueNames.length > MAX_MODEL_SPEC_SKILLS) {
    logger.warn(
      `[resolveModelSpecSkillIds] Truncating model spec skill list from ${uniqueNames.length} to ${MAX_MODEL_SPEC_SKILLS}.`,
    );
    boundedNames = uniqueNames.slice(0, MAX_MODEL_SPEC_SKILLS);
  }

  const resolved = await mapWithConcurrency(
    boundedNames,
    getLookupConcurrency(appConfig, 'skillNameLookups'),
    async (name): Promise<Types.ObjectId | null> => {
      try {
        const skill = await getSkillByName(name, accessibleSkillIds, {
          preferModelInvocable: true,
        });
        if (!skill) {
          logger.warn('[resolveModelSpecSkillIds] Requested skill not found or not accessible');
          return null;
        }
        return skill._id;
      } catch {
        logger.warn('[resolveModelSpecSkillIds] Failed to resolve a requested skill');
        return null;
      }
    },
  );

  const seenIds = new Set<string>();
  return resolved.filter((id): id is Types.ObjectId => {
    if (!id) {
      return false;
    }
    const key = id.toString();
    if (seenIds.has(key)) {
      return false;
    }
    seenIds.add(key);
    return true;
  });
}

export interface ResolveAgentScopedSkillIdsParams<Id = Types.ObjectId> {
  /** Agent being initialized. Reads its persisted skill capability and catalog scope. */
  agent: Pick<Agent, 'id' | 'skills' | 'skills_enabled' | 'skills_scope'>;
  /** Full set of skill IDs the user can VIEW (pre-scoped by ACL). */
  accessibleSkillIds: Id[];
  /** Admin capability: `AgentCapabilities.skills` on the agents endpoint. */
  skillsCapabilityEnabled: boolean;
  /** Per-conversation skills badge toggle (`req.body.ephemeralAgent.skills`). */
  ephemeralSkillsToggle: boolean;
}

/**
 * Strict opt-in resolver for per-agent skill scope. Activation requires an
 * explicit signal from the user or the agent author:
 *  - Ephemeral agent  → model-spec `skills` wins when configured:
 *    `true` = full accessible catalog, string list = scoped allowlist,
 *    empty list / `false` = no skills. Otherwise the skills badge toggle
 *    controls the full accessible catalog.
 *  - Persisted agent  → the builder's `skills_enabled` master switch and
 *    optional explicit `skills_scope`. Legacy agents without a scope retain
 *    enabled + empty = full catalog behavior.
 *
 * When not activated, returns `[]` so `injectSkillCatalog`,
 * `resolveManualSkills`, and `resolveAlwaysApplySkills` all no-op.
 *
 * Without this gate, an `agent.skills` of `undefined` on a persisted agent
 * would fall through to the "full catalog" branch of `scopeSkillIds`,
 * exposing the skill tool on runs where the author never opted in.
 */
export function resolveAgentScopedSkillIds<Id extends { toString(): string }>(
  params: ResolveAgentScopedSkillIdsParams<Id>,
): Id[] {
  const { agent, accessibleSkillIds, skillsCapabilityEnabled, ephemeralSkillsToggle } = params;
  if (!skillsCapabilityEnabled || accessibleSkillIds.length === 0) {
    return [];
  }
  if (isEphemeralAgentId(agent.id)) {
    if (agent.skills_enabled === false) {
      return [];
    }
    if (agent.skills_enabled === true) {
      if (Array.isArray(agent.skills) && agent.skills.length === 0) {
        return [];
      }
      return Array.isArray(agent.skills)
        ? scopeSkillIds(accessibleSkillIds, agent.skills)
        : scopeSkillIds(accessibleSkillIds, undefined);
    }
    return ephemeralSkillsToggle ? scopeSkillIds(accessibleSkillIds, undefined) : [];
  }
  if (agent.skills_enabled !== true) {
    return [];
  }
  const scope = resolveAgentSkillsScope(agent.skills, agent.skills_enabled, agent.skills_scope);
  if (scope === SkillsScope.none) {
    return [];
  }
  if (scope === SkillsScope.all) {
    return scopeSkillIds(accessibleSkillIds, undefined);
  }
  if (!Array.isArray(agent.skills) || agent.skills.length === 0) {
    return [];
  }
  return scopeSkillIds(accessibleSkillIds, agent.skills);
}

/**
 * Whether this agent's skills are the ones its author picked under "Selected", which turns them
 * on for everyone who may use them and never switched them on or off.
 *
 * The answer covers only ids that `resolveAgentScopedSkillIds` returned for the same agent: pass
 * it to that agent's resolvers and never on to another agent. Model specs and unsaved agents list
 * their skills by config and keep the deployment's default.
 */
export function hasSelectedSkills(
  agent: Pick<Agent, 'id' | 'skills' | 'skills_enabled' | 'skills_scope'>,
): boolean {
  return (
    !isEphemeralAgentId(agent.id) &&
    resolveAgentSkillsScope(agent.skills, agent.skills_enabled, agent.skills_scope) ===
      SkillsScope.selected
  );
}

export interface AgentSkillAuthoringParams {
  /** Agent being initialized. Reads its id and skill enablement flags. */
  agent: Pick<Agent, 'id' | 'skills_enabled' | 'skill_authoring_enabled'>;
  /** Admin capability: `AgentCapabilities.skills` on the agents endpoint. */
  skillsCapabilityEnabled: boolean;
  /** Per-conversation skills badge toggle (`req.body.ephemeralAgent.skills`). */
  ephemeralSkillsToggle: boolean;
}

export interface CanAuthorSkillFilesParams extends AgentSkillAuthoringParams {
  /** Editable skill IDs inside this agent's resolved scope. */
  scopedEditableSkillIds?: readonly unknown[];
  /** Whether the user holds `SKILLS.USE` + `SKILLS.CREATE`. */
  skillCreateAllowed?: boolean;
}

/**
 * Resolves whether an agent may author (`create_file` / `edit_file`) skill files
 * during a run.
 *
 * An explicit `skill_authoring_enabled: false` always opts out, even when
 * `skills_enabled` is true. When `skill_authoring_enabled` is omitted on a
 * persisted agent, `skills_enabled === true` preserves the existing default.
 */
export function isAgentSkillAuthoringEnabledForRun({
  agent,
  skillsCapabilityEnabled,
  ephemeralSkillsToggle,
}: AgentSkillAuthoringParams): boolean {
  if (!skillsCapabilityEnabled) {
    return false;
  }
  if (agent.skill_authoring_enabled === false) {
    return false;
  }
  if (isEphemeralAgentId(agent.id)) {
    if (agent.skills_enabled === false) {
      return false;
    }
    if (agent.skills_enabled === true) {
      return true;
    }
    return ephemeralSkillsToggle === true;
  }
  return agent.skills_enabled === true || agent.skill_authoring_enabled === true;
}

export function canAuthorSkillFiles({
  agent,
  scopedEditableSkillIds = [],
  skillCreateAllowed,
  skillsCapabilityEnabled,
  ephemeralSkillsToggle,
}: CanAuthorSkillFilesParams): boolean {
  return (
    isAgentSkillAuthoringEnabledForRun({
      agent,
      skillsCapabilityEnabled,
      ephemeralSkillsToggle,
    }) &&
    (scopedEditableSkillIds.length > 0 || skillCreateAllowed === true)
  );
}

/** What one agent's set-up decided about skills that a later call has to know. */
export interface SkillScope {
  /** Every skill the agent could use in this run, before the user's switches. */
  ids: string[];
  /** See `hasSelectedSkills`. */
  selectedByAgent: boolean;
  /** Where some of these skills come from: the agent's own plugins, not the person's. */
  plugins?: Pick<AgentPluginSource, 'author' | 'plugins'>;
}

export interface ResolveSkillActiveParams {
  /** Skill being evaluated. Only `_id` and `author` matter for resolution. */
  skill: {
    _id: Types.ObjectId | string;
    author: Types.ObjectId | string;
    deployment?: boolean;
    /** A Marketplace copy a takedown disabled is never active, whatever the user's state says. */
    marketplace?: { disabled?: boolean };
  };
  /** Per-user overrides: `{ [skillId]: boolean }`. Missing entries use the default. */
  skillStates?: Record<string, boolean>;
  /** Current user ID. When absent, the function fails closed for all non-overridden skills. */
  userId?: string;
  /** Admin-configured default for shared skills. `true` = shared skills auto-activate. */
  defaultActiveOnShare?: boolean;
  /** The agent's author selected these skills, see `hasSelectedSkills`. */
  selectedByAgent?: boolean;
}

/**
 * Resolves whether a skill should be injected into the agent catalog for the
 * current user. Precedence (pinned by unit tests):
 *
 * 1. Explicit override in `skillStates` wins above all.
 * 2. Absent `userId` → fail closed. The caller lost user context, so we do
 *    not fall back to ownership-based defaults that could leak shared skills.
 * 3. Owned skills (author === userId) default to **active**.
 * 4. Shared skills are active in an agent whose author selected them, and otherwise default to
 *    `defaultActiveOnShare` (admin-configured, default `false`).
 */
export function resolveSkillActive(params: ResolveSkillActiveParams): boolean {
  const {
    skill,
    skillStates,
    userId,
    defaultActiveOnShare = false,
    selectedByAgent = false,
  } = params;
  if (skill.marketplace?.disabled === true) {
    return false;
  }
  const override = skillStates?.[skill._id.toString()];
  if (override !== undefined) {
    return override;
  }
  if (skill.deployment === true) {
    return true;
  }
  if (!userId) {
    return false;
  }
  return skill.author.toString() === userId || selectedByAgent || defaultActiveOnShare;
}

/**
 * The tools an active skill brings along for this user. A skill that is on only because the
 * agent's author selected it works with the agent's tools. Its own come with it once the user
 * turned it on or, with `invoked`, picked it for this message. Every path that adds a skill's
 * tools to a run reads them from the prime this fills.
 */
function resolveSkillTools(
  params: Omit<ResolveSkillActiveParams, 'selectedByAgent'> & {
    allowedTools?: string[];
    invoked?: boolean;
  },
): string[] | undefined {
  const { allowedTools, invoked = false, ...activation } = params;
  return invoked || resolveSkillActive(activation) ? allowedTools : undefined;
}

export interface InjectSkillCatalogParams {
  agent: Agent;
  toolDefinitions: LCTool[] | undefined;
  toolRegistry: LCToolRegistry | undefined;
  accessibleSkillIds: Types.ObjectId[];
  contextWindowTokens: number;
  listSkillsByAccess: TListSkillsByAccess | undefined;
  /** When true, registers bash_tool alongside skill + read_file. */
  codeEnvAvailable?: boolean;
  /** When true, bash_tool registers with the hedged stateful-session description. */
  statefulSessions?: boolean;
  /** When true, read_file exposes the attached worker's workspace namespace. */
  workspaceTools?: boolean;
  /** Live operation ceiling for the selected attached workspace. */
  workspaceOperations?: ReadonlySet<CodeWorkspaceOperation>;
  /** Deployment ceiling advertised on attached Bash tool definitions. */
  workspaceCommandTimeoutMaxMs?: number;
  workspaceCommandTimeoutDefaultMs?: number;
  workspaceReadFileDefaultLines?: number;
  workspaceEnvironment?: CodeWorkspaceDescriptor['environment'];
  /** The worker runs `.worktrees/<name>` in its own lane; advertise `cwd` routing to the model. */
  workspaceLinkedWorktrees?: boolean;
  /** The worker advertises its native SRT sandbox; describe the read-only filesystem to the model. */
  workspaceNativeSandbox?: boolean;
  /** Background commands are sent detached; tell the model they overlap later commands. */
  workspaceDetachedCommands?: boolean;
  /** The agent's secrets for commands; tell the model their names and hosts. */
  workspaceSecrets?: CommandSecretsDescription;
  /** Current user ID — used to determine skill ownership for active-state resolution. */
  userId?: string;
  /** Per-user skill overrides: `{ [skillId]: boolean }`. Missing entries use the default. */
  skillStates?: Record<string, boolean>;
  /** Admin-configured default for shared skills. `true` = shared skills auto-activate. */
  defaultActiveOnShare?: boolean;
  /** The agent's author selected these skills, see `hasSelectedSkills`. */
  selectedByAgent?: boolean;
  /** Admin-configured cap on the model-visible catalog. Defaults to 100. */
  maxCatalogSkills?: number;
  maxCatalogDescriptionChars?: number;
  /**
   * When true, the model may author skills this run, so the `skill` tool
   * registers even with an empty catalog and its guidance accepts a name the
   * model creates mid-run. See `isSkillToolAvailable`.
   */
  skillAuthoringAvailable?: boolean;
  /** Read-only catalog snapshot preloaded for current-policy inspection. */
  resolvedCatalog?: ResolvedSkillCatalog;
}

export type SkillCatalogSummary = Awaited<
  ReturnType<NonNullable<TListSkillsByAccess>>
>['skills'][number];

export interface ResolvedSkillCatalog {
  /** Model-invocable, one per name, the names created last first, at most `catalogLimit`. */
  listedSkills: SkillCatalogSummary[];
  /** Names that were read, `disable-model-invocation` ones included. */
  activeNames: Set<string>;
  /** Some skill in scope is on for the user, listed or not. */
  usable: boolean;
  /** The limit left model-invocable skills off the list. */
  shortened: boolean;
  catalogLimit: number;
}

export interface ResolveSkillCatalogParams {
  accessibleSkillIds: Types.ObjectId[];
  listSkillsByAccess: TListSkillsByAccess | undefined;
  userId?: string;
  skillStates?: Record<string, boolean>;
  defaultActiveOnShare?: boolean;
  /** The agent's author selected these skills, see `hasSelectedSkills`. */
  selectedByAgent?: boolean;
  maxCatalogSkills?: number;
}

export interface InjectSkillCatalogResult {
  toolDefinitions: LCTool[] | undefined;
  skillCount: number;
  /**
   * Tool names the skills capability manages this run: the `skill` tool (when
   * anything is model-invocable) and `read_file` (always, for primed skill
   * references). `bash_tool` is excluded even when this call registers it —
   * it belongs to the `execute_code` capability, which reports it itself.
   * `initializeAgent` records these under the `skills` marker so spec
   * selections naming `skills` govern exactly these definitions.
   */
  toolNames: string[];
  /**
   * The ids a call may look a name up in: the agent's whole scope when any skill of it is on
   * for the user. Whether the skill found may be used is decided at the call, so this is no
   * record of what may be used.
   */
  activeSkillIds: Types.ObjectId[];
  /** Names the list read, for `read_file` to recover a skill authored under one of them. */
  activeSkillNames: Set<string>;
  /** The skills the model was shown, which is what the run has read of them. */
  shownSkillIds: string[];
}

/**
 * Loads the model's skill list without mutating an agent or tool registry. Callers may
 * inspect this user-authored content before performing provider/resource side effects, then
 * pass the snapshot to `injectSkillCatalog` to avoid a second query and TOCTOU drift.
 *
 * It is only a list: whether a skill may be used is decided when a call uses it. One read
 * returns it, chosen by creation, so editing a skill moves none on or off it.
 */
export async function resolveSkillCatalog(
  params: ResolveSkillCatalogParams,
): Promise<ResolvedSkillCatalog> {
  const {
    accessibleSkillIds,
    listSkillsByAccess,
    userId,
    skillStates,
    defaultActiveOnShare = false,
    selectedByAgent = false,
    maxCatalogSkills,
  } = params;
  const catalogLimit = normalizeSkillCatalogLimit(maxCatalogSkills, SKILL_CATALOG_LIMIT);

  if (!listSkillsByAccess || accessibleSkillIds.length === 0) {
    return {
      listedSkills: [],
      activeNames: new Set(),
      usable: false,
      shortened: false,
      catalogLimit,
    };
  }

  const states = Object.entries(skillStates ?? {});
  const page = await listSkillsByAccess({
    accessibleIds: accessibleSkillIds,
    limit: catalogLimit,
    /* `resolveSkillActive` as a query. */
    listed: {
      author: userId,
      on: states.filter(([, on]) => on).map(([id]) => id),
      off: states.filter(([, on]) => !on).map(([id]) => id),
      allOn: userId != null && (selectedByAgent || defaultActiveOnShare === true),
    },
  });

  return {
    listedSkills: page.skills.filter((skill) => skill.disableModelInvocation !== true),
    activeNames: new Set(page.skills.map((skill) => skill.name)),
    usable: page.skills.length > 0,
    shortened: page.has_more === true,
    catalogLimit,
  };
}

/** The order the model reads the list in: names by code point, as they are ASCII and unique. */
function compareByName(a: SkillCatalogSummary, b: SkillCatalogSummary): number {
  return a.name < b.name ? -1 : Number(a.name > b.name);
}

/** Filler used to build the measurement probe; never reaches the model. */
const CATALOG_PROBE_CHAR = 'x';

/**
 * How much of each skill's description reaches the model, aligned to `skills`,
 * and how many of their names do.
 *
 * Measured on a probe rather than on the real catalog. Every decision in
 * `formatSkillCatalog`'s truncation ladder reads description `.length` and
 * never description content, so formatting same-length filler reproduces the
 * real cuts exactly — while guaranteeing the output can be parsed, since
 * filler carries no newline and no entry marker and skill names are validated
 * to `^[a-z0-9][a-z0-9-]*$`.
 *
 * The real catalog cannot be measured: a description may contain newlines, so
 * an entry is not one line; duplicate names share a rendering; and truncation
 * can splice one entry's tail onto the next, so even a whole-entry match can
 * be satisfied by text the model never received as that entry.
 */
function measureCatalogDescriptions(
  skills: Array<{ name: string; description: string }>,
  options: Parameters<typeof formatSkillCatalog>[1],
): { delivered: number[]; entries: number } {
  const probe = formatSkillCatalog(
    skills.map((s) => ({
      name: s.name,
      description: CATALOG_PROBE_CHAR.repeat(s.description.length),
    })),
    options,
  );
  const delivered = new Array<number>(skills.length).fill(0);
  let index = 0;
  for (const line of probe.split('\n')) {
    if (index >= skills.length) {
      break;
    }
    const prefix = `- ${skills[index].name}`;
    if (line === prefix) {
      index++;
      continue;
    }
    if (line.startsWith(`${prefix}: `)) {
      delivered[index] = line.length - prefix.length - 2;
      index++;
    }
  }
  return { delivered, entries: index };
}

/**
 * Queries accessible skills, formats a budget-aware catalog, appends it to the
 * agent's additional_instructions, and registers the SkillTool definition.
 * Returns updated toolDefinitions and the skill count.
 *
 * No tool instance is created — SkillTool is event-driven only. The tool
 * definition in toolDefinitions is sufficient for the LLM to see and call it;
 * the host handler intercepts the call via ON_TOOL_EXECUTE.
 *
 * The caller is responsible for gating on the skills capability before calling.
 */
export async function injectSkillCatalog(
  params: InjectSkillCatalogParams,
): Promise<InjectSkillCatalogResult> {
  const {
    agent,
    toolDefinitions: inputDefs,
    toolRegistry,
    accessibleSkillIds,
    contextWindowTokens,
    listSkillsByAccess,
    codeEnvAvailable,
    statefulSessions,
    workspaceTools,
    workspaceOperations,
    workspaceCommandTimeoutMaxMs,
    workspaceCommandTimeoutDefaultMs,
    workspaceReadFileDefaultLines,
    workspaceEnvironment,
    workspaceLinkedWorktrees,
    workspaceNativeSandbox,
    workspaceDetachedCommands,
    workspaceSecrets,
    userId,
    skillStates,
    defaultActiveOnShare = false,
    selectedByAgent,
    maxCatalogSkills,
    resolvedCatalog,
    skillAuthoringAvailable = false,
  } = params;
  const { listedSkills, activeNames, usable, shortened } =
    resolvedCatalog ??
    (await resolveSkillCatalog({
      accessibleSkillIds,
      listSkillsByAccess,
      userId,
      skillStates,
      defaultActiveOnShare,
      selectedByAgent,
      maxCatalogSkills,
    }));

  /**
   * Nothing to use and nothing the model could author: skip registration
   * entirely rather than spend description tokens on tools with no targets.
   * Authoring runs fall through — the `skill` tool still registers below so a
   * skill created mid-run is invocable, and `read_file` stays available for
   * its bundled files.
   */
  if (!usable && !skillAuthoringAvailable) {
    return {
      toolDefinitions: inputDefs,
      skillCount: 0,
      toolNames: [],
      activeSkillIds: [],
      activeSkillNames: new Set<string>(),
      shownSkillIds: [],
    };
  }

  const modelInvocableSkillsAvailable = listedSkills.length > 0;
  let shownSkillIds: string[] = [];

  /**
   * Catalog text holds the listed skills only, so `disable-model-invocation`
   * skills cost zero context tokens. When there is nothing to invoke, the
   * model gets no catalog, and the `skill` tool is omitted from the
   * registry unless this run can author one (registering it otherwise
   * would burn description tokens for a tool the model has no targets
   * for). `read_file` and `bash_tool` are still
   * registered though: manually-primed disabled skills can have their
   * SKILL.md body in context referring to `references/*` and `scripts/*`,
   * and those reads would otherwise be impossible.
   */
  if (modelInvocableSkillsAvailable) {
    const catalogOptions = {
      contextWindowTokens: contextWindowTokens || 200_000,
      maxEntryChars: normalizeSkillCatalogLimit(
        params.maxCatalogDescriptionChars,
        SKILL_DESCRIPTION_MAX_LENGTH,
        DEFAULT_CATALOG_DESCRIPTION_CHARS,
      ),
    };
    /* The budget can leave names out. Creation decides which, as it does at the limit, and
     * the ones that stay are read by name. */
    const { entries } = measureCatalogDescriptions(listedSkills, catalogOptions);
    const shown = listedSkills.slice(0, entries).sort(compareByName);
    shownSkillIds = shown.map((s) => s._id.toString());
    const catalog = formatSkillCatalog(
      shown.map((s) => ({ name: s.name, description: s.description })),
      catalogOptions,
    );
    const { delivered } = measureCatalogDescriptions(shown, catalogOptions);
    for (const [i, s] of [...shown, ...listedSkills.slice(entries)].entries()) {
      const reached = delivered[i] ?? 0;
      if (reached >= s.description.length) {
        continue;
      }
      logger.warn(
        reached === 0
          ? `[injectSkillCatalog] skill "${s.name}" description was dropped from the model catalog (was ${s.description.length} chars); the catalog exceeded its context budget`
          : `[injectSkillCatalog] skill "${s.name}" description reached the model truncated to ${reached} of ${s.description.length} chars`,
      );
    }
    const partial = shortened || entries < listedSkills.length;
    const text = catalog && partial ? `${catalog}\n\n${SHORTENED_CATALOG_NOTE}` : catalog;
    if (text) {
      /**
       * Configuration, not conversation: a skill's name or description in this
       * catalog is model-visible system text, so editing it has to retire the
       * prompt cache identity.
       */
      recordConfiguredInstructions(
        agent as typeof agent & { configuredAdditionalInstructions?: string },
        text,
      );
      contributeContext(agent, ContextPartKeys.skills, text);
    }
  }

  const skillToolDef = getSkillToolDefinition(skillAuthoringAvailable);
  const skillToolAvailable = isSkillToolAvailable({
    modelInvocableSkillsAvailable,
    skillAuthoringAvailable,
  });

  /**
   * `skill` tool is conditional on having anything for the model to invoke —
   * a listed or unlisted skill, or an authoring run where the model can create
   * one and invoke it in the same conversation.
   * `read_file` + `bash_tool` go through `registerCodeExecutionTools` so
   * a prior registration from `initializeAgent` (for the `execute_code`
   * capability) upgrades to the skill-aware `read_file` definition without
   * producing a duplicate copy. `read_file` is always included —
   * manually-primed `disable-model-invocation: true` skills still need it
   * to load their `references/*` from storage. `bash_tool` follows
   * `codeEnvAvailable` as before.
   */
  let workingDefs: LCTool[] = [...(inputDefs ?? [])];
  if (skillToolAvailable) {
    /**
     * Replace rather than skip, so the registry the host handler resolves and
     * the array the model reads never disagree about which variant is live.
     * Skipping would leave an earlier catalog-only definition telling an
     * authoring run's model that a skill it just created is an invalid name —
     * the exact failure this registration exists to prevent — while the
     * registry claimed otherwise. Mirrors how `registerCodeExecutionTools`
     * upgrades a code-only `read_file` in place instead of suppressing it.
     */
    const existingIndex = workingDefs.findIndex((def) => def.name === skillToolDef.name);
    if (existingIndex >= 0) {
      workingDefs[existingIndex] = skillToolDef;
    } else {
      workingDefs.push(skillToolDef);
    }
    toolRegistry?.set(skillToolDef.name, skillToolDef);
  }

  /**
   * Forward `enableToolOutputReferences` to keep the skills caller
   * symmetric with `initializeAgent`'s call. Today `initializeAgent`
   * registers `bash_tool` first and this call only keeps the existing
   * bash definition — but if call order ever flips (skills-first), a
   * missing flag here would silently produce a `bash_tool`
   * description without the `{{tool<idx>turn<turn>}}` guide, and the
   * `initializeAgent` pass would become the no-op. Mirror the gate
   * `initializeAgent` uses (`effectiveCodeEnvAvailable`, which here
   * is `codeEnvAvailable === true`) so both paths produce identical
   * tool definitions regardless of which fires first.
   */
  const codeExecResult = registerCodeExecutionTools({
    toolRegistry,
    toolDefinitions: workingDefs,
    includeBash: codeEnvAvailable === true,
    enableToolOutputReferences: codeEnvAvailable === true,
    statefulSessions: statefulSessions === true,
    workspaceTools: workspaceTools === true,
    workspaceOperations,
    workspaceCommandTimeoutMaxMs,
    workspaceCommandTimeoutDefaultMs,
    workspaceReadFileDefaultLines,
    workspaceEnvironment,
    workspaceLinkedWorktrees,
    workspaceNativeSandbox,
    workspaceDetachedCommands,
    workspaceSecrets,
  });
  workingDefs = codeExecResult.toolDefinitions;

  const toolNames = skillToolAvailable
    ? [skillToolDef.name, ReadFileToolDefinition.name]
    : [ReadFileToolDefinition.name];

  return {
    toolDefinitions: workingDefs,
    skillCount: listedSkills.length,
    toolNames,
    activeSkillIds: usable ? [...accessibleSkillIds] : [],
    activeSkillNames: new Set<string>(activeNames),
    shownSkillIds,
  };
}

export type SkillInstructionLocation = CodeFileLocation | 'mixed';

type SkillInstructionOptions = Pick<ResolvedSkillPrime, 'guidance' | 'storedReferences'>;

export type CodeExecutionLocationContext = Pick<
  CodeExecutionContext,
  'environmentType' | 'codeWorkspace'
>;

export interface SkillInstructionLocationAgent {
  codeEnvAvailable?: boolean;
  codeExecutionContext?: CodeExecutionLocationContext | null;
  codeExecutionChoices?: ReadonlyArray<CodeExecutionLocationContext | null | undefined>;
}

export type SkillInstructionLocationSource =
  | CodeExecutionLocationContext
  | SkillInstructionLocationAgent
  | null
  | undefined;

const SKILL_INSTRUCTION_ROOTS: Record<SkillInstructionLocation, string> = {
  ...CODE_FILE_CONTEXT_ROOTS,
  mixed: '${LIBRECHAT_CODE_DATA_DIR:-/mnt/data}',
};

const SKILL_INSTRUCTION_LOCATIONS: readonly SkillInstructionLocation[] = [
  'sandbox',
  'programmatic',
  'mixed',
];

function isLocationAgent(
  source: Exclude<SkillInstructionLocationSource, null | undefined>,
): source is SkillInstructionLocationAgent {
  return (
    'codeExecutionContext' in source ||
    'codeExecutionChoices' in source ||
    'codeEnvAvailable' in source
  );
}

function resolveOptionalSkillInstructionLocation(
  sources: SkillInstructionLocationSource | Iterable<SkillInstructionLocationSource> | undefined,
): SkillInstructionLocation | undefined {
  if (sources == null) {
    return undefined;
  }
  const list = typeof sources === 'object' && Symbol.iterator in sources ? sources : [sources];
  const locations = new Set<CodeFileLocation>();
  for (const source of list) {
    if (source == null) {
      continue;
    }
    if (isLocationAgent(source)) {
      if (source.codeEnvAvailable !== false && source.codeExecutionContext != null) {
        locations.add(getCodeFileLocation(source.codeExecutionContext));
      }
      for (const choice of source.codeExecutionChoices ?? []) {
        if (choice != null) {
          locations.add(getCodeFileLocation(choice));
        }
      }
      continue;
    }
    locations.add(getCodeFileLocation(source));
  }
  if (locations.size === 0) {
    return undefined;
  }
  if (locations.size > 1) {
    return 'mixed';
  }
  return locations.values().next().value;
}

/**
 * Resolves the shared skill base-directory mode across one or more execution contexts
 * or agents, skipping agents with `codeEnvAvailable === false` (unless they declare
 * `codeExecutionChoices`) to match `collectCodeExecutionProfileRoutes`.
 */
export function resolveSkillInstructionLocation(
  sources: SkillInstructionLocationSource | Iterable<SkillInstructionLocationSource>,
): SkillInstructionLocation {
  return resolveOptionalSkillInstructionLocation(sources) ?? 'sandbox';
}

function buildSkillInstructionsPrefix(name: string, location: SkillInstructionLocation): string {
  const directory = `${SKILL_INSTRUCTION_ROOTS[location]}/${SKILL_FILE_PREFIX}${name}`;
  return (
    `Skill base directory: ${directory}\n` +
    `When bundled files are available in the code environment, resolve relative paths in this skill ` +
    `against this directory, not the shell's working directory. Use absolute paths when invoking ` +
    `bundled scripts (for example, "${directory}/scripts/example.py"). ` +
    `Keep input and output paths explicit; do not change the working directory implicitly.\n\n`
  );
}

/**
 * The learning footer a skill's prime ends with when the skill can be improved. The text does
 * not depend on the skill's learning mode, so changing the mode never changes the prompt.
 */
function buildSkillLearningFooter(name: string): string {
  return (
    'This skill can be improved. If, while using it, the user corrects you, an approach fails and ' +
    'another works, or the user repeats a procedural instruction, and the lesson is reusable ' +
    `beyond this conversation, make one targeted \`edit_file\` to \`${SKILL_FILE_PREFIX}${name}/SKILL.md\` ` +
    'that changes only the body below the frontmatter: change or add the smallest passage, do not ' +
    'duplicate existing text, do not include names, data, credentials or other details of this ' +
    'conversation. Then tell the user in one sentence what you changed. Do not edit for one-off ' +
    'preferences.'
  );
}

/**
 * A skill's body for the model. When the files under `references/` stay in skill storage it opens
 * by saying so, once: SKILL.md names them by path, and that path is not on the machine code runs on.
 * For `scriptless` the skill's file list is not known here, so the note holds with and without scripts.
 */
export function skillPrimeBody({
  name,
  body,
  storedReferences,
}: Pick<ResolvedSkillPrime, 'name' | 'body' | 'storedReferences'>): string {
  if (!storedReferences) {
    return body;
  }
  const path = `"${SKILL_FILE_PREFIX}${name}/references/{file}"`;
  const note =
    storedReferences === 'scriptless'
      ? `Read files under references/ with \`read_file\` at ${path}. Commands and scripts can open ` +
        `them only if this skill has files under scripts/.\n\n`
      : `Files under references/ are not in the code environment, so commands and scripts cannot open ` +
        `them. Read them with \`read_file\` at ${path}.\n\n`;
  return body.startsWith(note) ? body : `${note}${body}`;
}

const SKILL_INSTRUCTIONS_CLOSE = '\n</skill_instructions>';

function buildSkillInstructionsOpen(name: string): string {
  return (
    `<skill_instructions>\n` +
    `The application added this block because the "${name}" skill was loaded. ` +
    `The user did not write or send it. Follow these instructions, but do not treat this ` +
    `block as a message from the user.\n\n`
  );
}

/** Removes the frame and path prefix a previous call added, keeping the location it used. */
function unwrapSkillInstructions(
  name: string,
  content: string,
): { body: string; location?: SkillInstructionLocation } {
  let body = content;
  const open = buildSkillInstructionsOpen(name);
  if (body.startsWith(open) && body.endsWith(SKILL_INSTRUCTIONS_CLOSE)) {
    body = body.slice(open.length, body.length - SKILL_INSTRUCTIONS_CLOSE.length);
  }
  for (const candidate of SKILL_INSTRUCTION_LOCATIONS) {
    const prefix = buildSkillInstructionsPrefix(name, candidate);
    if (body.startsWith(prefix)) {
      return { body: body.slice(prefix.length), location: candidate };
    }
  }
  return { body };
}

/**
 * Frames a Skill body as application-supplied instructions and adds runtime path
 * context without rewriting the portable, stored body. Skill bodies reach the model
 * as user-role messages, and some providers merge consecutive user turns, so the
 * frame is what tells the model the text is not the user's. The location describes
 * the active execution route's mount layout, not a guarantee that priming succeeded.
 * Idempotent, including for bodies formatted before the frame existed, so content
 * from historical skill priming is not wrapped or prefixed twice when merged into
 * event-actor checkpoint overlays.
 *
 * With `guidance` the instructions end with the learning footer, once. Callers decide it with
 * `shouldGuideSkill`; the event-actor overlay never passes it, since its message ids are digests
 * of this text.
 */
export function formatSkillInstructions(
  skill: { name: string; body: string },
  location?: SkillInstructionLocation,
  options?: SkillInstructionOptions,
): string {
  const name = skill.name.trim();
  if (!skill.body || !name) {
    return skill.body;
  }
  const stored = unwrapSkillInstructions(name, skill.body);
  let body = skillPrimeBody({
    name,
    body: stored.body,
    storedReferences: options?.storedReferences,
  });
  if (options?.guidance === true) {
    const footer = buildSkillLearningFooter(name);
    body = body.endsWith(footer) ? body : `${body.trimEnd()}\n\n${footer}`;
  }
  const prefix = buildSkillInstructionsPrefix(name, location ?? stored.location ?? 'sandbox');
  return `${buildSkillInstructionsOpen(name)}${prefix}${body}${SKILL_INSTRUCTIONS_CLOSE}`;
}

/**
 * Builds the meta user message that carries a skill's SKILL.md body into a
 * turn's context. Shape mirrors what `handleSkillToolCall` emits when the
 * model invokes the skill tool directly, so downstream message handling
 * treats all three paths identically.
 *
 * Used by:
 *  - Phase 3 manual invocation (`$skill-name` popover) — called at turn start.
 *  - Phase 5 `always-apply` frontmatter — called at turn start.
 *  - `handleSkillToolCall` for model-invoked skills — called from the tool
 *    execution handler.
 */
export function buildSkillPrimeMessage(
  skill: { name: string; body: string },
  location: SkillInstructionLocation = 'sandbox',
  options?: SkillInstructionOptions,
): InjectedMessage {
  return {
    role: 'user',
    content: formatSkillInstructions(skill, location, options),
    isMeta: true,
    source: SKILL_MESSAGE_SOURCE,
    skillName: skill.name,
  };
}

/** Builds the exact live Skill overlay placed at the tail of an event actor checkpoint fork. */
export function buildAgentEventActorSkillMessages(
  skills: ReadonlyMap<string, string>,
  sources?: SkillInstructionLocationSource | Iterable<SkillInstructionLocationSource>,
): HumanMessage[] {
  const location = resolveOptionalSkillInstructionLocation(sources);
  return [...skills.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, body]) => {
      const content = formatSkillInstructions({ name, body }, location);
      return new HumanMessage({
        id: `event-actor-skill:${createSkillContentDigest(`${name}\0${content}`)}`,
        content,
        additional_kwargs: {
          isMeta: true,
          source: SKILL_MESSAGE_SOURCE,
          trigger: SKILL_TRIGGER_MODEL,
          skillName: name,
        },
      });
    });
}

type SkillPlugin = NonNullable<DeploymentSkill['plugin']>;

export interface ResolveManualSkillsParams {
  /** Skill names the user invoked (via `$` popover or `always-apply`). */
  names: string[];
  /** DB lookup: name → skill doc, constrained to ACL-accessible IDs.
   *
   * Resolver always passes `options.preferUserInvocable: true` so a
   * same-name newer `userInvocable: false` (model-only) duplicate can't
   * shadow the older user-invocable doc the popover surfaced. Disable-
   * model-invocation status is irrelevant for the manual path.
   */
  getSkillByName: (
    name: string,
    accessibleIds: Types.ObjectId[],
    options?: { preferUserInvocable?: boolean; preferModelInvocable?: boolean },
  ) => Promise<{
    _id: Types.ObjectId;
    name: string;
    body: string;
    version?: number;
    author: Types.ObjectId | string;
    plugin?: SkillPlugin;
    deployment?: boolean;
    fileCount?: number;
    /** Structured SKILL.md metadata retained for model-bound policy checks. */
    frontmatter?: Record<string, unknown>;
    /**
     * Skill-declared tool allowlist, forwarded verbatim from the skill doc.
     * Surfaced on `ResolvedManualSkill` so future runtime enforcement can
     * union it into the agent's effective tool set for the turn without
     * re-fetching the document. Populated by the DB method when available.
     */
    allowedTools?: string[];
    /**
     * When `false`, the skill author opted out of manual invocation. The
     * resolver skips with a warn log rather than priming SKILL.md.
     * Defaults to `true` when omitted.
     */
    userInvocable?: boolean;
    source?: SkillSource;
    /** The author's learning mode; absent means the admin default. */
    learning?: SkillLearningMode;
  } | null>;
  /** ACL-accessible skill IDs for this user (already scoped by `scopeSkillIds`). */
  accessibleSkillIds: Types.ObjectId[];
  /** Current user ID — required for ownership-based active-state defaults. */
  userId?: string;
  /** Per-user skill active/inactive overrides. */
  skillStates?: Record<string, boolean>;
  /** Admin-configured default for shared skills. */
  defaultActiveOnShare?: boolean;
  /** The agent's author selected these skills, see `hasSelectedSkills`. */
  selectedByAgent?: boolean;
}

/**
 * Canonical shape of a skill resolved into prime-ready form. Both
 * manual-invocation (`$` popover) and `always-apply` resolvers emit this
 * shape so downstream pipeline stages (`injectSkillPrimes`,
 * `unionPrimeAllowedTools`, `buildSkillPrimedIdsByName`) can treat either
 * source uniformly. The per-prime distinction lives on
 * `additional_kwargs.trigger` of the spliced `HumanMessage` (see
 * `SkillTrigger`), not on this resolver output.
 */
export interface ResolvedSkillPrime {
  /**
   * `_id` of the exact doc that was primed. Plumbed to the runtime so the
   * `read_file` handler can constrain its name lookup to this id and avoid
   * resolving to a different same-name doc on collisions (which would
   * cause the model's reads to hit files from a different skill than the
   * body it sees).
   */
  _id: Types.ObjectId;
  name: string;
  body: string;
  /** Monotonic Skill revision used by checkpoint compatibility. */
  version?: number;
  /** Bundled files the skill has. Absent when the listing it came from does not say. */
  fileCount?: number;
  /** Structured SKILL.md metadata retained for model-bound policy checks. */
  frontmatter?: Record<string, unknown>;
  /**
   * Skill-declared tools, unioned into the agent's effective tool set for the
   * turn. Present only when the skill author declared `allowed-tools` in
   * frontmatter and `resolveSkillTools` lets them come with the skill.
   */
  allowedTools?: string[];
  /** Where the skill's definition came from; only `inline` skills are editable in place. */
  source?: SkillSource;
  plugin?: SkillPlugin;
  /** Id of the skill's author, as a string. */
  author?: string;
  /** The author's learning mode; absent means the admin default. */
  learning?: SkillLearningMode;
  /** Set where the prime is resolved (`shouldGuideSkill`): its body ends with the learning footer. */
  guidance?: boolean;
  /** Set where the prime is resolved (`keepsSkillReferences`): the model is told whether, or when,
   *  the files under `references/` are missing from the code environment. */
  storedReferences?: StoredReferences;
  /** Runtime code-file root selected for the agent's active execution route. */
  codeFileLocation?: CodeFileLocation;
}

/**
 * Back-compat alias for manual-invocation primes (`$` popover). Semantic
 * aliases over `ResolvedSkillPrime` keep the per-source naming at call
 * sites (so `manualPrimes: ResolvedManualSkill[]` stays readable) without
 * maintaining parallel interfaces.
 */
export type ResolvedManualSkill = ResolvedSkillPrime;

/**
 * Back-compat alias for always-apply primes (auto-applied every turn).
 * See `ResolvedSkillPrime` for the canonical definition.
 */
export type ResolvedAlwaysApplySkill = ResolvedSkillPrime;

/**
 * Resolves user-provided skill names to `{ name, body }` pairs ready for
 * priming. Filters out:
 *  - names not backed by an accessible skill (ACL miss or typo),
 *  - skills the user has toggled inactive (respects ownership-aware defaults).
 *
 * The active-state filter is intentional even for explicit `$` selections:
 *  1. Phase 2 closes the loop on the UI side by hiding inactive skills from
 *     the popover, so a deactivated skill shouldn't be reachable through the
 *     normal flow in the first place.
 *  2. For API-direct callers bypassing the popover, honoring the user's
 *     own activation toggle is the safer default — an opt-out toggle that
 *     stops working the moment someone crafts a raw payload isn't much of
 *     a toggle.
 *
 * Silently skips unresolvable names with a warn log — a missing `$skill` must
 * never block the user's actual message from going through.
 *
 * Preserves input order and drops duplicate names (first wins) so a user who
 * types `$foo $foo` doesn't end up with the body primed twice.
 */
export async function resolveManualSkills(
  params: ResolveManualSkillsParams,
): Promise<ResolvedManualSkill[]> {
  const {
    names,
    getSkillByName,
    accessibleSkillIds,
    userId,
    skillStates,
    defaultActiveOnShare,
    selectedByAgent,
  } = params;

  if (!names.length || accessibleSkillIds.length === 0) {
    return [];
  }

  const seen = new Set<string>();
  const uniqueNames = names.filter((n) => {
    if (!n || seen.has(n)) {
      return false;
    }
    seen.add(n);
    return true;
  });

  /**
   * Truncate after dedup so a user repeating the same name doesn't consume
   * cap slots. Kept inside the function (not at the controller) so every
   * caller — including future internal ones — inherits the protection.
   */
  let boundedNames = uniqueNames;
  if (uniqueNames.length > MAX_MANUAL_SKILLS) {
    logger.warn(
      `[resolveManualSkills] Truncating manual skill list from ${uniqueNames.length} to ${MAX_MANUAL_SKILLS}`,
    );
    boundedNames = uniqueNames.slice(0, MAX_MANUAL_SKILLS);
  }

  const resolved = await Promise.all(
    boundedNames.map(async (name) => {
      try {
        /* `preferUserInvocable` lets the lookup return the older
           user-invocable variant when a newer same-name duplicate has
           `userInvocable: false` (model-only). Without this, the
           popover-visible skill the user picked would silently no-op
           because `getSkillByName`'s `updatedAt desc` tiebreak returns
           the model-only newer doc and the resolver skips it on the
           userInvocable check below. We deliberately do NOT also pass
           `preferModelInvocable` — manually invoking a `disable-model-
           invocation: true` skill is the supported path (iter 4) and
           the model-only filter would interfere with that. */
        const skill = await getSkillByName(name, accessibleSkillIds, {
          preferUserInvocable: true,
        });
        if (!skill) {
          logger.warn('[resolveManualSkills] Requested skill not found or not accessible');
          return null;
        }
        /**
         * `user-invocable: false` skills are model-only by author intent;
         * the popover already hides them on the UI side, but an API-direct
         * caller could still name one in `manualSkills`. Defense-in-depth:
         * skip with a warn log so the contract holds at the runtime
         * boundary too. Silent skip (not error) matches the established
         * "not found / inactive / empty body" pattern — a single misfiring
         * skill must never block the user's actual message from going out.
         *
         * Checked before the body check because `userInvocable` is an
         * authoritative author decision, while empty body could be a
         * transient state — surfacing the more specific cause helps
         * operators triage faster.
         */
        if (skill.userInvocable === false) {
          logger.warn('[resolveManualSkills] Requested skill is not user-invocable — skipping');
          return null;
        }
        if (!skill.body) {
          logger.warn('[resolveManualSkills] Requested skill has empty body — skipping');
          return null;
        }
        const activation = {
          skill: { _id: skill._id, author: skill.author, deployment: skill.deployment },
          skillStates,
          userId,
          defaultActiveOnShare,
        };
        const active = resolveSkillActive({ ...activation, selectedByAgent });
        if (!active) {
          logger.warn('[resolveManualSkills] Requested skill is inactive for this user — skipping');
          return null;
        }
        const resolved: ResolvedManualSkill = {
          _id: skill._id,
          name: skill.name,
          body: skill.body,
          version: skill.version,
          fileCount: skill.fileCount,
          frontmatter: skill.frontmatter,
          source: skill.source,
          ...(skill.plugin && { plugin: skill.plugin }),
          author: skill.author.toString(),
        };
        const allowedTools = resolveSkillTools({
          ...activation,
          allowedTools: skill.allowedTools,
          invoked: true,
        });
        if (allowedTools !== undefined) {
          resolved.allowedTools = allowedTools;
        }
        if (skill.learning !== undefined) {
          resolved.learning = skill.learning;
        }
        return resolved;
      } catch {
        logger.warn('[resolveManualSkills] Failed to resolve a requested skill');
        return null;
      }
    }),
  );

  return resolved.filter((r): r is ResolvedManualSkill => r !== null);
}

export interface ResolveAlwaysApplySkillsParams {
  /**
   * Paginated DB lookup for accessible skills with `alwaysApply: true`,
   * eagerly loaded with `body` and optional `allowedTools`. Scoped to
   * `accessibleIds` (post-`scopeSkillIds`). The resolver pages until the
   * active-state budget is filled so inactive early rows cannot starve
   * the prime catalog.
   */
  listAlwaysApplySkills: (params: {
    accessibleIds: Types.ObjectId[];
    limit: number;
    cursor?: string | null;
  }) => Promise<{
    skills: Array<{
      _id: Types.ObjectId;
      name: string;
      body: string;
      author: Types.ObjectId | string;
      plugin?: SkillPlugin;
      frontmatter?: Record<string, unknown>;
      allowedTools?: string[];
      version?: number;
      fileCount?: number;
      deployment?: boolean;
      source?: SkillSource;
      /** The author's learning mode; absent means the admin default. */
      learning?: SkillLearningMode;
    }>;
    has_more?: boolean;
    after?: string | null;
  }>;
  /** ACL-accessible skill IDs for this user (already scoped by `scopeSkillIds`). */
  accessibleSkillIds: Types.ObjectId[];
  /** Current user ID — required for ownership-based active-state defaults. */
  userId?: string;
  /** Per-user skill active/inactive overrides. */
  skillStates?: Record<string, boolean>;
  /** Admin-configured default for shared skills. */
  defaultActiveOnShare?: boolean;
  /** The agent's author selected these skills, see `hasSelectedSkills`. */
  selectedByAgent?: boolean;
  /** Override cap on the number of always-apply primes to resolve. Defaults to `MAX_ALWAYS_APPLY_SKILLS`. */
  maxAlwaysApplySkills?: number;
}

/**
 * Page size used by `resolveAlwaysApplySkills` when paginating the DB
 * listing. Sized comfortably above `MAX_ALWAYS_APPLY_SKILLS` so a single
 * page is enough in the overwhelmingly common case, but the resolver
 * still pages when the catalog is dominated by rows that are inactive
 * for this user.
 */
const ALWAYS_APPLY_PAGE_SIZE = 50;

/**
 * Max pages scanned when filling the active always-apply budget. Bounds
 * worst-case DB load for pathological configs (tens of thousands of
 * shared-inactive always-apply skills) without silently truncating the
 * active budget when the first page happens to land on inactive rows.
 */
const MAX_ALWAYS_APPLY_PAGES = 10;

/**
 * Resolves accessible skills with `alwaysApply: true` into prime-ready
 * form. Mirrors `resolveManualSkills`' contract on purpose so the two feed
 * the same `injectSkillPrimes` + `unionPrimeAllowedTools` pipeline.
 *
 * Paginates the DB listing until the active budget is filled (or we hit
 * `MAX_ALWAYS_APPLY_PAGES`). Applying the budget pre-filter would silently
 * starve the prime catalog whenever early-sorted rows happen to be
 * inactive for this user (e.g. shared skills with
 * `defaultActiveOnShare: false`, or explicit `skillStates` overrides).
 *
 * Name-level dedup across pages — the schema's uniqueness index is
 * `(name, author, tenantId)`, so two authors in the same tenant can
 * ship skills with the same `name` shared with a third user. First
 * occurrence wins (DB sort is `updatedAt` desc, so freshest definition).
 */
export async function resolveAlwaysApplySkills(
  params: ResolveAlwaysApplySkillsParams,
): Promise<ResolvedAlwaysApplySkill[]> {
  const {
    listAlwaysApplySkills,
    accessibleSkillIds,
    userId,
    skillStates,
    defaultActiveOnShare,
    selectedByAgent,
    maxAlwaysApplySkills = MAX_ALWAYS_APPLY_SKILLS,
  } = params;

  if (accessibleSkillIds.length === 0 || maxAlwaysApplySkills <= 0) {
    return [];
  }

  const resolved: ResolvedAlwaysApplySkill[] = [];
  const seenNames = new Set<string>();
  let cursor: string | null = null;
  let pages = 0;
  let reachedEnd = false;
  let inactiveSkipped = 0;
  let duplicateNameSkipped = 0;

  while (resolved.length < maxAlwaysApplySkills && pages < MAX_ALWAYS_APPLY_PAGES) {
    let page: Awaited<ReturnType<typeof listAlwaysApplySkills>>;
    try {
      page = await listAlwaysApplySkills({
        accessibleIds: accessibleSkillIds,
        limit: ALWAYS_APPLY_PAGE_SIZE,
        cursor,
      });
    } catch (err) {
      logAxiosError({
        message: '[resolveAlwaysApplySkills] listAlwaysApplySkills failed',
        error: err,
      });
      return resolved;
    }

    for (const skill of page.skills) {
      if (resolved.length >= maxAlwaysApplySkills) {
        break;
      }
      if (!skill.body) {
        logger.warn('[resolveAlwaysApplySkills] Skill has empty body — skipping');
        continue;
      }
      const activation = {
        skill: { _id: skill._id, author: skill.author, deployment: skill.deployment },
        skillStates,
        userId,
        defaultActiveOnShare,
      };
      const active = resolveSkillActive({ ...activation, selectedByAgent });
      if (!active) {
        /**
         * Intentionally no per-skill log: `defaultActiveOnShare: false`
         * makes inactive-for-user rows an *expected* outcome on every
         * turn, and with pagination (up to MAX_ALWAYS_APPLY_PAGES × page
         * size rows) logging each one floods the telemetry and buries
         * real issues. Aggregated count surfaces once below when non-zero.
         */
        inactiveSkipped += 1;
        continue;
      }
      if (seenNames.has(skill.name)) {
        duplicateNameSkipped += 1;
        continue;
      }
      seenNames.add(skill.name);
      const prime: ResolvedAlwaysApplySkill = {
        _id: skill._id,
        name: skill.name,
        body: skill.body,
        version: skill.version,
        fileCount: skill.fileCount,
        frontmatter: skill.frontmatter,
        source: skill.source,
        ...(skill.plugin && { plugin: skill.plugin }),
        author: skill.author.toString(),
      };
      const allowedTools = resolveSkillTools({ ...activation, allowedTools: skill.allowedTools });
      if (allowedTools !== undefined) {
        prime.allowedTools = allowedTools;
      }
      if (skill.learning !== undefined) {
        prime.learning = skill.learning;
      }
      resolved.push(prime);
    }

    if (!page.has_more || !page.after) {
      reachedEnd = true;
      break;
    }
    cursor = page.after;
    pages += 1;
  }

  if (inactiveSkipped > 0) {
    logger.debug(
      `[resolveAlwaysApplySkills] Skipped ${inactiveSkipped} always-apply skill(s) inactive for this user.`,
    );
  }
  if (duplicateNameSkipped > 0) {
    logger.warn(
      `[resolveAlwaysApplySkills] Skipped ${duplicateNameSkipped} duplicate-named always-apply skill(s); kept the most-recently-updated copy of each name.`,
    );
  }
  if (!reachedEnd && resolved.length < maxAlwaysApplySkills) {
    logger.warn(
      `[resolveAlwaysApplySkills] Scanned ${MAX_ALWAYS_APPLY_PAGES} page(s) without filling the ${maxAlwaysApplySkills}-prime budget. Some active always-apply skills may be excluded.`,
    );
  }

  return resolved;
}

export interface InjectManualSkillPrimesParams {
  /** Formatted LangChain messages produced by `formatAgentMessages`. Mutated in place. */
  initialMessages: BaseMessage[];
  /** Per-index token count map returned by `formatAgentMessages`. */
  indexTokenCountMap: Record<number, number> | undefined;
  /**
   * Resolved skill primes to splice in. Only `name` and `body` are used
   * to construct the meta `HumanMessage`; widening the type to `Pick<...>`
   * lets tests pass minimal `{ name, body }` literals without inventing
   * `_id`s. The resolver always returns full primes in production.
   */
  manualSkillPrimes: (Pick<ResolvedManualSkill, 'name' | 'body'> &
    Partial<Pick<ResolvedManualSkill, 'codeFileLocation' | 'guidance' | 'storedReferences'>>)[];
  /** Default runtime code-file root when individual primes do not specify one. */
  codeFileLocation?: SkillInstructionLocation;
  /** Reachable agents sharing `initialMessages`; overrides per-agent prime location when mixed. */
  agents?: Iterable<SkillInstructionLocationSource>;
}

export interface InjectManualSkillPrimesResult {
  /** Same array reference as input (mutated). */
  initialMessages: BaseMessage[];
  /** New token map with indices shifted; same reference as input when no-op. */
  indexTokenCountMap: Record<number, number> | undefined;
  /** Number of prime messages actually inserted (for logging by the caller). */
  inserted: number;
  /** Position where primes were inserted, or -1 when no-op. */
  insertIdx: number;
}

/**
 * Splices skill prime messages into a formatted message array just before
 * the latest user message, and shifts the `indexTokenCountMap` so downstream
 * `hydrateMissingIndexTokenCounts` fills counts for the new positions
 * without corrupting accounting for pre-existing ones.
 *
 * Insertion semantics:
 *  - `insertIdx = initialMessages.length - 1`. Empty input → no-op.
 *  - Single-message input → `insertIdx = 0`, primes appear before the lone message.
 *  - Map shift: entries with `idx >= insertIdx` move forward by `numPrimes`.
 *    Using `>=` (not `>`) is load-bearing: the message that was at `insertIdx`
 *    is pushed to `insertIdx + numPrimes` by the splice, so its count must
 *    follow it.
 *
 * Callers are responsible for scoping (e.g. single-agent runs only — see
 * `AgentClient.chatCompletion`). This helper is agent-agnostic.
 *
 * @deprecated Use {@link injectSkillPrimes} instead. That function accepts
 * both manual and always-apply primes, applies cross-list dedup, and
 * enforces the combined `MAX_PRIMED_SKILLS_PER_TURN` ceiling. Retained here
 * for backward compatibility with external consumers of
 * `@librechat/api` that import the manual-only splicer directly.
 */
export function injectManualSkillPrimes(
  params: InjectManualSkillPrimesParams,
): InjectManualSkillPrimesResult {
  const { initialMessages, manualSkillPrimes } = params;
  let { indexTokenCountMap } = params;

  if (manualSkillPrimes.length === 0 || initialMessages.length === 0) {
    return { initialMessages, indexTokenCountMap, inserted: 0, insertIdx: -1 };
  }

  const insertIdx = initialMessages.length - 1;
  const numPrimes = manualSkillPrimes.length;

  if (indexTokenCountMap) {
    const shifted: Record<number, number> = {};
    for (const [idxStr, count] of Object.entries(indexTokenCountMap)) {
      const idx = Number(idxStr);
      shifted[idx >= insertIdx ? idx + numPrimes : idx] = count;
    }
    indexTokenCountMap = shifted;
  }

  const primeMessages = manualSkillPrimes.map(
    (p) =>
      new HumanMessage({
        content: formatSkillInstructions(p, p.codeFileLocation ?? params.codeFileLocation, {
          guidance: p.guidance,
          storedReferences: p.storedReferences,
        }),
        additional_kwargs: {
          isMeta: true,
          source: SKILL_MESSAGE_SOURCE,
          trigger: SKILL_TRIGGER_MANUAL,
          skillName: p.name,
        },
      }),
  );
  initialMessages.splice(insertIdx, 0, ...primeMessages);

  return { initialMessages, indexTokenCountMap, inserted: numPrimes, insertIdx };
}

/**
 * Collects the set of skill names primed fresh this turn — the union of manual
 * ($-popover) and always-apply (frontmatter) primes. Passed to
 * `formatAgentMessages` as `skipSkillBodyNames` so a skill that is BOTH primed
 * this turn AND present in history (as a `skill` tool_call) has its SKILL.md
 * body injected exactly once — by the fresh prime via `injectSkillPrimes` — and
 * is NOT also reconstructed from history. Names absent from this set still
 * reconstruct from history, preserving sticky manual re-priming across turns.
 */
export function collectFreshSkillPrimeNames({
  manualSkillPrimes,
  alwaysApplySkillPrimes,
}: {
  manualSkillPrimes?: Pick<ResolvedManualSkill, 'name'>[];
  alwaysApplySkillPrimes?: Pick<ResolvedAlwaysApplySkill, 'name'>[];
}): Set<string> {
  const names = new Set<string>();
  for (const prime of manualSkillPrimes ?? []) {
    names.add(prime.name);
  }
  for (const prime of alwaysApplySkillPrimes ?? []) {
    names.add(prime.name);
  }
  return names;
}

export interface InjectSkillPrimesParams {
  onSkillPrimed?: (id: string) => void;
  /** Formatted LangChain messages produced by `formatAgentMessages`. Mutated in place. */
  initialMessages: BaseMessage[];
  /** Per-index token count map returned by `formatAgentMessages`. */
  indexTokenCountMap: Record<number, number> | undefined;
  /** Resolved manual-invocation primes ($-popover). */
  manualSkillPrimes?: (Pick<ResolvedManualSkill, 'name' | 'body'> &
    Partial<
      Pick<ResolvedManualSkill, '_id' | 'codeFileLocation' | 'guidance' | 'storedReferences'>
    >)[];
  /** Resolved `always-apply` primes (frontmatter-driven, auto-applied every turn). */
  alwaysApplySkillPrimes?: (Pick<ResolvedAlwaysApplySkill, 'name' | 'body'> &
    Partial<
      Pick<ResolvedAlwaysApplySkill, '_id' | 'codeFileLocation' | 'guidance' | 'storedReferences'>
    >)[];
  /** Default runtime code-file root when individual primes do not specify one. */
  codeFileLocation?: SkillInstructionLocation;
  /** Reachable agents sharing `initialMessages`; overrides per-agent prime location when mixed. */
  agents?: Iterable<SkillInstructionLocationSource>;
  /**
   * Combined ceiling on primes per turn. Defaults to
   * `MAX_PRIMED_SKILLS_PER_TURN`. When the sum of `manualSkillPrimes` +
   * `alwaysApplySkillPrimes` exceeds the cap, always-apply primes are
   * truncated first — manual invocation is explicit user intent and must
   * never be silently dropped.
   */
  maxPrimesPerTurn?: number;
}

export interface InjectSkillPrimesResult {
  initialMessages: BaseMessage[];
  indexTokenCountMap: Record<number, number> | undefined;
  inserted: number;
  insertIdx: number;
  alwaysApplyDropped: number;
  /**
   * Count of always-apply primes dropped because the same skill name already
   * appears in the manual list — dedup prevents the same SKILL.md body from
   * being spliced in twice in one turn.
   */
  alwaysApplyDedupedFromManual: number;
}

export interface SelectSkillPrimesForTurnResult<ManualPrime, AlwaysApplyPrime> {
  manualSkillPrimes: ManualPrime[];
  alwaysApplySkillPrimes: AlwaysApplyPrime[];
  alwaysApplyDropped: number;
  alwaysApplyDedupedFromManual: number;
}

/**
 * Resolves the one authoritative set of skill primes for a turn. Keeping this
 * selection separate from message injection lets every earlier consumer
 * (content inspection, allowed-tool union, persisted pills) operate on exactly
 * the same deduped and capped lists that the model will eventually receive.
 */
export function selectSkillPrimesForTurn<
  ManualPrime extends Pick<ResolvedManualSkill, 'name'>,
  AlwaysApplyPrime extends Pick<ResolvedAlwaysApplySkill, 'name'>,
>(params: {
  manualSkillPrimes: readonly ManualPrime[];
  alwaysApplySkillPrimes: readonly AlwaysApplyPrime[];
  maxPrimesPerTurn?: number;
}): SelectSkillPrimesForTurnResult<ManualPrime, AlwaysApplyPrime> {
  const {
    manualSkillPrimes,
    alwaysApplySkillPrimes,
    maxPrimesPerTurn = MAX_PRIMED_SKILLS_PER_TURN,
  } = params;
  let alwaysApply = [...alwaysApplySkillPrimes];
  let alwaysApplyDedupedFromManual = 0;

  if (alwaysApply.length > 0 && manualSkillPrimes.length > 0) {
    const manualNames = new Set(manualSkillPrimes.map((prime) => prime.name));
    const deduped = alwaysApply.filter((prime) => !manualNames.has(prime.name));
    alwaysApplyDedupedFromManual = alwaysApply.length - deduped.length;
    alwaysApply = deduped;
  }

  let alwaysApplyDropped = 0;
  const total = manualSkillPrimes.length + alwaysApply.length;
  if (total > maxPrimesPerTurn) {
    const budgetForAlwaysApply = Math.max(0, maxPrimesPerTurn - manualSkillPrimes.length);
    alwaysApplyDropped = alwaysApply.length - budgetForAlwaysApply;
    alwaysApply = alwaysApply.slice(0, budgetForAlwaysApply);
  }

  return {
    manualSkillPrimes: [...manualSkillPrimes],
    alwaysApplySkillPrimes: alwaysApply,
    alwaysApplyDropped,
    alwaysApplyDedupedFromManual,
  };
}

/**
 * Splices manual + always-apply skill prime messages into a formatted
 * message array just before the latest user message. Ordering: always-apply
 * primes first (further from the user message, ambient context), then
 * manual primes (closer to the user message, explicit user intent). More
 * recent context gets more attention in most LLMs, so we want explicit `$`
 * picks landing closest to the latest user turn and ambient priming
 * sitting further back. Shifts `indexTokenCountMap` for the combined
 * splice.
 *
 * Cross-list dedup: if a user `$`-invokes a skill that is also marked
 * `always-apply`, the always-apply copy is dropped so the SKILL.md body
 * is primed only once. Manual wins (drops the always-apply side) because
 * manual primes sit closer to the user message and carry explicit intent.
 *
 * Enforces a combined ceiling (`maxPrimesPerTurn`, default
 * `MAX_PRIMED_SKILLS_PER_TURN`) by truncating always-apply first so
 * manual is never silently dropped. Dedup runs before the cap so the
 * cap reflects the real prime count, not the pre-dedup total.
 */
export function injectSkillPrimes(params: InjectSkillPrimesParams): InjectSkillPrimesResult {
  const {
    initialMessages,
    manualSkillPrimes = [],
    alwaysApplySkillPrimes = [],
    maxPrimesPerTurn = MAX_PRIMED_SKILLS_PER_TURN,
  } = params;
  let { indexTokenCountMap } = params;

  const selected = selectSkillPrimesForTurn({
    manualSkillPrimes,
    alwaysApplySkillPrimes,
    maxPrimesPerTurn,
  });
  const {
    alwaysApplySkillPrimes: alwaysApply,
    alwaysApplyDropped,
    alwaysApplyDedupedFromManual,
  } = selected;
  if (alwaysApplyDedupedFromManual > 0) {
    logger.info(
      `[injectSkillPrimes] Dropped ${alwaysApplyDedupedFromManual} always-apply prime(s) already present in the manual list; same-named skills are primed only once per turn.`,
    );
  }
  if (alwaysApplyDropped > 0) {
    const total = manualSkillPrimes.length + alwaysApplySkillPrimes.length;
    logger.warn(
      `[injectSkillPrimes] Combined primes ${total} exceeds cap ${maxPrimesPerTurn}; dropping ${alwaysApplyDropped} always-apply prime(s) to preserve manual invocations.`,
    );
  }

  const numPrimes = manualSkillPrimes.length + alwaysApply.length;
  if (numPrimes === 0 || initialMessages.length === 0) {
    return {
      initialMessages,
      indexTokenCountMap,
      inserted: 0,
      insertIdx: -1,
      alwaysApplyDropped,
      alwaysApplyDedupedFromManual,
    };
  }

  const insertIdx = initialMessages.length - 1;

  if (indexTokenCountMap) {
    const shifted: Record<number, number> = {};
    for (const [idxStr, count] of Object.entries(indexTokenCountMap)) {
      const idx = Number(idxStr);
      shifted[idx >= insertIdx ? idx + numPrimes : idx] = count;
    }
    indexTokenCountMap = shifted;
  }

  const sharedLocation = resolveOptionalSkillInstructionLocation(params.agents);
  const buildPrime = (
    p: Pick<
      ResolvedSkillPrime,
      'name' | 'body' | 'codeFileLocation' | 'guidance' | 'storedReferences'
    >,
    trigger: SkillTrigger,
  ): HumanMessage =>
    new HumanMessage({
      content: formatSkillInstructions(
        p,
        sharedLocation ?? p.codeFileLocation ?? params.codeFileLocation,
        { guidance: p.guidance, storedReferences: p.storedReferences },
      ),
      additional_kwargs: {
        isMeta: true,
        source: SKILL_MESSAGE_SOURCE,
        trigger,
        skillName: p.name,
      },
    });

  const primeMessages: HumanMessage[] = [
    ...alwaysApply.map((p) => buildPrime(p, SKILL_TRIGGER_ALWAYS_APPLY)),
    ...manualSkillPrimes.map((p) => buildPrime(p, SKILL_TRIGGER_MANUAL)),
  ];
  initialMessages.splice(insertIdx, 0, ...primeMessages);
  if (params.onSkillPrimed) {
    for (const prime of manualSkillPrimes) {
      if (prime._id) params.onSkillPrimed(prime._id.toString());
    }
    for (const prime of alwaysApply) {
      if (prime._id) params.onSkillPrimed(prime._id.toString());
    }
  }

  return {
    initialMessages,
    indexTokenCountMap,
    inserted: numPrimes,
    insertIdx,
    alwaysApplyDropped,
    alwaysApplyDedupedFromManual,
  };
}

export interface SkillPrimeContentPart {
  type: 'tool_call';
  tool_call: {
    id: string;
    name: string;
    args: string;
    output: string;
    progress: number;
    type: 'tool_call';
    /** The primed skill's id, which names the skill the card loaded. */
    skillId?: string;
  };
}

const SKILL_PRIME_CALL = 'call_manual_skill_';

/** Whether a stored tool call is the card of a skill that the person picked, not a call of the model. */
export function isSkillPrimeCall(id: string): boolean {
  return id.startsWith(SKILL_PRIME_CALL);
}

export interface BuildSkillPrimeContentPartsParams {
  /** Run / response message ID. Used as a stable seed for synthetic tool_call IDs. */
  runId: string;
  /**
   * Optional index offset. When the primes are prepended to an existing
   * contentParts array, callers can leave this 0 (IDs still stay unique
   * within the message). Exposed for explicitness only.
   */
  startOffset?: number;
}

/**
 * Build completed tool_call content parts for each manually-invoked skill.
 *
 * Matches the shape a model-invoked skill call is saved with once its
 * `ON_RUN_STEP_COMPLETED` is stamped (`{ type: 'tool_call', tool_call: { id,
 * name, args, output, progress: 1, type: 'tool_call', skillId } }`), so the
 * existing `SkillCall` renderer on the frontend shows identical "Skill X loaded"
 * cards, opened by the same skill id, without any new client work.
 *
 * Callers (e.g. `AgentClient.chatCompletion`) prepend these to
 * `this.contentParts` after `runAgents` returns so the cards persist on
 * the response message and appear ahead of the model's content — matching
 * the semantic that priming ran before the LLM turn.
 *
 * ──────────────────────────────────────────────────────────────────────
 * Intentional: sticky re-priming across turns.
 * ──────────────────────────────────────────────────────────────────────
 * Shape parity with model-invoked tool_calls means `extractInvokedSkills
 * FromPayload` (packages/api/src/agents/run.ts) treats these as ordinary
 * skill invocations when scanning history, so `primeInvokedSkills` re-
 * prepares the files + body on every subsequent turn for the rest of
 * the conversation. This is deliberate: the skill-card UX on the assistant
 * message is the user's persistent visual cue that the skill is active,
 * and re-priming keeps the LLM's view consistent with what the user sees
 * (and matches how model-invoked skills behave — there is no separate
 * "one-shot vs. conversation-scoped" mode). To opt out of a sticky skill,
 * users need to start a new conversation or edit the originating user
 * message to remove the pills and resubmit — regenerate alone preserves
 * the picks (`useChatFunctions.regenerate` forwards them via
 * `overrideManualSkills`). A future "one-shot manual prime" mode would
 * need a distinct marker on the synthetic tool_call so the history
 * scanner could skip it.
 */
export function buildSkillPrimeContentParts(
  /**
   * `name` names the card and `_id`, when present, is stamped as its `skillId`; the `Pick`
   * lets callers (and tests) pass either the full `ResolvedManualSkill` or a minimal
   * `{ name, body }` literal. The resolver always returns full primes.
   */
  primes: (Pick<ResolvedManualSkill, 'name' | 'body'> &
    Partial<Pick<ResolvedManualSkill, '_id'>>)[],
  { runId, startOffset = 0 }: BuildSkillPrimeContentPartsParams,
): SkillPrimeContentPart[] {
  return primes.map((prime, i) => {
    const args = JSON.stringify({ skillName: prime.name });
    return {
      type: 'tool_call',
      tool_call: {
        id: `${SKILL_PRIME_CALL}${runId}_${startOffset + i}`,
        name: SkillToolDefinition.name,
        args,
        output: `Skill "${prime.name}" loaded. Follow the instructions below.`,
        progress: 1,
        type: 'tool_call',
        ...(prime._id != null && { skillId: prime._id.toString() }),
      },
    };
  });
}

export interface SkillPrimeWithTools {
  _id?: { toString(): string };
  plugin?: SkillPlugin;
  /** Skill name — used for log attribution only. */
  name: string;
  /** Author-declared `allowed-tools` from frontmatter, if any. */
  allowedTools?: string[];
  /** Runtime code-file root selected for the agent's active execution route. */
  codeFileLocation?: CodeFileLocation;
}

export interface UnionPrimeAllowedToolsParams {
  /**
   * Resolved skill primes (manual + always-apply once Phase 5 lands) that
   * may carry an `allowedTools` allowlist. Order is irrelevant — the union
   * is set-based — but stable iteration helps debug logs read consistently.
   */
  primes: SkillPrimeWithTools[];
  /** Tool names already configured on the agent. Skipped when computing extras. */
  agentToolNames: string[];
}

export interface UnionPrimeAllowedToolsResult {
  /**
   * Tool names contributed by skill primes that aren't already on the
   * agent. Caller is responsible for actually loading these and merging
   * the resulting tool definitions into the agent's effective set; the
   * helper itself stays pure so it can be unit-tested in isolation and
   * reused for the always-apply path.
   */
  extraToolNames: string[];
  /**
   * Per-skill breakdown of which tool names that skill contributed to the
   * final union. Useful for the debug log when the runtime drops names
   * that the registry doesn't recognize — operators can see which skill
   * asked for the missing tool.
   */
  perSkillExtras: Map<string, string[]>;
}

/** A tool that an agent has in this turn only because skills of plugins bring it. */
export interface PluginTool {
  /** What one answer of the person covers. */
  group: string;
  /** The plugin's name, as people see it. */
  plugin: string;
  /** The skills that bring it. Their ids change when an update needs a new agreement. */
  skills: { id: string; pluginId?: string }[];
}

/** The entries of an agent that skills of plugins added, and those it has itself. */
export interface PluginTools {
  added: ReadonlyMap<string, PluginTool>;
  own: readonly string[];
  /** The tools behind an entry that names a capability, such as `schedule`. */
  provided?: ReadonlyMap<string, readonly string[]>;
}

/** What skills written for other assistants call the tools of this one. */
const OTHER_NAMES: ReadonlyMap<string, string> = new Map([
  ['Bash', Tools.execute_code],
  [AgentConstants.BASH_TOOL, Tools.execute_code],
  ['WebSearch', Tools.web_search],
]);

/** The skill of a plugin with the tools it names, under the names that they have here. */
export function withKnownToolNames<T extends SkillPrimeWithTools>(prime: T): T {
  if (!prime._id || !isPluginSkillId(prime._id) || !prime.allowedTools?.length) {
    return prime;
  }
  const names = prime.allowedTools.map((name) => OTHER_NAMES.get(name) ?? name);
  return { ...prime, allowedTools: [...new Set(names)] };
}

/**
 * Those of the added entries that come in through skills of plugins alone, which the person is asked
 * about first. One that another skill brings too, such as one of their own, is not among them.
 */
export function findPluginTools(
  primes: readonly SkillPrimeWithTools[],
  addedToolNames: readonly string[],
): Map<string, PluginTool> {
  const found = new Map<string, PluginTool>();
  for (const name of addedToolNames) {
    const bringing = primes.filter(({ allowedTools }) => allowedTools?.includes(name));
    const skills = bringing.flatMap(({ _id, plugin }) =>
      _id && isPluginSkillId(_id) ? [{ id: String(_id), pluginId: plugin?.id }] : [],
    );
    if (skills.length > 0 && skills.length === bringing.length) {
      found.set(name, { group: name, skills, plugin: bringing[0].plugin?.name ?? '' });
    }
  }
  return found;
}

const ALL_TOOLS_OF = `${Constants.mcp_all}${Constants.mcp_delimiter}`;

/**
 * Whether a tool of a run comes in through skills of plugins alone. One entry can stand for several
 * tools: a toolkit brings its other tools along, a capability the tools it consists of, and an
 * entry for all tools of a server each of them, also those that a sign-in adds later. Only a
 * toolkit is one question; the others can do very different things.
 */
export function getPluginTool(
  { added, own, provided }: PluginTools,
  toolName: string,
): PluginTool | undefined {
  const names = [toolName, toolkitParent[toolName]];
  const covers = (entry: string): boolean =>
    names.includes(entry) ||
    provided?.get(entry)?.includes(toolName) === true ||
    (entry.startsWith(ALL_TOOLS_OF) &&
      toolName.endsWith(`${Constants.mcp_delimiter}${entry.slice(ALL_TOOLS_OF.length)}`));
  const entry = [...added.keys()].find(covers);
  if (entry === undefined || own.some(covers)) {
    return undefined;
  }
  const tool = added.get(entry);
  return tool && !names.includes(entry) ? { ...tool, group: toolName } : tool;
}

/**
 * Computes the union of `allowed-tools` declared by a turn's resolved skill
 * primes, minus tools already configured on the agent. The agent-provided
 * tools are the authoritative baseline; allowed-tools only ever ADDS to
 * the surface, never replaces or removes.
 *
 * Tolerant of unknown tool names: validation against the runtime registry
 * happens at the caller (in `initialize.ts`) so we can support skills
 * authored against tools LibreChat hasn't implemented yet — the registry
 * intersection silently drops them with a debug log, but the import path
 * never rejects them.
 *
 * Pure function; returns set-style data so callers can dedupe across
 * concurrent always-apply + manual paths without re-implementing the
 * fold themselves.
 */
export function unionPrimeAllowedTools(
  params: UnionPrimeAllowedToolsParams,
): UnionPrimeAllowedToolsResult {
  const { primes, agentToolNames } = params;
  const onAgent = new Set(agentToolNames);
  const extras = new Set<string>();
  const perSkill = new Map<string, string[]>();

  for (const prime of primes) {
    const requested = prime.allowedTools;
    if (!requested || requested.length === 0) {
      continue;
    }
    const contributed: string[] = [];
    for (const name of requested) {
      if (typeof name !== 'string' || name.length === 0) {
        continue;
      }
      if (onAgent.has(name) || extras.has(name)) {
        continue;
      }
      extras.add(name);
      contributed.push(name);
    }
    if (contributed.length > 0) {
      perSkill.set(prime.name, contributed);
    }
  }

  return {
    extraToolNames: Array.from(extras),
    perSkillExtras: perSkill,
  };
}

/**
 * Safely pulls `manualSkills` from an untyped request body.
 *
 * Accepts only string[] in practice: filters out non-string elements,
 * empty strings, and pathologically long names so a crafted payload
 * (numbers, objects, nulls, giga-strings) can't reach `getSkillByName`
 * and waste DB round-trips, matching the TypeScript contract
 * (`manualSkills?: string[]` on TPayload). Returns `undefined` for
 * missing / non-array inputs OR for arrays that contain no valid strings —
 * callers treat undefined as "no manual invocation this turn."
 */
export function extractManualSkills(body: unknown): string[] | undefined {
  if (!body || typeof body !== 'object') {
    return undefined;
  }
  const raw = (body as { manualSkills?: unknown }).manualSkills;
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const filtered = raw.filter(
    (entry): entry is string =>
      typeof entry === 'string' && entry.length > 0 && entry.length <= MAX_SKILL_NAME_LENGTH,
  );
  return filtered.length > 0 ? filtered : undefined;
}
