import { randomUUID, createHash } from 'crypto';
import {
  Constants,
  openAIBaseSchema,
  googleBaseSchema,
  anthropicBaseSchema,
  normalizeServerName,
  reasoningOverrideSchema,
} from 'librechat-data-provider';
import type { Agents, TReasoningOverride, TToolApprovalPolicy } from 'librechat-data-provider';
import type { ToolPolicyConfig } from '@librechat/agents';
import type { MCPToolAlias } from '~/tools/classification';

/**
 * Layered sources that combine into the effective tool-approval policy for a turn.
 *
 * Endpoint policy remains the administrative baseline. Attached code environments
 * also activate LibreChat's built-in BYOM baseline; `agent` and `skills` remain
 * reserved seams for future persisted overrides.
 */
export interface ToolApprovalPolicyLayers {
  /**
   * App/endpoint policy — `endpoints.agents.toolApproval` from librechat.yaml.
   * The baseline, and the sole owner of the `enabled` kill switch.
   */
  endpoint?: TToolApprovalPolicy;
  /**
   * Per-agent override (not yet wired). Layered over `endpoint` to refine
   * `mode`/`allow`/`deny`/`ask`/`reason` for a specific agent. Must NOT flip
   * `enabled` — enablement stays endpoint-level by design.
   */
  agent?: TToolApprovalPolicy;
  /**
   * Skill-contributed policy (not yet wired). May only TIGHTEN — contribute
   * `ask`/`deny` entries — never grant `bypass` or widen `allow`, so a selected
   * skill can never silently auto-approve a tool.
   */
  skills?: TToolApprovalPolicy[];
  /**
   * At least one agent in this run executes in an attached, user-operated environment.
   * Attached environments get LibreChat's safe approval baseline without requiring
   * an administrator to opt the whole endpoint into prompts.
   */
  attachedCodeEnvironment?: boolean;
  /**
   * The run acts under a grant whose owner approves some tools call by call (a scheduled
   * chat). The owner's choice pauses the run without an administrator opting the whole
   * endpoint into prompts; a hook supplies the decisions.
   */
  ownerApproval?: boolean;
  /**
   * Skill learning is enabled and some agent in the run can author skills. Its hook asks
   * before a model write to a skill in `review`, so like `ownerApproval` it turns the policy on
   * in `bypass` mode when the endpoint did not; an endpoint `enabled: false` stays the
   * emergency override, and the write handler then refuses those writes.
   */
  skillLearning?: boolean;
  /**
   * Some agent in the run has a tool only because a skill of a plugin brings it. A hook asks
   * before its first use, so this turns the policy on as `sessionReads` does.
   */
  pluginTools?: boolean;
  /**
   * Tools that ask before each call whatever the endpoint's mode, such as the Agent
   * Builder's write tools (`getAgentBuilderApprovalAsks`). They turn the policy on, in
   * `bypass` mode for every other tool, when the endpoint did not; an endpoint
   * `enabled: false` stays the emergency override.
   */
  asks?: readonly string[];
  /**
   * The run offers the session reads, whose hook asks only about a chat whose agent the owner
   * may not use. Turns the policy on as `asks` does, and asks about no tool by itself.
   */
  sessionReads?: boolean;
}

/**
 * Resolve the effective tool-approval policy for a turn from its layered sources.
 *
 * This is the single seam where policy sources combine, kept out of the run call
 * site so adding per-agent or per-skill policy later is a change to ONE function
 * rather than to `createRun`. Intended precedence once those layers are wired:
 *   - `endpoint` is the baseline and owns the `enabled` kill switch;
 *   - `agent` overrides `mode`/`allow`/`deny`/`ask`/`reason`;
 *   - `skills` may only tighten (add `ask`/`deny`), never loosen.
 *
 * When no endpoint policy is active, BYOM adds `enabled: true, mode: 'bypass'` and
 * an agent-scoped hook supplies its coding decisions. An already-enabled endpoint
 * policy remains the run-wide administrative baseline, including its unmatched-tool
 * mode. An explicit endpoint `enabled: false` remains the administrator emergency
 * override. `asks` are added to an enabled policy's `ask` list; otherwise they alone make
 * a `bypass` policy, so the endpoint's inactive lists and hooks stay off.
 * `agent`/`skills` are accepted but not yet merged.
 */
export function resolveToolApprovalPolicy(
  layers: ToolApprovalPolicyLayers,
): TToolApprovalPolicy | undefined {
  const policy =
    (layers.attachedCodeEnvironment === true ||
      layers.ownerApproval === true ||
      layers.skillLearning === true) &&
    layers.endpoint?.enabled !== true &&
    layers.endpoint?.enabled !== false
      ? { ...layers.endpoint, enabled: true, mode: 'bypass' as const }
      : layers.endpoint;
  const asks = layers.asks ?? [];
  const hooked = layers.sessionReads === true || layers.pluginTools === true;
  if ((asks.length === 0 && !hooked) || policy?.enabled === false) {
    return policy;
  }
  if (isHITLEnabled(policy)) {
    if (asks.length === 0) return policy;
    return { ...policy, ask: [...(policy.ask ?? []), ...asks] };
  }
  return { enabled: true, mode: 'bypass', ask: [...asks] };
}

/**
 * Whether the HITL machinery should run for this policy.
 *
 * HITL remains default-off for the rollout; `enabled: true` is the explicit
 * opt-in. Users wanting "stop asking me" after opting in should use
 * `mode: 'bypass'` instead, which keeps the machinery in place but auto-approves.
 *
 * **Wiring caveat (Slice B):** when this returns `true` and the host passes
 * `humanInTheLoop: { enabled: true }` to `Run.create`, the host MUST also
 * supply `compileOptions.checkpointer` with a durable saver
 * (`LibreChatCheckpointSaver`). Otherwise the SDK installs a process-local
 * `MemorySaver` fallback, which silently breaks resume across worker hops in
 * any multi-process deployment. Pair this predicate with the checkpointer
 * assignment at the `Run.create` call site.
 */
export function isHITLEnabled(
  policy: TToolApprovalPolicy | undefined,
): policy is NonNullable<TToolApprovalPolicy> {
  return policy?.enabled === true;
}

/**
 * Whether the configured policy can structurally return `ask` for any tool.
 *
 * `bypass` and `dontAsk` are non-pausing fallbacks; only an explicit ask rule
 * or a programmatic hook can tighten them to `ask`. A catch-all deny remains
 * non-pausing because deny wins over every hook/rule, while a catch-all allow
 * removes the default mode's unmatched-tool ask fallback. More-specific pattern
 * overlap is intentionally treated conservatively because the run's complete
 * lazy tool surface is not known at admission time.
 */
export function isToolApprovalPauseCapable(
  policy: TToolApprovalPolicy | undefined,
  hasProgrammaticHooks = false,
  toolNames?: readonly string[],
): boolean {
  if (!isHITLEnabled(policy)) {
    return false;
  }
  const enabledPolicy = policy;
  if (toolNames != null) {
    const names = Array.from(new Set(toolNames.filter((name) => name.length > 0)));
    if (names.length === 0) {
      return false;
    }
    return names.some((name) => {
      if (isToolBlockedByApprovalPolicy(enabledPolicy, name)) {
        return false;
      }
      if (hasProgrammaticHooks || matchesToolApprovalPatterns(enabledPolicy.ask, name)) {
        return true;
      }
      if (matchesToolApprovalPatterns(enabledPolicy.allow, name, true)) {
        return false;
      }
      return enabledPolicy.mode !== 'bypass' && enabledPolicy.mode !== 'dontAsk';
    });
  }
  if (policy?.deny?.includes('*')) {
    return false;
  }
  if (hasProgrammaticHooks || (policy?.ask?.length ?? 0) > 0) {
    return true;
  }
  if (policy?.mode === 'bypass' || policy?.mode === 'dontAsk') {
    return false;
  }
  return policy?.allow?.includes('*') !== true;
}

const MCP_PATTERN_PREFIX = 'mcp:';
const UNSUPPORTED_SERVER_CHARS = /[^a-zA-Z0-9_.-]/g;

interface MCPToolApprovalPattern {
  tool: RegExp;
  server: RegExp;
  /** The one runtime key a glob-free entry names. */
  key?: string;
  /** The server glob has optional edge underscores, so it may not grant. */
  widened?: boolean;
}

/** Anchored-glob matcher mirroring the SDK's `createToolPolicyHook` semantics exactly. */
function globToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('^' + escaped.replace(/\*/g, '.*') + '$');
}

/**
 * Matches a globbed server segment against normalized server keys. `normalizeServerName`
 * keeps a name of supported characters as is and otherwise replaces unsupported characters
 * with `_` and trims the name's edges, so which underscores survive at an edge depends on
 * the full name a `*` stands for. Underscores at the glob's edges or beside a `*` are
 * therefore optional, a superset of every key a matching name can produce; `widened`
 * reports that the glob has any, and such a glob may only tighten, never grant.
 */
function serverGlobToRegex(server: string): { regex: RegExp; widened: boolean } {
  const parts = server.split('*').map((part) => part.replace(UNSUPPORTED_SERVER_CHARS, '_'));
  let widened = false;
  const source = parts.map((part) => {
    const match = /^(_*)(.*?)(_*)$/.exec(part);
    const [, lead = '', body = part, trail = ''] = match ?? [];
    widened ||= lead.length > 0 || trail.length > 0;
    const escaped = body.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    return `${lead ? '_*' : ''}${escaped}${trail ? '_*' : ''}`;
  });
  return { regex: new RegExp('^' + source.join('.*') + '$'), widened };
}

/**
 * Parses the documented `mcp:<server>:<tool>` form. Server names may contain `:` and MCP
 * tool names may not, so the tool is the last segment. Anything else is a plain glob.
 */
function parseMCPToolApprovalPattern(pattern: string): MCPToolApprovalPattern | undefined {
  if (!pattern.startsWith(MCP_PATTERN_PREFIX)) {
    return undefined;
  }
  const rest = pattern.slice(MCP_PATTERN_PREFIX.length);
  const separator = rest.lastIndexOf(':');
  if (separator <= 0 || separator === rest.length - 1) {
    return undefined;
  }
  const server = rest.slice(0, separator);
  const tool = rest.slice(separator + 1);
  if (server.includes('*')) {
    const { regex, widened } = serverGlobToRegex(server);
    return { tool: globToRegex(tool), server: regex, widened };
  }
  const serverKey = normalizeServerName(server);
  return {
    tool: globToRegex(tool),
    server: globToRegex(serverKey),
    ...(tool.includes('*') ? {} : { key: `${tool}${Constants.mcp_delimiter}${serverKey}` }),
  };
}

/**
 * Whether one policy entry matches a runtime tool name. An `mcp:<server>:<tool>` entry is
 * matched per segment against `<tool>_mcp_<server>`, never as one glob, so `*` cannot
 * cross the server boundary. A glob-free entry names exactly one key. A key with several
 * `_mcp_` delimiters is otherwise ambiguous without the server registry (the tool or the
 * server name may contain the delimiter), so a globbed `grant` (an `allow` entry) never
 * matches it, while `ask` and `deny` entries match at any delimiter and so err toward
 * review or refusal. A server glob with optional edge underscores never grants either.
 */
function matchesToolApprovalPattern(pattern: string, toolName: string, grant: boolean): boolean {
  const mcp = parseMCPToolApprovalPattern(pattern);
  if (!mcp) {
    return globToRegex(pattern).test(toolName);
  }
  if (mcp.key != null) {
    return mcp.key === toolName;
  }
  const delimiter = Constants.mcp_delimiter;
  const first = toolName.indexOf(delimiter);
  if (grant && (mcp.widened === true || toolName.indexOf(delimiter, first + 1) !== -1)) {
    return false;
  }
  for (let index = first; index !== -1; index = toolName.indexOf(delimiter, index + 1)) {
    if (index === 0) {
      continue;
    }
    const tool = toolName.slice(0, index);
    const server = toolName.slice(index + delimiter.length);
    if (mcp.tool.test(tool) && mcp.server.test(server)) {
      return true;
    }
  }
  return false;
}

/** Whether any entry of one policy list matches a runtime tool name; see `matchesToolApprovalPattern`. */
export function matchesToolApprovalPatterns(
  patterns: readonly string[] | undefined,
  toolName: string,
  grant = false,
): boolean {
  return patterns?.some((pattern) => matchesToolApprovalPattern(pattern, toolName, grant)) === true;
}

/**
 * The SDK globs every entry against the whole tool name, which cannot express a server
 * boundary. For one concrete call, each `mcp:` entry becomes that tool's literal name when
 * it matches and is dropped when it does not, so the SDK decides exactly as the local
 * matchers predict.
 */
function resolveToolApprovalPatterns(
  patterns: string[] | undefined,
  toolName: string,
  grant: boolean,
): string[] | undefined {
  if (!patterns?.some((pattern) => parseMCPToolApprovalPattern(pattern) != null)) {
    return patterns;
  }
  const resolved: string[] = [];
  for (const pattern of patterns) {
    if (parseMCPToolApprovalPattern(pattern) == null) {
      resolved.push(pattern);
    } else if (matchesToolApprovalPattern(pattern, toolName, grant)) {
      resolved.push(toolName);
    }
  }
  return resolved;
}

/** Whether an enabled static policy unconditionally denies one concrete tool name. */
export function isToolDeniedByApprovalPolicy(
  policy: TToolApprovalPolicy | undefined,
  toolName: string,
): boolean {
  return isHITLEnabled(policy) && matchesToolApprovalPatterns(policy.deny, toolName);
}

/** Static deny, including the unmatched `dontAsk` fallback, cannot be tightened into review. */
export function isToolBlockedByApprovalPolicy(
  policy: TToolApprovalPolicy | undefined,
  toolName: string,
): boolean {
  if (!isHITLEnabled(policy)) return false;
  if (isToolDeniedByApprovalPolicy(policy, toolName)) return true;
  if (policy.mode !== 'dontAsk') return false;
  return (
    !matchesToolApprovalPatterns(policy.ask, toolName) &&
    !matchesToolApprovalPatterns(policy.allow, toolName, true)
  );
}

/**
 * Extends each `toolApproval` pattern list with the names of tools whose
 * OTHER spelling matches, so admin YAML keeps applying when a tool's key
 * spelling changed in either direction: patterns written against pre-strip
 * upstream naming reach the stripped instances (a non-matching `deny` would
 * otherwise FAIL OPEN), and patterns written against the current catalog
 * naming reach legacy-named instances retained by unedited agents. Healing
 * is list-level (literal names appended, patterns never rewritten), so
 * `deny`/`ask`/`allow` precedence semantics are unchanged, and a name
 * already matched by its own list is skipped. The two names of an action's
 * tool share `deny` and `ask` only.
 */
export function healToolApprovalPolicy(
  policy: TToolApprovalPolicy | undefined,
  aliases: readonly MCPToolAlias[],
): TToolApprovalPolicy | undefined {
  if (!policy || aliases.length === 0) {
    return policy;
  }
  const healList = (patterns: string[] | undefined, grant = false): string[] | undefined => {
    if (!patterns || patterns.length === 0) {
      return patterns;
    }
    const appended: string[] = [];
    for (const { name, aliasName, present } of aliases) {
      if (grant && present != null) continue;
      if (name === aliasName || matchesToolApprovalPatterns(patterns, name, grant)) {
        continue;
      }
      if (matchesToolApprovalPatterns(patterns, aliasName, grant)) {
        appended.push(name);
      }
    }
    return appended.length > 0 ? [...patterns, ...appended] : patterns;
  };
  return {
    ...policy,
    allow: healList(policy.allow, true),
    deny: healList(policy.deny),
    ask: healList(policy.ask),
  };
}

/**
 * Map a LibreChat tool-approval policy to the SDK's `ToolPolicyConfig`.
 *
 * Returns `undefined` when there's nothing to configure (so the SDK's own
 * defaults apply). The `enabled` field is LibreChat-only and stripped here;
 * it's consumed separately via {@link isHITLEnabled} to gate the SDK opt-out.
 * Pass the called tool's name so `mcp:<server>:<tool>` entries resolve for it.
 */
export function mapToolApprovalPolicy(
  policy: TToolApprovalPolicy | undefined,
  toolName?: string,
): ToolPolicyConfig | undefined {
  if (!policy) {
    return undefined;
  }
  const config: ToolPolicyConfig = {};
  if (policy.mode) {
    config.mode = policy.mode;
  }
  const resolve = (patterns: string[] | undefined, grant = false) =>
    toolName == null ? patterns : resolveToolApprovalPatterns(patterns, toolName, grant);
  const allow = resolve(policy.allow, true);
  const deny = resolve(policy.deny);
  const ask = resolve(policy.ask);
  if (allow && allow.length > 0) {
    config.allow = allow;
  }
  if (deny && deny.length > 0) {
    config.deny = deny;
  }
  if (ask && ask.length > 0) {
    config.ask = ask;
  }
  if (policy.reason) {
    config.reason = policy.reason;
  }
  return Object.keys(config).length > 0 ? config : undefined;
}

/** The policy for a call that has nothing to approve: what is denied stays denied. */
export function keepOnlyDenials(
  policy: TToolApprovalPolicy | undefined,
): TToolApprovalPolicy | undefined {
  return policy && { ...policy, mode: 'bypass', allow: undefined, ask: undefined };
}

/** Require one uniquely identified review policy for every paused tool call. */
export function isToolApprovalPayloadValid(payload: Agents.ToolApprovalInterruptPayload): boolean {
  if (payload.action_requests.length !== payload.review_configs.length) {
    return false;
  }

  const requestedIds = new Set<string>();
  for (const request of payload.action_requests) {
    if (
      typeof request.tool_call_id !== 'string' ||
      request.tool_call_id.length === 0 ||
      requestedIds.has(request.tool_call_id)
    ) {
      return false;
    }
    requestedIds.add(request.tool_call_id);
  }

  const reviewedIds = new Set<string>();
  for (const config of payload.review_configs) {
    if (
      typeof config.tool_call_id !== 'string' ||
      config.tool_call_id.length === 0 ||
      reviewedIds.has(config.tool_call_id)
    ) {
      return false;
    }
    if (!requestedIds.has(config.tool_call_id)) {
      return false;
    }
    reviewedIds.add(config.tool_call_id);
  }

  return true;
}

/** Job-context fields wrapped around a {@link Agents.HumanInterruptPayload}. */
export interface PendingActionContext {
  streamId: string;
  conversationId?: string;
  /** Stable per-turn identifier (e.g. responseMessageId or LangGraph checkpoint_ns). */
  runId?: string;
  responseMessageId?: string;
  /** Optional TTL (ms). When set, `expiresAt = createdAt + ttlMs`. */
  ttlMs?: number;
  /** Optional absolute upper bound inherited from an enclosing event binding. */
  expiresAt?: Date | string | number;
  /** Override actionId; defaults to a fresh uuid. */
  actionId?: string;
  /** SDK interrupt id (`RunInterruptResult.interruptId`) for cross-process resume. */
  interruptId?: string;
  /** LangGraph `thread_id` (`RunInterruptResult.threadId`) for cross-process resume. */
  threadId?: string;
  /** Server-only project context key captured at pause time. */
  projectContextKey?: string;
  /** Fingerprint of the graph-determining request fields; see {@link computeAgentRequestFingerprint}. */
  requestFingerprint?: string;
  /** Current fingerprint; the legacy field remains populated for rolling-deploy compatibility. */
  requestFingerprintV2?: string;
  /** Graph-determining fields to replay on resume; see {@link RESUME_CONTEXT_KEYS}. */
  resumeContext?: Record<string, unknown>;
  resumeAgentIds?: string[];
  /** See `Agents.PendingAction.heldCredits`. */
  heldCredits?: number;
  /** Opaque server-only binding to the stateful code targets selected at pause time. */
  codeExecutionBinding?: Agents.CodeExecutionApprovalBinding;
  /** Server-only alias pairs of the offered "Always allow" tools; see `collectAllowAlwaysAliases`. */
  toolApprovalAliases?: Agents.PendingAction['toolApprovalAliases'];
  /** Server-only paused remote A2A tasks to cancel if this pause is stopped or expires. */
  a2aPausedTasks?: Agents.PendingAction['a2aPausedTasks'];
}

/** Request fields that decide which agent/graph + tool set a turn runs. */
export interface AgentRequestFingerprintFields {
  endpoint?: string | null;
  endpointType?: string | null;
  agent_id?: string | null;
  model?: string | null;
  spec?: string | null;
  /** Ephemeral agents derive their system instructions from this; pin it too. */
  promptPrefix?: string | null;
  ephemeralAgent?: Record<string, unknown> | null;
  codeApprovalMode?: string | null;
  codeEnvironmentMode?: string | null;
  codeWorkspaces?: unknown;
}

/** Stable, order-independent serialization of the ephemeral capability config. */
function normalizeEphemeralAgent(ephemeral: Record<string, unknown> | null | undefined): unknown {
  if (ephemeral == null || typeof ephemeral !== 'object') {
    return null;
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(ephemeral).sort()) {
    const value = ephemeral[key];
    out[key] = Array.isArray(value) ? [...value].sort() : value;
  }
  return out;
}

/**
 * Fingerprint the request fields that determine which agent/graph + tool set a turn
 * runs. Persisted on the pending action at pause time and recomputed on resume; a
 * mismatch means the resume would rebuild a DIFFERENT graph. This is the guard that
 * catches an ephemeral-agent config swap — those have an undefined `agent_id`, so the
 * id check alone can't tell two ephemeral configs apart.
 */
/**
 * Request fields that determine the agent/graph + tool set, persisted with the pending
 * action so the resume can REPLAY them server-side. The client can't reliably re-send
 * these after a reload (e.g. the ephemeralAgent state resets), so replaying them from
 * the job guarantees the rebuilt run is the SAME graph the pause used — durable resume
 * works across reloads/replicas, and a crafted resume can't swap the tool set.
 */
export const RESUME_CONTEXT_KEYS = [
  'endpoint',
  'endpointType',
  'agent_id',
  'spec',
  'model',
  'promptPrefix',
  'ephemeralAgent',
  'codeApprovalMode',
  // A choice of the owner that is newer than the mode outlives the turn, also past a pause.
  'codeApprovalModeSentAt',
  'codeEnvironmentMode',
  // The selected attached workspace determines the code tools' execution root and
  // operation ceiling. Pin it across every pause type so a reload or crafted resume
  // cannot rebuild the graph against a different directory.
  'codeWorkspaces',
  // The agents build reads addedConvo into endpointOption to add parallel/secondary
  // agents; the resume POST can't reconstruct it, so replay it from the paused request.
  'addedConvo',
  // Feeds temporal prompt vars ({{current_datetime}} etc.) via initializeAgent. The
  // resume POST omits it, so without replay a different-tz client (or none) compiles a
  // different system prompt than the paused graph. Replay-only — not in the fingerprint.
  'timezone',
  // Manually-selected skills union their allowed-tools into the tool set before tools
  // load (initializeAgent → resolveManualSkills), so they're graph-determining. The
  // resume POST can't reliably re-send them after a reload; replay them, and the
  // delete-absent half of applyResumeContext stops a crafted resume from injecting a
  // different skill's tools (manualSkills isn't covered by the fingerprint). Replay-only.
  // (alwaysAppliedSkills is NOT here — it's resolved server-side from the DB, not req.body.)
  'manualSkills',
  // The one-shot reasoning selection is generation-determining and must
  // survive a HITL continuation across reloads/replicas.
  'reasoningOverride',
  // Graph-determining for ephemeral agents: `loadEphemeralAgent` encodes the agent id
  // (and thus the LangGraph node name / HITL checkpoint namespace) from
  // `sender = modelLabel ?? modelSpec.label ?? …`. `modelLabel` is stripped from the
  // RESOLVED llmConfig captured at pause (sanitizeResumeModelParameters reads the
  // initialized agent's model_parameters), so without replaying the original request
  // value the resumed id falls back to modelSpec.label → a DIFFERENT id → the interrupt
  // checkpoint (namespaced by the paused id) can't be re-entered → empty-graph resume
  // (#14253). It rides top-level on req.body and flows into model_parameters via the
  // build spread, so replaying it here restores the stable id. Replay-only.
  'modelLabel',
] as const;

export type ResumeContext = Partial<Record<(typeof RESUME_CONTEXT_KEYS)[number], unknown>> & {
  /** Resolved model params captured at pause (sanitized); replayed by the resume route. */
  model_parameters?: Record<string, unknown>;
  /** Original conversation values hidden from the provider runtime override. */
  reasoningOverrideBase?: {
    key: TReasoningOverride['key'];
    hadValue: boolean;
    value?: unknown;
    thinkingHadValue?: boolean;
    thinkingValue?: unknown;
  };
};

/** Exact (lowercased) parameter keys that carry credentials or server transport config. */
const SENSITIVE_PARAM_KEYS = new Set([
  'auth',
  'authoptions',
  'auth_options',
  'token',
  'accesstoken',
  'access_token',
  'refreshtoken',
  'refresh_token',
  'idtoken',
  'id_token',
  'sessiontoken',
  'session_token',
  'configuration',
  'client',
  'clientoptions',
  'client_options',
  'fetchoptions',
  'fetch_options',
  'fetch',
  'httpagent',
  'httpsagent',
  'callbacks',
  'endpoint',
  'endpointhost',
  'endpoint_host',
]);

/** Key fragments matched anywhere in a (lowercased) key, e.g. `azureOpenAIApiKey`. */
const SENSITIVE_PARAM_KEY_FRAGMENTS = [
  'apikey',
  'api_key',
  'api-key',
  'apiurl',
  'api_url',
  'api-url',
  'secret',
  'password',
  'credential',
  'authorization',
  'azureopenai',
  'header',
  'proxy',
  'baseurl',
  'base_url',
  'basepath',
  'base_path',
];

function isSensitiveParamKey(key: string): boolean {
  const normalized = key.toLowerCase();
  if (SENSITIVE_PARAM_KEYS.has(normalized)) {
    return true;
  }
  return SENSITIVE_PARAM_KEY_FRAGMENTS.some((fragment) => normalized.includes(fragment));
}

/** Bounded recursion guard for pathological / cyclic parameter graphs. */
const MAX_SANITIZE_DEPTH = 8;

function sanitizeParamValue(value: unknown, depth: number): unknown {
  if (typeof value === 'function') {
    return undefined;
  }
  if (Array.isArray(value)) {
    return depth >= MAX_SANITIZE_DEPTH
      ? undefined
      : value.map((item) => sanitizeParamValue(item, depth + 1));
  }
  if (value != null && typeof value === 'object') {
    if (depth >= MAX_SANITIZE_DEPTH) {
      return undefined;
    }
    const sanitized: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveParamKey(key) || typeof child === 'function') {
        continue;
      }
      sanitized[key] = sanitizeParamValue(child, depth + 1);
    }
    return sanitized;
  }
  return value;
}

/**
 * The resolved Anthropic `thinking` parameter is a provider-format object
 * (`{ type: 'enabled' | 'disabled' | 'adaptive', budget_tokens? }`) for Opus/Sonnet
 * 4+, but the request body — and the compact-convo schema (`thinking: z.boolean()`)
 * that the resume replay is validated against — expects the UI form. A stray object
 * fails that field, and the schema's `.catch(() => ({}))` drops the WHOLE parse
 * (`model`/`spec` included), surfacing as `missing_model` on resume of a
 * custom-endpoint ephemeral agent (#14253). Convert it back to
 * `{ thinking: boolean, thinkingBudget?, thinkingDisplay? }` so the replayed params
 * round-trip cleanly (an explicit `display: 'omitted'` choice survives too).
 */
function normalizeThinkingParam(params: Record<string, unknown>): void {
  const thinking = params.thinking;
  if (thinking == null || typeof thinking !== 'object' || Array.isArray(thinking)) {
    return;
  }
  const {
    type,
    display,
    budget_tokens: budget,
  } = thinking as {
    type?: unknown;
    display?: unknown;
    budget_tokens?: unknown;
  };
  params.thinking = type !== 'disabled';
  if (params.thinkingBudget == null && typeof budget === 'number') {
    params.thinkingBudget = budget;
  }
  if (params.thinkingDisplay == null && typeof display === 'string') {
    params.thinkingDisplay = display;
  }
}

/**
 * A non-default adaptive-thinking effort resolves into
 * `invocationKwargs.output_config.effort` (see `configureReasoning`), while the
 * request-body schema only accepts a top-level `effort`. Lift it back so the resumed
 * turn keeps the paused run's effort, and drop `invocationKwargs` entirely — it's
 * resolved transport config the compact-convo schema would discard anyway.
 */
function normalizeEffortParam(params: Record<string, unknown>): void {
  const kwargs = params.invocationKwargs as { output_config?: { effort?: unknown } } | undefined;
  if (kwargs == null || typeof kwargs !== 'object') {
    return;
  }
  const effort = kwargs.output_config?.effort;
  if (params.effort == null && typeof effort === 'string') {
    params.effort = effort;
  }
  delete params.invocationKwargs;
}

/**
 * Strip credentials and server transport config from resolved model parameters before
 * they are persisted for resume replay. The initialized agent's `model_parameters` are
 * the resolved `llmConfig` — they carry provider secrets (`apiKey`, Azure key names,
 * Google `authOptions`, Bedrock `credentials`) and gateway config (`configuration`,
 * headers, base URLs). Resume re-resolves all of those server-side from env/config, so
 * only the user-level generation params (temperature, max tokens, custom endpoint
 * params, …) need to survive the round trip. Provider-format params that conflict with
 * the request-body schema on replay are normalized back to the UI form (see
 * {@link normalizeThinkingParam}).
 */
export function sanitizeResumeModelParameters(
  params: unknown,
): Record<string, unknown> | undefined {
  if (params == null || typeof params !== 'object' || Array.isArray(params)) {
    return undefined;
  }
  const sanitized = sanitizeParamValue(params, 0) as Record<string, unknown>;
  normalizeThinkingParam(sanitized);
  normalizeEffortParam(sanitized);
  return sanitized;
}

/** Bedrock body params its compact schema accepts; hand-listed because
 *  `bedrockInputSchema` wraps the pick in a transform, hiding `.shape`. */
const BEDROCK_PARAM_KEYS = [
  'region',
  'system',
  'maxTokens',
  'reasoning_effort',
  'additionalModelRequestFields',
];

/** Schema-accepted keys owned elsewhere: replayed via {@link RESUME_CONTEXT_KEYS}
 *  (`model`, `spec`, `promptPrefix`, `modelLabel`) or derived server-side / identity
 *  fields the resume request must keep as its own. */
const RESUME_PARAM_EXCLUDED = new Set([
  'model',
  'spec',
  'iconURL',
  'greeting',
  'modelLabel',
  'promptPrefix',
  'chatProjectId',
]);

/**
 * Request-body generation params worth replaying on resume: the union of the
 * compact-convo schemas' fields. Only these keys can influence the rebuilt run —
 * `buildOptions` derives `model_parameters` from the PARSED body, and
 * `parseCompactConvo` strips everything else.
 */
const RESUME_PARAM_KEYS: string[] = Array.from(
  new Set(
    [openAIBaseSchema, anthropicBaseSchema, googleBaseSchema]
      .flatMap((schema) => Object.keys(schema.shape))
      .concat(BEDROCK_PARAM_KEYS),
  ),
).filter((key) => !RESUME_PARAM_EXCLUDED.has(key));

/**
 * Capture the model parameters to replay on resume. The paused request body is the
 * primary source — its fields are UI-form by construction (they already round-tripped
 * `parseCompactConvo` on the original turn), so replaying them can't trip the schema.
 * The resolved llmConfig only fills gaps: it's provider-format, where params are
 * renamed (`maxOutputTokens` → `maxTokens`, `top_p` → `topP`), relocated
 * (`effort` → `invocationKwargs`), or retyped (`thinking` → object) — the schema
 * silently drops or, worse, fails on them (see the `normalize*` helpers, #14253).
 */
export function captureResumeModelParameters(
  body: Record<string, unknown> | undefined | null,
  resolvedParams: unknown,
): Record<string, unknown> | undefined {
  const captured = sanitizeResumeModelParameters(resolvedParams) ?? {};
  if (body != null && typeof body === 'object') {
    for (const key of RESUME_PARAM_KEYS) {
      if (body[key] !== undefined) {
        captured[key] = sanitizeParamValue(body[key], 1);
      }
    }
    const reasoningOverride = reasoningOverrideSchema.safeParse(body.reasoningOverride);
    if (reasoningOverride.success) {
      captured[reasoningOverride.data.key] = reasoningOverride.data.value;
      if (
        reasoningOverride.data.key === 'effort' ||
        reasoningOverride.data.key === 'thinkingLevel' ||
        reasoningOverride.data.key === 'thinkingBudget'
      ) {
        captured.thinking = true;
      }
    }
  }
  return Object.keys(captured).length > 0 ? captured : undefined;
}

/** Extract the graph-determining fields from a request body, and the trusted reasoning
 *  snapshot when the request resolved one, for durable replay. */
export function pickResumeContext(
  body: Record<string, unknown> | undefined | null,
  reasoningOverrideBase?: ResumeContext['reasoningOverrideBase'] | null,
): ResumeContext {
  const ctx: ResumeContext =
    reasoningOverrideBase != null ? { reasoningOverrideBase: { ...reasoningOverrideBase } } : {};
  if (body == null) {
    return ctx;
  }
  for (const key of RESUME_CONTEXT_KEYS) {
    if (body[key] !== undefined) {
      ctx[key] = body[key];
    }
  }
  return ctx;
}

/**
 * Replay a persisted resume context onto a request body so the rebuilt run matches the
 * paused one. Every graph-determining field is forced to the persisted value: a key the
 * context HAS overwrites whatever the client sent; a key it LACKS is deleted from the
 * body. The delete is the security half — without it, a field the paused turn never
 * carried (e.g. `addedConvo`, which {@link computeAgentRequestFingerprint} does NOT
 * cover) could be injected by a crafted resume to rebuild the paused single-agent
 * checkpoint as a different multi-agent graph/tool set.
 */
export function applyResumeContext(
  body: Record<string, unknown> | undefined | null,
  ctx: ResumeContext | undefined | null,
): void {
  if (body == null || ctx == null) {
    return;
  }
  for (const key of RESUME_CONTEXT_KEYS) {
    if (ctx[key] !== undefined) {
      body[key] = ctx[key];
    } else {
      delete body[key];
    }
  }
}

/**
 * Restore a paused turn onto its resume request: the graph-determining body fields, the
 * trusted reasoning-override snapshot that keeps a request-scoped override out of saved
 * conversation defaults, and the resolved generation parameters.
 */
export function applyResumeRequest(
  req: {
    body?: Record<string, unknown> | null;
    reasoningOverrideBase?: ResumeContext['reasoningOverrideBase'];
    resumeReplayed?: boolean;
  },
  ctx: ResumeContext | undefined | null,
): void {
  applyResumeContext(req.body, ctx);
  if (ctx != null) {
    /* Marks the request as carrying trusted server state rather than fresh
     * client input: a replayed `reasoningOverride` that no longer validates
     * (the endpoint's reasoning config changed between pause and resume) is
     * degraded rather than rejected, because a 400 would brick the checkpoint. */
    req.resumeReplayed = true;
  }
  if (ctx?.reasoningOverrideBase != null) {
    req.reasoningOverrideBase = { ...ctx.reasoningOverrideBase };
  }
  applyResumeModelParameters(req.body, ctx?.model_parameters);
}

/** Request-envelope fields that resolved provider params must never replace. */
const RESUME_REQUEST_CONTROL_KEYS = new Set<string>([
  ...RESUME_CONTEXT_KEYS,
  'conversationId',
  'generationCreatedAt',
  'generationProtocolVersion',
  'actionId',
  'decisions',
  'resumeCodeApprovalMode',
  'answer',
  'answers',
  'isTemporary',
]);

/**
 * Replay captured generation parameters without allowing provider configuration to
 * replace routing, graph identity, or resume-action fields. This guard also makes
 * pending actions captured by older versions safe to resume after an upgrade.
 */
export function applyResumeModelParameters(
  body: Record<string, unknown> | undefined | null,
  params: unknown,
): void {
  if (body == null || params == null || typeof params !== 'object' || Array.isArray(params)) {
    return;
  }
  for (const [key, value] of Object.entries(params as Record<string, unknown>)) {
    if (!RESUME_REQUEST_CONTROL_KEYS.has(key)) {
      body[key] = value;
    }
  }
}

export function computeAgentRequestFingerprint(fields: AgentRequestFingerprintFields): string {
  const canonical = JSON.stringify({
    endpoint: fields.endpoint ?? null,
    endpointType: fields.endpointType ?? null,
    agent_id: fields.agent_id ?? null,
    model: fields.model ?? null,
    spec: fields.spec ?? null,
    promptPrefix: fields.promptPrefix ?? null,
    ephemeralAgent: normalizeEphemeralAgent(fields.ephemeralAgent),
    ...(Object.prototype.hasOwnProperty.call(fields, 'codeApprovalMode')
      ? { codeApprovalMode: fields.codeApprovalMode ?? null }
      : {}),
    ...(Object.prototype.hasOwnProperty.call(fields, 'codeEnvironmentMode')
      ? { codeEnvironmentMode: fields.codeEnvironmentMode ?? null }
      : {}),
    ...(Object.prototype.hasOwnProperty.call(fields, 'codeWorkspaces')
      ? { codeWorkspaces: fields.codeWorkspaces ?? null }
      : {}),
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * Fingerprint understood by replicas predating conversation-owned code environments.
 * Writers retain it in `requestFingerprint` while also storing the stricter current
 * fingerprint, allowing either replica generation to resume safely during a rollout.
 */
export function computeLegacyAgentRequestFingerprint(
  fields: AgentRequestFingerprintFields,
): string {
  const canonical = JSON.stringify({
    endpoint: fields.endpoint ?? null,
    endpointType: fields.endpointType ?? null,
    agent_id: fields.agent_id ?? null,
    model: fields.model ?? null,
    spec: fields.spec ?? null,
    promptPrefix: fields.promptPrefix ?? null,
    ephemeralAgent: normalizeEphemeralAgent(fields.ephemeralAgent),
    ...(Object.prototype.hasOwnProperty.call(fields, 'codeApprovalMode')
      ? { codeApprovalMode: fields.codeApprovalMode ?? null }
      : {}),
    ...(Object.prototype.hasOwnProperty.call(fields, 'codeWorkspaces')
      ? { codeWorkspaces: fields.codeWorkspaces ?? null }
      : {}),
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * Wrap a HumanInterruptPayload (from the SDK or synthesized locally) as a
 * {@link Agents.PendingAction} record persisted with the job.
 *
 * Accepts both interrupt categories (`tool_approval` and `ask_user_question`)
 * via the discriminated union — the host doesn't need to branch.
 */
export function buildPendingAction(
  payload: Agents.HumanInterruptPayload,
  ctx: PendingActionContext,
): Agents.PendingAction {
  if (payload.type === 'tool_approval' && !isToolApprovalPayloadValid(payload)) {
    throw new Error('Invalid tool approval payload');
  }
  const createdAt = Date.now();
  const ttlExpiresAt = typeof ctx.ttlMs === 'number' ? createdAt + ctx.ttlMs : undefined;
  let absoluteExpiresAt: number | undefined;
  if (typeof ctx.expiresAt === 'number') {
    absoluteExpiresAt = ctx.expiresAt;
  } else if (ctx.expiresAt instanceof Date) {
    absoluteExpiresAt = ctx.expiresAt.getTime();
  } else if (typeof ctx.expiresAt === 'string') {
    absoluteExpiresAt = new Date(ctx.expiresAt).getTime();
  }
  const finiteAbsoluteExpiresAt = Number.isFinite(absoluteExpiresAt)
    ? absoluteExpiresAt
    : undefined;
  let expiresAt = ttlExpiresAt;
  if (finiteAbsoluteExpiresAt != null) {
    expiresAt =
      ttlExpiresAt == null
        ? finiteAbsoluteExpiresAt
        : Math.min(ttlExpiresAt, finiteAbsoluteExpiresAt);
  }
  return {
    actionId: ctx.actionId ?? randomUUID(),
    streamId: ctx.streamId,
    conversationId: ctx.conversationId,
    runId: ctx.runId,
    responseMessageId: ctx.responseMessageId,
    payload,
    createdAt,
    expiresAt,
    interruptId: ctx.interruptId,
    threadId: ctx.threadId,
    projectContextKey: ctx.projectContextKey,
    requestFingerprint: ctx.requestFingerprint,
    requestFingerprintV2: ctx.requestFingerprintV2,
    resumeContext: ctx.resumeContext,
    resumeAgentIds: ctx.resumeAgentIds,
    ...(ctx.heldCredits == null ? {} : { heldCredits: ctx.heldCredits }),
    codeExecutionBinding: ctx.codeExecutionBinding,
    toolApprovalAliases: ctx.toolApprovalAliases,
    ...(ctx.a2aPausedTasks?.length ? { a2aPausedTasks: ctx.a2aPausedTasks } : {}),
  };
}

/**
 * Client-facing projection of a pending action. `projectContextKey`, `requestFingerprint`,
 * `resumeContext`, `heldCredits`, `codeExecutionBinding`, and `toolApprovalAliases` are server-only
 * replay state. `resumeContext`
 * carries resolved model parameters, so every copy that leaves the server (SSE, status,
 * resume state) must go through this. The full record stays in the job store for resume.
 */
export function toClientPendingAction(
  pendingAction: Agents.PendingAction | undefined | null,
): Agents.PendingAction | undefined {
  if (pendingAction == null) {
    return undefined;
  }
  const {
    projectContextKey: _projectContextKey,
    requestFingerprint: _requestFingerprint,
    requestFingerprintV2: _requestFingerprintV2,
    resumeContext,
    resumeAgentIds: _resumeAgentIds,
    heldCredits: _heldCredits,
    codeExecutionBinding: _codeExecutionBinding,
    toolApprovalBindings: _toolApprovalBindings,
    pluginToolBindings: _pluginToolBindings,
    pluginToolAnswers: _pluginToolAnswers,
    toolApprovalAliases: _toolApprovalAliases,
    a2aPausedTasks: _a2aPausedTasks,
    ...clientSafe
  } = pendingAction;
  const agent = resumeContext?.agent_id;
  return typeof agent === 'string' && agent !== ''
    ? { ...clientSafe, resumeAgentId: agent }
    : clientSafe;
}

/**
 * Exempt `ask_user_question` from the tool-approval prompt unless the admin
 * mentioned it EXPLICITLY (in `allow`, `ask`, or `deny`). With approval enabled
 * in its default prompt-everything mode, the ask tool would otherwise trigger
 * an approval card for the act of asking a question — a double pause with no
 * safety upside: the tool is side-effect-free by construction (it only asks;
 * the payload is length-capped and rendered as text). An explicit admin entry
 * still wins, in either direction.
 */
export function exemptAskUserQuestionFromApproval(
  policy: TToolApprovalPolicy | undefined,
  toolName: string,
): TToolApprovalPolicy | undefined {
  if (!policy) {
    return policy;
  }
  const mentioned =
    policy.allow?.includes(toolName) === true ||
    policy.ask?.includes(toolName) === true ||
    policy.deny?.includes(toolName) === true;
  if (mentioned) {
    return policy;
  }
  return { ...policy, allow: [...(policy.allow ?? []), toolName] };
}
