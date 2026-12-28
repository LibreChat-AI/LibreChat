import { Constants } from '@librechat/agents';
import { logger } from '@librechat/data-schemas';
import {
  CODE_APPROVAL_MODES,
  CodeApprovalModeError,
  getAllowedCodeApprovalModes,
  resolveCodeApprovalMode,
  resolveCodePermissionDecision,
} from 'librechat-data-provider';
import type {
  Agents,
  CodeApprovalMode,
  CodeEnvironmentPermissionDecision,
  CodeEnvironmentUserConfigSchema,
  CodeEnvironmentUserSettings,
} from 'librechat-data-provider';
import type { HookCallback } from '@librechat/agents';
import type { GenerationJobMetadata } from '~/types/stream';
import type { ResolvedToolApprovalHook } from './hooks';
import {
  CREATE_FILE_TOOL_NAME,
  EDIT_FILE_TOOL_NAME,
  FILE_AUTHORING_TOOL_NAMES,
  isCodeSessionToolName,
} from '~/agents/tools';
import { isWorktreeLifecycleTool, WORKTREE_LIFECYCLE_TOOLS } from '~/code/worktree-tools';
import { getSafeErrorMetadata } from '~/utils/errors';
import { isSkillFilePath } from '~/agents/skills';

const BYOM_FILE_WRITE_TOOLS = new Set<string>([
  Constants.WRITE_FILE,
  Constants.EDIT_FILE,
  CREATE_FILE_TOOL_NAME,
  EDIT_FILE_TOOL_NAME,
]);

const BYOM_COMMAND_EXECUTION_TOOLS = new Set<string>([
  Constants.BASH_TOOL,
  Constants.EXECUTE_CODE,
  Constants.PROGRAMMATIC_TOOL_CALLING,
  Constants.BASH_PROGRAMMATIC_TOOL_CALLING,
  Constants.COMPILE_CHECK,
]);

/** Exact built-in tool names whose execution can touch a stateful code target. */
export function isStatefulCodeEnvironmentToolName(name: string): boolean {
  return (
    name === Constants.READ_FILE ||
    BYOM_FILE_WRITE_TOOLS.has(name) ||
    BYOM_COMMAND_EXECUTION_TOOLS.has(name) ||
    isWorktreeLifecycleTool(name) ||
    isCodeSessionToolName(name, FILE_AUTHORING_TOOL_NAMES)
  );
}

export type AttachedCodeEnvironmentPolicySettings = {
  configSchema?: CodeEnvironmentUserConfigSchema;
  settings?: CodeEnvironmentUserSettings;
  skillAuthoringAvailable?: boolean;
  worktreeLifecycleAvailable?: boolean;
};

type PermissionCategory = 'fileWrite' | 'commandExecution';

type CodeEnvironmentPolicyAgent = {
  id?: string;
  skillAuthoringAvailable?: boolean;
  toolDefinitions?: readonly { name?: string; toolType?: string }[];
  toolRegistry?: ReadonlyMap<string, { name?: string; toolType?: string }>;
  codeExecutionContext?: {
    environmentType?: string;
    codeEnvironmentConfigSchema?: CodeEnvironmentUserConfigSchema;
    codeEnvironmentSettings?: CodeEnvironmentUserSettings;
  };
  /** Machines a parent may route this subagent to per call. */
  codeExecutionChoices?:
    | readonly {
        environmentType?: string;
        codeEnvironmentConfigSchema?: CodeEnvironmentUserConfigSchema;
        codeEnvironmentSettings?: CodeEnvironmentUserSettings;
      }[]
    | null;
  subagentAgentConfigs?: readonly (CodeEnvironmentPolicyAgent | null | undefined)[];
  lazySubagentConfigs?: readonly (CodeEnvironmentPolicyAgent | null | undefined)[];
  subagentGraphMemberMetadata?: readonly (CodeEnvironmentPolicyAgent | null | undefined)[];
  subagentGraphConfigs?: readonly {
    memberConfigs?: readonly (CodeEnvironmentPolicyAgent | null | undefined)[];
  }[];
};

/** The subagent links of an initialized agent, as every run-wide policy collector walks them. */
export type PolicyAgentTree<T> = {
  subagentAgentConfigs?: readonly (T | null | undefined)[];
  lazySubagentConfigs?: readonly (T | null | undefined)[];
  subagentGraphMemberMetadata?: readonly (T | null | undefined)[];
  subagentGraphConfigs?: readonly { memberConfigs?: readonly (T | null | undefined)[] }[];
};

/** Every agent reachable from the run's roots, each once: explicit, lazy and graph subagents. */
export function collectPolicyAgents<T extends PolicyAgentTree<T>>(
  roots: readonly (T | null | undefined)[],
): T[] {
  const agents: T[] = [];
  const visited = new Set<T>();
  const pending = [...roots];
  for (let index = 0; index < pending.length; index++) {
    const agent = pending[index];
    if (agent == null || visited.has(agent)) {
      continue;
    }
    visited.add(agent);
    agents.push(agent);
    pending.push(...(agent.subagentAgentConfigs ?? []));
    pending.push(...(agent.lazySubagentConfigs ?? []));
    pending.push(...(agent.subagentGraphMemberMetadata ?? []));
    for (const graph of agent.subagentGraphConfigs ?? []) {
      pending.push(...(graph.memberConfigs ?? []));
    }
  }
  return agents;
}

/**
 * Mark code-specific approval previews only when the initialized server tool
 * graph proves the effective name belongs exclusively to LibreChat's native
 * code tools. A same-name user/MCP/action definition makes the name ambiguous
 * and deliberately falls back to the generic argument preview.
 */
export function markNativeCodeToolApprovalRequests(
  payload: Agents.ToolApprovalInterruptPayload,
  roots: readonly (CodeEnvironmentPolicyAgent | null | undefined)[],
): Agents.ToolApprovalInterruptPayload {
  const provenance = new Map<string, { native: boolean; conflicting: boolean }>();
  for (const agent of collectPolicyAgents(roots)) {
    const definitions = [...(agent.toolDefinitions ?? []), ...(agent.toolRegistry?.values() ?? [])];
    for (const definition of definitions) {
      const name = definition.name;
      if (typeof name !== 'string' || !isStatefulCodeEnvironmentToolName(name)) {
        continue;
      }
      const current = provenance.get(name) ?? { native: false, conflicting: false };
      if (definition.toolType === 'builtin') {
        current.native = true;
      } else {
        current.conflicting = true;
      }
      provenance.set(name, current);
    }
  }
  return {
    ...payload,
    action_requests: payload.action_requests.map((request) => {
      const source = provenance.get(request.name);
      if (source?.native !== true || source.conflicting) {
        const genericRequest = { ...request };
        delete genericRequest.source;
        return genericRequest;
      }
      return { ...request, source: 'librechat_code' };
    }),
  };
}

/** Scope native edit normalization to the executing agent, never a same-name external tool. */
export function collectNativeEditFileAgentIds(
  roots: readonly (CodeEnvironmentPolicyAgent | null | undefined)[],
): Set<string> {
  const agentIds = new Set<string>();
  for (const agent of collectPolicyAgents(roots)) {
    if (!agent.id) continue;
    let native = false;
    let conflicting = false;
    for (const definition of [
      ...(agent.toolDefinitions ?? []),
      ...(agent.toolRegistry?.values() ?? []),
    ]) {
      if (definition.name !== EDIT_FILE_TOOL_NAME) continue;
      if (definition.toolType === 'builtin') native = true;
      else conflicting = true;
    }
    if (native && !conflicting) agentIds.add(agent.id);
  }
  return agentIds;
}

export class AttachedCodeEnvironmentApprovalError extends Error {
  readonly code = 'BYOM_TOOL_APPROVAL_UNSUPPORTED';

  constructor(message = 'Attached code environments require a tool-approval capable client') {
    super(message);
    this.name = 'AttachedCodeEnvironmentApprovalError';
  }
}

/**
 * Prevent an approval-gated BYOM tool from running on an ingress that cannot resume it.
 *
 * `refuses` is the one exception: a caller that knows it cannot wait for an approval and
 * runs anyway, refusing each call that needs one. That is a scheduled run on a deployment
 * that cannot hold its pause. The attached-machine policy hook then denies where it would
 * ask, so the machine's own policy still decides every call and nothing runs unapproved.
 *
 * `guarded` is whether the run carries that hook. A run installs it from the machines it
 * knows when it is built, so an agent that reaches one only as it resolves passes `false`
 * for a run built without it and is refused: nothing there would decide its calls.
 */
export function assertAttachedCodeEnvironmentApprovalSupported({
  hasAttachedCodeEnvironment,
  hitlCapable,
  approvalExplicitlyDisabled,
  refuses = false,
  guarded = true,
}: {
  hasAttachedCodeEnvironment: boolean;
  hitlCapable: boolean;
  approvalExplicitlyDisabled: boolean;
  refuses?: boolean;
  guarded?: boolean;
}): void {
  if (!hasAttachedCodeEnvironment || approvalExplicitlyDisabled) {
    return;
  }
  if (!guarded) {
    throw new AttachedCodeEnvironmentApprovalError(
      'An agent reached an attached code environment in a run built without its approval policy',
    );
  }
  if (!hitlCapable && !refuses) {
    throw new AttachedCodeEnvironmentApprovalError();
  }
}

/** Collect the SDK agent identities whose execution route targets an attached VM. */
export function collectAttachedCodeEnvironmentAgentIds(
  roots: readonly (CodeEnvironmentPolicyAgent | null | undefined)[],
): Set<string> {
  const attachedAgentIds = new Set<string>();
  for (const agent of collectPolicyAgents(roots)) {
    const routable =
      agent.codeExecutionChoices?.some((choice) => choice.environmentType === 'attached') === true;
    if (agent.id && (agent.codeExecutionContext?.environmentType === 'attached' || routable)) {
      attachedAgentIds.add(agent.id);
    }
  }
  return attachedAgentIds;
}

function hasWorktreeLifecycleTools(agent: CodeEnvironmentPolicyAgent): boolean {
  return WORKTREE_LIFECYCLE_TOOLS.some(
    (name) =>
      agent.toolRegistry?.has(name) || agent.toolDefinitions?.some((tool) => tool.name === name),
  );
}

export function collectAttachedCodeEnvironmentPolicySettings(
  roots: readonly (CodeEnvironmentPolicyAgent | null | undefined)[],
): Map<string, AttachedCodeEnvironmentPolicySettings> {
  const settingsByAgentId = new Map<string, AttachedCodeEnvironmentPolicySettings>();
  for (const agent of collectPolicyAgents(roots)) {
    if (agent.id && agent.codeExecutionContext?.environmentType === 'attached') {
      settingsByAgentId.set(agent.id, {
        configSchema: agent.codeExecutionContext.codeEnvironmentConfigSchema,
        settings: agent.codeExecutionContext.codeEnvironmentSettings,
        skillAuthoringAvailable: agent.skillAuthoringAvailable === true,
        ...(hasWorktreeLifecycleTools(agent) ? { worktreeLifecycleAvailable: true } : {}),
      });
    }
  }
  return settingsByAgentId;
}

/**
 * Each agent's attached-machine policies: its default route and every machine a parent may route
 * it to per call. Preflight decisions use all of them, since the call picks the machine later.
 */
export function collectAttachedCodeRoutePolicies(
  roots: readonly (CodeEnvironmentPolicyAgent | null | undefined)[],
): Map<string, AttachedCodeEnvironmentPolicySettings[]> {
  const policiesByAgentId = new Map<string, AttachedCodeEnvironmentPolicySettings[]>();
  for (const agent of collectPolicyAgents(roots)) {
    const policies = [agent.codeExecutionContext, ...(agent.codeExecutionChoices ?? [])]
      .filter((context) => context?.environmentType === 'attached')
      .map((context) => ({
        configSchema: context?.codeEnvironmentConfigSchema,
        settings: context?.codeEnvironmentSettings,
        skillAuthoringAvailable: agent.skillAuthoringAvailable === true,
        ...(hasWorktreeLifecycleTools(agent) ? { worktreeLifecycleAvailable: true } : {}),
      }));
    if (agent.id && policies.length > 0) {
      policiesByAgentId.set(agent.id, [...(policiesByAgentId.get(agent.id) ?? []), ...policies]);
    }
  }
  return policiesByAgentId;
}

/** Every attached-machine policy the run may execute under, for validating the requested mode. */
export function collectAttachedCodeApprovalPolicies(
  roots: readonly (CodeEnvironmentPolicyAgent | null | undefined)[],
): AttachedCodeEnvironmentPolicySettings[] {
  return [...collectAttachedCodeRoutePolicies(roots).values()].flat();
}

function permissionDecision(
  policy: AttachedCodeEnvironmentPolicySettings | undefined,
  category: PermissionCategory,
  mode?: CodeApprovalMode,
): CodeEnvironmentPermissionDecision {
  const field = policy?.configSchema?.permissions?.[category];
  const configuredDecision = policy?.settings?.permissions?.[category];
  const decision =
    configuredDecision != null && field?.allowed.includes(configuredDecision) === true
      ? configuredDecision
      : (field?.default ?? 'ask');
  const effectiveMode = getAllowedCodeApprovalModes({
    environment: 'attached',
    allowedModes: CODE_APPROVAL_MODES,
    configSchema: policy?.configSchema,
    settings: policy?.settings,
  }).includes(mode ?? 'ask')
    ? mode
    : undefined;
  return resolveCodePermissionDecision({ mode: effectiveMode, category, decision });
}

/**
 * Whether this machine denies file writes outright, before any turn mode applies. A chat
 * upload is the user's consent where the policy only asks, never where it denies.
 */
export function isAttachedFileWriteDenied(
  policy: AttachedCodeEnvironmentPolicySettings | undefined,
): boolean {
  return permissionDecision(policy, 'fileWrite') === 'deny';
}

function isCodeApprovalMode(value: unknown): value is CodeApprovalMode {
  return CODE_APPROVAL_MODES.some((mode) => mode === value);
}

/**
 * Validates a requested approval mode against every attached target the turn can run on.
 * A turn with no attached target has nothing for the mode to govern, so any known mode is
 * accepted there and resolves to `ask`: a target discovered later still starts gated, and a
 * stale preference from another workspace never fails a turn that cannot use it.
 */
export function resolveAttachedCodeApprovalMode(
  requested: unknown,
  policies: Iterable<AttachedCodeEnvironmentPolicySettings>,
  approvalsEnabled = true,
): CodeApprovalMode | undefined {
  if (!approvalsEnabled) {
    if (requested === 'ask') {
      return undefined;
    }
    return resolveCodeApprovalMode(requested, {
      environment: 'attached',
      allowedModes: [],
      enabled: false,
    });
  }
  const targets = [...policies];
  if (targets.length === 0) {
    if (requested == null) return undefined;
    if (!isCodeApprovalMode(requested)) throw new CodeApprovalModeError();
    return 'ask';
  }
  let resolved: CodeApprovalMode | undefined;
  let rejection: Error | undefined;
  for (const policy of targets) {
    try {
      resolved = resolveCodeApprovalMode(requested, {
        environment: 'attached',
        allowedModes: CODE_APPROVAL_MODES,
        configSchema: policy.configSchema,
        settings: policy.settings,
      });
    } catch (error) {
      /** Unattended execution requires every known target to permit the mode. */
      if (requested === 'fullAccess') throw error;
      rejection = error as Error;
    }
  }
  if (resolved == null && rejection != null) throw rejection;
  return resolved;
}

/**
 * The approval mode of a run whose person is not there to correct it: the one stored on their
 * conversation, or `ask` where a machine of the run no longer permits that one. `asksOnly` is for a
 * run that someone else may have started: a stored `ask` still holds, a wider mode does not count.
 */
export function resolveStoredCodeApprovalMode({
  stored,
  agents,
  approvalsEnabled,
  asksOnly = false,
}: {
  stored: unknown;
  agents: readonly (CodeEnvironmentPolicyAgent | null | undefined)[];
  approvalsEnabled: boolean;
  asksOnly?: boolean;
}): CodeApprovalMode | undefined {
  if (!isCodeApprovalMode(stored) || (asksOnly && stored !== 'ask')) return undefined;
  const policies = collectAttachedCodeApprovalPolicies(agents);
  try {
    resolveAttachedCodeApprovalMode(stored, policies, approvalsEnabled);
    return stored;
  } catch (error) {
    if (!(error instanceof CodeApprovalModeError)) throw error;
    return 'ask';
  }
}

/** A conversation's stored approval mode, and when its owner last chose it outside a turn. */
export interface StoredCodeApprovalModeChange {
  mode?: CodeApprovalMode;
  /** Epoch ms; absent when no choice was made outside a turn. */
  changedAt?: number;
}

/**
 * The mode of a turn that starts later than it was sent: the one sent with it, unless its owner
 * chose a stricter one since. A looser later choice changes nothing. Without a sent mode the
 * machine's own permissions decide, and only `ask` is sure to be stricter than those.
 */
export function narrowSentCodeApprovalMode(
  sent: CodeApprovalMode | undefined,
  sentAt: number | undefined,
  stored: StoredCodeApprovalModeChange,
): CodeApprovalMode | undefined {
  const chosen = sentAt == null ? undefined : getModeChosenSince(stored, sentAt);
  if (chosen == null) return sent;
  if (sent == null) return chosen === 'fullAccess' ? sent : 'ask';
  return isStricterCodeApprovalMode(chosen, sent) ? chosen : sent;
}

/** Whether `mode` lets a run do less without a question than `other`. No mode counts as widest. */
export function isStricterCodeApprovalMode(
  mode: CodeApprovalMode,
  other: CodeApprovalMode | undefined,
): boolean {
  /** `CODE_APPROVAL_MODES` goes from the strictest to the widest. */
  return other == null || CODE_APPROVAL_MODES.indexOf(mode) < CODE_APPROVAL_MODES.indexOf(other);
}

/** Where a run reads the mode its owner chooses while it runs. */
export interface LiveCodeApprovalModeSource {
  /** Epoch ms the mode was sent, for a turn that started later: a stricter choice made between
   *  the two counts as well. */
  sentAt?: number;
  /** Epoch ms the generation started. A choice stored before then is already the run's own. */
  since: number;
  read: () => Promise<StoredCodeApprovalModeChange>;
}

/** The fields of an agent run that say whose conversation it is and when its generation began. */
export interface CodeApprovalModeRun {
  /** Epoch ms the generation's job was created; a resume of the same generation keeps it. */
  jobCreatedAt?: number | null;
  conversationId?: string | null;
  options?: {
    req?: {
      turnStartedAt?: number | null;
      user?: { id?: string | null } | null;
      body?: { codeApprovalModeSentAt?: unknown } | null;
    } | null;
  } | null;
}

/**
 * When the run's generation started: the job's creation, else the request's turn start. A mode
 * chosen at or after it is newer than the one the turn was sent with.
 */
function getRunStart(run: CodeApprovalModeRun): number | undefined {
  return run.jobCreatedAt ?? run.options?.req?.turnStartedAt ?? undefined;
}

/** When the mode of a turn that the server started later was sent. */
function getSentAt(run: CodeApprovalModeRun): number | undefined {
  const sentAt = run.options?.req?.body?.codeApprovalModeSentAt;
  return typeof sentAt === 'number' && Number.isFinite(sentAt) ? sentAt : undefined;
}

/**
 * From when on a choice of the owner is newer than the turn's own mode, so that the turn's writes
 * leave it: when the mode was sent, else when the generation started.
 */
export function getCodeApprovalModeSince(run: CodeApprovalModeRun): number | undefined {
  const start = getRunStart(run);
  const sentAt = getSentAt(run);
  return start == null || sentAt == null ? start : Math.min(start, sentAt);
}

/**
 * The source a run its owner follows reads their mode choices from: their own conversation,
 * read under their id. Undefined for a run nobody follows (a schedule's or a trigger's), which
 * keeps the mode it started with, and for a run without a known start.
 */
export function createConversationCodeApprovalModeSource({
  follows,
  run,
  read,
}: {
  follows: boolean;
  run: CodeApprovalModeRun;
  read: (userId: string, conversationId: string) => Promise<StoredCodeApprovalModeChange>;
}): LiveCodeApprovalModeSource | undefined {
  const userId = run.options?.req?.user?.id;
  const conversationId = run.conversationId;
  const since = getRunStart(run);
  if (!follows || !userId || !conversationId || since == null) return undefined;
  return { since, sentAt: getSentAt(run), read: () => read(userId, conversationId) };
}

/** The mode its owner chose since the run started, else undefined: the run's own mode stands. */
function getModeChosenSince(
  stored: StoredCodeApprovalModeChange,
  since: number,
): CodeApprovalMode | undefined {
  return stored.changedAt != null && stored.changedAt >= since ? stored.mode : undefined;
}

/** Reads the mode a gated call runs under, each time one is gated. */
export type CurrentCodeApprovalMode = () => Promise<CodeApprovalMode | undefined>;

/**
 * The mode each gated call runs under: the run's own until its owner chooses another while it
 * runs, then that choice, validated against the same attached targets as the run's own mode.
 * A choice those targets refuse, or one that cannot be read, resolves to `ask`: a narrowed mode is
 * never missed, and a widened one only reaches calls proposed after it was stored. An approval
 * already pending is not re-evaluated here; it still waits for the owner's decision.
 */
export function createLiveCodeApprovalMode({
  initial,
  source,
  policies,
  approvalsEnabled = true,
  onReadError,
}: {
  /** The mode the run started under (`resolveAttachedCodeApprovalMode`). */
  initial?: CodeApprovalMode;
  source: LiveCodeApprovalModeSource;
  policies: readonly AttachedCodeEnvironmentPolicySettings[];
  approvalsEnabled?: boolean;
  onReadError?: (error: unknown) => void;
}): CurrentCodeApprovalMode {
  return async () => {
    let stored: StoredCodeApprovalModeChange;
    try {
      stored = await source.read();
    } catch (error) {
      onReadError?.(error);
      return 'ask';
    }
    const chosen =
      getModeChosenSince(stored, source.since) ??
      narrowSentCodeApprovalMode(initial, source.sentAt, stored);
    if (chosen == null || chosen === initial) {
      return initial;
    }
    try {
      return resolveAttachedCodeApprovalMode(chosen, policies, approvalsEnabled) ?? 'ask';
    } catch (error) {
      if (!(error instanceof CodeApprovalModeError)) throw error;
      return 'ask';
    }
  };
}

/** Approvals are on and no agent the turn can reach runs, or may be routed, on an attached
 *  machine. */
function makesNoCodeApprovalDecision(
  policies: readonly AttachedCodeEnvironmentPolicySettings[],
  approvalsEnabled: boolean,
): boolean {
  return approvalsEnabled && policies.length === 0;
}

/**
 * The approval mode a turn records on its conversation: the mode it validated against its
 * attached targets. A turn without one still rejects a value that is not an approval mode, but
 * records nothing; `getCodeApprovalPreservedFields` keeps the stored mode through its writes.
 */
export function resolvePersistedCodeApprovalMode({
  requested,
  policies,
  approvalsEnabled = true,
}: {
  requested: unknown;
  /** Every attached-machine policy the run may execute under (`collectAttachedCodeApprovalPolicies`). */
  policies: readonly AttachedCodeEnvironmentPolicySettings[];
  approvalsEnabled?: boolean;
}): CodeApprovalMode | undefined {
  const effective = resolveAttachedCodeApprovalMode(requested, policies, approvalsEnabled);
  return makesNoCodeApprovalDecision(policies, approvalsEnabled) ? undefined : effective;
}

/** An interactive resume may change modes only when the rebuilt targets allow the exact choice. */
export function resolveInteractiveResumeApprovalMode({
  requested,
  policies,
  approvalsEnabled,
}: Parameters<typeof resolvePersistedCodeApprovalMode>[0]): CodeApprovalMode | undefined {
  if (!isCodeApprovalMode(requested)) return;
  try {
    const effective = resolvePersistedCodeApprovalMode({ requested, policies, approvalsEnabled });
    return effective === requested ? effective : undefined;
  } catch (error) {
    if (!(error instanceof CodeApprovalModeError)) throw error;
    return undefined;
  }
}

/** What a paused generation job records of whatever started its run. */
export type ResumedRunProvenance = Pick<
  GenerationJobMetadata,
  | 'scheduleId'
  | 'scheduleMCPCompletion'
  | 'trigger'
  | 'agentEventSuspension'
  | 'agentEventDeliveryKey'
  | 'agentEventInvocationKey'
>;

/**
 * Whether a paused run was started without its owner following it: a schedule's occurrence or
 * a turn reporting its work, any trigger delivery (a subscription, an API key, or a server-made
 * wake-up), or an event actor's delivery or suspension. Such a run keeps the approval mode
 * pinned when it started; an owner's resume answers its pause without changing that mode.
 */
export function isUnattendedRun(run?: ResumedRunProvenance | null): boolean {
  return Boolean(
    run?.scheduleId ||
      run?.scheduleMCPCompletion ||
      run?.trigger ||
      run?.agentEventSuspension ||
      run?.agentEventDeliveryKey ||
      run?.agentEventInvocationKey,
  );
}

/**
 * The mode a run's job records when it starts, so a client that attaches to the run can show it.
 * A request that names no mode records `ask`; `getUnrequestedCodeApprovalMode` corrects that once
 * the run's machines are known.
 */
export function getStartedCodeApprovalMode(requested: unknown): CodeApprovalMode {
  return isCodeApprovalMode(requested) ? requested : 'ask';
}

/**
 * What a run whose request named no mode does on its attached machines, when that is more than
 * `ask`: no mode leaves each machine's own configured permissions in force, and those may allow
 * writes or commands. The widest machine decides, so the reported mode never promises a question
 * that will not come. Undefined when the request named a mode or every machine asks.
 */
export function getUnrequestedCodeApprovalMode(
  requested: unknown,
  agents: readonly (CodeEnvironmentPolicyAgent | null | undefined)[],
): CodeApprovalMode | undefined {
  if (requested != null) return undefined;
  const policies = collectAttachedCodeApprovalPolicies(agents);
  const allows = (category: PermissionCategory): boolean =>
    policies.some((policy) => permissionDecision(policy, category) === 'allow');
  if (allows('commandExecution')) return 'fullAccess';
  return allows('fileWrite') ? 'acceptEdits' : undefined;
}

/**
 * The mode a live run's next gated call is decided under, for a client attaching to the run: the
 * one its job records, or a later choice by its owner when the run follows them. Undefined for a
 * run that is not live, and for a job an older replica started, which records none.
 */
export async function getRunningCodeApprovalMode({
  job,
  active,
  read,
}: {
  job: {
    createdAt: number;
    metadata: ResumedRunProvenance &
      Pick<GenerationJobMetadata, 'userId' | 'conversationId' | 'codeApprovalMode'>;
  };
  active: boolean;
  read: (userId: string, conversationId: string) => Promise<StoredCodeApprovalModeChange>;
}): Promise<CodeApprovalMode | undefined> {
  if (!active) return undefined;
  const { userId, conversationId, codeApprovalMode: started } = job.metadata;
  if (started == null || !userId || !conversationId || isUnattendedRun(job.metadata)) {
    return started;
  }
  try {
    return getModeChosenSince(await read(userId, conversationId), job.createdAt) ?? started;
  } catch (error) {
    logger.warn('[hitl] Could not read the code approval mode', getSafeErrorMetadata(error));
    return started;
  }
}

/**
 * Apply the owner's explicit choice after the paused graph, tool and generation have
 * been verified. The resumed decision still governs the already-reviewed tool. An unattended
 * run keeps the mode it started with; see {@link isUnattendedRun}.
 */
export async function applyInteractiveResumeCodeApproval(
  input: {
    requested: unknown;
    body: { codeApprovalMode?: CodeApprovalMode };
    agents: readonly (CodeEnvironmentPolicyAgent | null | undefined)[];
    approvalsEnabled: boolean;
    /** The paused job's saved metadata, read for how its run started. */
    run: ResumedRunProvenance | null | undefined;
    persist: boolean;
    userId: string;
    conversationId: string;
  },
  deps: {
    setConvoCodeApprovalMode: (userId: string, id: string, mode: CodeApprovalMode) => Promise<void>;
    /** Records the applied mode on the run's job, which clients attaching to the run read. */
    recordRunCodeApprovalMode: (mode: CodeApprovalMode) => Promise<void>;
    onPersistenceError: (error: unknown) => void;
  },
): Promise<void> {
  if (isUnattendedRun(input.run) || !isCodeApprovalMode(input.requested)) return;
  const mode = resolveInteractiveResumeApprovalMode({
    requested: input.requested,
    policies: collectAttachedCodeApprovalPolicies(input.agents),
    approvalsEnabled: input.approvalsEnabled,
  });
  if (mode == null) return;
  input.body.codeApprovalMode = mode;
  await Promise.all([
    deps.recordRunCodeApprovalMode(mode).catch(deps.onPersistenceError),
    input.persist &&
      deps
        .setConvoCodeApprovalMode(input.userId, input.conversationId, mode)
        .catch(deps.onPersistenceError),
  ]);
}

/**
 * Conversation fields a turn's writes keep as stored although its save options omit them. A turn
 * with no attached target makes no approval decision, so the mode stored on whichever
 * conversation it is saved under, including an `overrideConvoId` target, stays as it is: leaving
 * a workspace for a turn and returning keeps the reader's pick, and a chat that stores none keeps
 * offering the remembered one. A kept mode grants nothing on its own and is validated again
 * against the targets of whichever later turn uses it.
 */
export function getCodeApprovalPreservedFields(
  policies: readonly AttachedCodeEnvironmentPolicySettings[],
  approvalsEnabled = true,
): Array<'codeApprovalMode'> {
  return makesNoCodeApprovalDecision(policies, approvalsEnabled) ? ['codeApprovalMode'] : [];
}

function exactToolMatcher(toolNames: ReadonlySet<string>): string {
  return `^(?:${Array.from(toolNames, (name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})$`;
}

/** Describe only the BYOM hook branches that can actually return `ask` during admission. */
export function buildAttachedCodeEnvironmentAdmissionHooks(
  attachedAgentIds: ReadonlySet<string>,
  settingsByAgentId: ReadonlyMap<string, AttachedCodeEnvironmentPolicySettings> = new Map(),
  mode?: CodeApprovalMode,
  /** Machines a parent may route an agent to per call; any of them that asks can pause. */
  routePoliciesByAgentId: ReadonlyMap<
    string,
    readonly AttachedCodeEnvironmentPolicySettings[]
  > = new Map(),
): ResolvedToolApprovalHook[] {
  const hook = createAttachedCodeEnvironmentPolicyHook(attachedAgentIds, settingsByAgentId, mode);
  const hooks: ResolvedToolApprovalHook[] = [];
  const askLifecycleAgents = new Set<string>();
  const askFileAgents = new Set<string>();
  const askCommandAgents = new Set<string>();
  const skillAuthoringAgents = new Set<string>();
  for (const agentId of attachedAgentIds) {
    const routePolicies = routePoliciesByAgentId.get(agentId) ?? [];
    const policies = routePolicies.length > 0 ? routePolicies : [settingsByAgentId.get(agentId)];
    const asks = (category: PermissionCategory): boolean =>
      policies.some((policy) => permissionDecision(policy, category, mode) === 'ask');
    if (asks('fileWrite')) askFileAgents.add(agentId);
    if (asks('commandExecution')) askCommandAgents.add(agentId);
    if (
      policies.some(
        (policy) =>
          policy?.worktreeLifecycleAvailable === true &&
          (permissionDecision(policy, 'fileWrite', mode) === 'ask' ||
            permissionDecision(policy, 'commandExecution', mode) === 'ask'),
      )
    )
      askLifecycleAgents.add(agentId);
    if (policies.some((policy) => policy?.skillAuthoringAvailable === true)) {
      skillAuthoringAgents.add(agentId);
    }
  }
  if (askFileAgents.size > 0) {
    hooks.push({
      hook,
      matcher: exactToolMatcher(BYOM_FILE_WRITE_TOOLS),
      agentIds: askFileAgents,
      toolNames: [...BYOM_FILE_WRITE_TOOLS],
    });
  }
  if (askCommandAgents.size > 0) {
    hooks.push({
      hook,
      matcher: exactToolMatcher(BYOM_COMMAND_EXECUTION_TOOLS),
      agentIds: askCommandAgents,
      toolNames: [...BYOM_COMMAND_EXECUTION_TOOLS],
    });
  }
  if (askLifecycleAgents.size > 0) {
    hooks.push({
      hook,
      matcher: exactToolMatcher(new Set(WORKTREE_LIFECYCLE_TOOLS)),
      agentIds: askLifecycleAgents,
      toolNames: [...WORKTREE_LIFECYCLE_TOOLS],
    });
  }
  if (skillAuthoringAgents.size > 0) {
    hooks.push({
      hook,
      matcher: exactToolMatcher(new Set([CREATE_FILE_TOOL_NAME, EDIT_FILE_TOOL_NAME])),
      agentIds: skillAuthoringAgents,
      toolNames: [CREATE_FILE_TOOL_NAME, EDIT_FILE_TOOL_NAME],
    });
  }
  return hooks;
}

/**
 * Safe default for user-operated code environments. Read-only file and search
 * operations fall through to the run-wide policy; actions that can execute code
 * or modify the workspace require approval for the agent that owns the BYOM route.
 *
 * With `canAsk` off the run has nobody to ask, so a call that needs approval is denied
 * here instead of left for the SDK to block: `allow` and `deny` are unchanged, and an
 * `ask` can only become a `deny`.
 */
export function createAttachedCodeEnvironmentPolicyHook(
  attachedAgentIds: ReadonlySet<string>,
  settingsByAgentId: ReadonlyMap<string, AttachedCodeEnvironmentPolicySettings> = new Map(),
  mode?: CodeApprovalMode,
  canAsk = true,
  /** Reads the mode at each gated call instead of using `mode` (`createLiveCodeApprovalMode`). */
  currentMode?: CurrentCodeApprovalMode,
): HookCallback<'PreToolUse'> {
  const hook = attachedCodeEnvironmentPolicyHook(
    attachedAgentIds,
    settingsByAgentId,
    currentMode ?? (async () => mode),
  );
  if (canAsk) return hook;
  return async (input, signal) => {
    const output = await hook(input, signal);
    if (output.decision !== 'ask') return output;
    return {
      ...output,
      decision: 'deny',
      reason: `${input.toolName} needs approval, and this run cannot wait for one`,
    };
  };
}

function attachedCodeEnvironmentPolicyHook(
  attachedAgentIds: ReadonlySet<string>,
  settingsByAgentId: ReadonlyMap<string, AttachedCodeEnvironmentPolicySettings>,
  currentMode: CurrentCodeApprovalMode,
): HookCallback<'PreToolUse'> {
  return async (input) => {
    const lifecycle = isWorktreeLifecycleTool(input.toolName);
    let category: PermissionCategory | undefined;
    if (lifecycle || BYOM_FILE_WRITE_TOOLS.has(input.toolName)) {
      category = 'fileWrite';
    } else if (BYOM_COMMAND_EXECUTION_TOOLS.has(input.toolName)) {
      category = 'commandExecution';
    }
    if (
      category == null ||
      (input.executingAgentId != null && !attachedAgentIds.has(input.executingAgentId))
    ) {
      return {};
    }
    if (
      category === 'fileWrite' &&
      (input.toolName === CREATE_FILE_TOOL_NAME || input.toolName === EDIT_FILE_TOOL_NAME) &&
      typeof input.toolInput?.path === 'string' &&
      isSkillFilePath(input.toolInput.path) &&
      settingsByAgentId.get(input.executingAgentId ?? '')?.skillAuthoringAvailable !== false
    ) {
      return {
        decision: 'ask',
        reason: `${input.toolName} can modify a persistent LibreChat skill`,
      };
    }
    if (input.executingAgentId == null) {
      return {
        decision: 'deny',
        reason: `${input.toolName} could not be attributed to an attached code environment`,
      };
    }
    const settings = settingsByAgentId.get(input.executingAgentId);
    const mode = await currentMode();
    let decision = permissionDecision(settings, category, mode);
    if (lifecycle && decision !== 'deny') {
      const command = permissionDecision(settings, 'commandExecution', mode);
      if (command === 'deny' || decision === 'allow') decision = command;
    }
    if (decision === 'allow') {
      return { decision };
    }
    return {
      decision,
      reason: `${input.toolName} can modify your attached code environment`,
    };
  };
}
