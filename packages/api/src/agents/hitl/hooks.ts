import { logger } from '@librechat/data-schemas';
import {
  HOOK_FAILURE_APPROVAL_REASON,
  TOOL_APPROVAL_HOOK_TIMEOUT_MS,
} from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { HookCallback } from '@librechat/agents';
import { getSafeErrorMetadata } from '~/utils/errors';

/**
 * Per-run context handed to a {@link ToolApprovalHookFactory} when a run is built. It carries
 * the request-scoped facts the SDK's `PreToolUse` hook input does NOT include — the user, the
 * conversation, the tenant, and the resolved app config — so a process-wide hook can
 * specialize its decision per request (e.g. "auto-approve for admins", "stricter for tenant
 * X"). The SDK input already provides the per-call facts (tool name, args, agent, thread,
 * turn); this fills the request-identity gap.
 */
export interface ToolApprovalHookContext {
  /** The requesting user's id, when authenticated. */
  userId?: string;
  /** The conversation (== LangGraph `thread_id`) the run belongs to. */
  conversationId?: string;
  /**
   * What of this call the server does not know or may not tell, for calls from MCP Apps and
   * artifacts. Something that is missing and not listed here does not exist: an artifact that a
   * person made by hand has neither an agent nor a conversation.
   */
  unknown?: readonly ('agent' | 'conversation')[];
  /** Tenant id, in multi-tenant deployments. */
  tenantId?: string;
  /** The resolved app config for the request. */
  appConfig?: AppConfig;
}

/**
 * A programmatic tool-approval hook: a `PreToolUse` callback that decides `allow` / `ask` /
 * `deny` (and may rewrite the tool args via `updatedInput` or restrict the offered decisions
 * via `allowedDecisions`) from the FULL live call — tool name, args, executing agent, thread,
 * turn — not just the static name lists in `endpoints.agents.toolApproval`. Return an empty
 * object (`{}`) to abstain and fall through to the configured policy / other hooks.
 *
 * Hooks COMPOSE with the static policy through the SDK's `PreToolUse` fold, which resolves
 * decisions `deny` > `ask` > `allow`. A hook can therefore only ever TIGHTEN a configured
 * `ask` / `deny` — it can never silently auto-approve past policy. To loosen, change the
 * static policy. (The SDK's own `createWorkspacePolicyHook` is this exact shape.)
 */
export type ToolApprovalHook = HookCallback<'PreToolUse'>;

/**
 * Builds a {@link ToolApprovalHook} for one run from its {@link ToolApprovalHookContext}.
 * Return `undefined` to opt out of this run entirely (e.g. the policy doesn't apply to this
 * user, or the app config disables the hook) — cheaper and clearer than a hook that always
 * abstains. Registered process-wide via {@link registerToolApprovalHook}.
 */
export type ToolApprovalHookFactory = (
  context: ToolApprovalHookContext,
) => ToolApprovalHook | undefined;

export interface ResolvedToolApprovalHook {
  hook: ToolApprovalHook;
  matcher?: string;
  /** Optional admission-only scope for hooks that inspect the executing agent at runtime. */
  agentIds?: ReadonlySet<string>;
  /** Complete set of tool names this hook can ask about; omission means unresolved. */
  toolNames?: readonly string[];
  /** Per-call ceiling in ms; defaults to {@link DEFAULT_HOOK_TIMEOUT_MS}. */
  timeoutMs?: number;
}

interface RegisteredHook {
  factory: ToolApprovalHookFactory;
  /** Optional regex matched against the tool name (the `PreToolUse` matcher `pattern`). */
  matcher?: string;
  timeoutMs?: number;
}

export const DEFAULT_HOOK_TIMEOUT_MS = 30_000;

/**
 * Extra headroom given to the SDK matcher timeout so {@link guardToolApprovalHook}'s own timer
 * fires first and converts timeouts into `ask` rather than racing the SDK's 30s abort timer.
 */
export const HOOK_TIMEOUT_GRACE_MS = 5_000;

/** Stable reason code for any hook that could not produce a decision; never carries error text. */
export const HOOK_FAILURE_REASON: string = HOOK_FAILURE_APPROVAL_REASON;

const VALID_TOOL_DECISIONS = new Set<string>(['allow', 'ask', 'deny']);

/**
 * Normalize an optional hook timeout to a whole number of ms within the bounds `librechat.yaml`
 * enforces. A hook registered in code skips that validation, and a delay Node's timers refuse
 * makes the SDK fail before the hook runs, which would leave the tool unguarded.
 */
export function resolveHookTimeoutMs(timeoutMs?: number): number {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return DEFAULT_HOOK_TIMEOUT_MS;
  }
  const { min, max } = TOOL_APPROVAL_HOOK_TIMEOUT_MS;
  return Math.min(Math.max(Math.trunc(timeoutMs), min), max);
}

/** A hook that asks for approval, standing in for one that failed to load or run. */
export const failClosedHook: ToolApprovalHook = async () => ({
  decision: 'ask',
  reason: HOOK_FAILURE_REASON,
  failed: true,
});

/**
 * Wrap a hook so a throw, timeout, or invalid payload resolves to `ask` (headless runs deny)
 * instead of letting the SDK treat the failure as no decision and run the tool.
 */
export function guardToolApprovalHook(
  hook: ToolApprovalHook,
  timeoutMs?: number,
): ToolApprovalHook {
  const limitMs = resolveHookTimeoutMs(timeoutMs);
  return async (input, signal) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutController = new AbortController();
    const hookSignal =
      signal != null && typeof AbortSignal.any === 'function'
        ? AbortSignal.any([signal, timeoutController.signal])
        : timeoutController.signal;
    let timedOut = false;
    let hookPromise: Promise<Awaited<ReturnType<ToolApprovalHook>>> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          const timeoutErr = new Error(`hook timed out after ${limitMs}ms`);
          timeoutController.abort(timeoutErr);
          reject(timeoutErr);
        }, limitMs);
      });
      hookPromise = Promise.resolve().then(() => hook(input, hookSignal));
      const result = await Promise.race([hookPromise, timeout]);
      if (
        result == null ||
        typeof result !== 'object' ||
        Array.isArray(result) ||
        ('decision' in result &&
          result.decision !== undefined &&
          (typeof result.decision !== 'string' || !VALID_TOOL_DECISIONS.has(result.decision)))
      ) {
        logger.error(
          `[toolApprovalHooks] Hook returned invalid decision payload for tool "${input.toolName}"; requiring approval`,
        );
        return failClosedHook(input, signal);
      }
      return result;
    } catch (err) {
      if (timedOut && hookPromise != null) {
        hookPromise.catch((lateErr) => {
          logger.error(
            `[toolApprovalHooks] Timed-out hook later rejected for tool "${input.toolName}"`,
            getSafeErrorMetadata(lateErr),
          );
        });
      }
      logger.error(
        `[toolApprovalHooks] Hook failed for tool "${input.toolName}"; requiring approval`,
        { ...getSafeErrorMetadata(err), timedOut },
      );
      return failClosedHook(input, signal);
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * Process-wide registry of tool-approval hook factories. Populated once at startup by host
 * code / plugins; read per run by {@link buildToolApprovalHooks}. Kept module-private so the
 * only mutations go through the register/clear API (registration order is preserved, which
 * the SDK's last-writer-wins precedence for `updatedInput` / `allowedDecisions` relies on).
 */
const registeredHooks: RegisteredHook[] = [];

/**
 * Register a programmatic tool-approval hook (process-wide). Call once at startup. Returns an
 * unregister function that removes exactly this registration.
 *
 * Inert unless tool approval is enabled. Hooks run in the `PreToolUse` fold of
 * both interactive and headless runs (see {@link buildToolApprovalHooks} /
 * `buildHITLRunWiring`). Headless `ask` decisions are denied without pausing.
 * They compose with, and can only tighten, the static policy.
 *
 * @param factory Builds the per-run hook from its context; return `undefined` to opt out.
 * @param options.timeoutMs Per-call ceiling; a hook that throws or exceeds it resolves to `ask`.
 *   Held to the bounds `librechat.yaml` enforces (see {@link resolveHookTimeoutMs}).
 * @param options.matcher Optional regex string matched against the tool name — omit to run for
 *   every tool. Patterns are compiled with `new RegExp` by the SDK without a sandbox, so only
 *   register trusted / length-bounded patterns.
 */
export function registerToolApprovalHook(
  factory: ToolApprovalHookFactory,
  options: { matcher?: string; timeoutMs?: number } = {},
): () => void {
  const entry: RegisteredHook = {
    factory,
    matcher: options.matcher,
    timeoutMs: options.timeoutMs,
  };
  registeredHooks.push(entry);
  return () => {
    const index = registeredHooks.indexOf(entry);
    if (index >= 0) {
      registeredHooks.splice(index, 1);
    }
  };
}

/** Number of currently-registered hook factories (diagnostics / tests). */
export function getRegisteredToolApprovalHookCount(): number {
  return registeredHooks.length;
}

/** Remove every registered hook. Test/teardown helper. */
export function clearToolApprovalHooks(): void {
  registeredHooks.length = 0;
}

/**
 * Resolve the registered hook factories against a run's {@link ToolApprovalHookContext} into
 * concrete `PreToolUse` hooks (each with its optional tool-name matcher). Factories that
 * return `undefined` (opt out for this run) are dropped. Registration order is preserved.
 *
 * Consumed by `buildHITLRunWiring`, which registers these AFTER the static-policy hook so a
 * host hook's `updatedInput` / `allowedDecisions` win the SDK's last-writer-wins precedence.
 */
export function buildToolApprovalHooks(
  context: ToolApprovalHookContext,
): ResolvedToolApprovalHook[] {
  const built: ResolvedToolApprovalHook[] = [];
  for (const { factory, matcher, timeoutMs } of registeredHooks) {
    try {
      const hook = factory(context);
      if (hook) {
        built.push({ hook, matcher, timeoutMs });
      }
    } catch (err) {
      logger.error(
        '[toolApprovalHooks] Hook factory threw; requiring approval for its tools',
        getSafeErrorMetadata(err),
      );
      built.push({ hook: failClosedHook, matcher, timeoutMs });
    }
  }
  return built;
}

/** Whether any resolved hook matcher can run for one of the supplied tool names. */
export function resolvedToolApprovalHooksCanMatch(
  hooks: readonly ResolvedToolApprovalHook[],
  toolNames: readonly string[],
  agentId?: string,
): boolean {
  return hooks.some(({ matcher, agentIds }) => {
    if (agentIds != null && (agentId == null || !agentIds.has(agentId))) {
      return false;
    }
    if (matcher == null) {
      return toolNames.length > 0;
    }
    let regex: RegExp;
    try {
      regex = new RegExp(matcher);
    } catch {
      /** An invalid matcher guards every tool (see `buildHITLRunWiring`), so it can always ask. */
      return toolNames.length > 0;
    }
    return toolNames.some((name) => {
      regex.lastIndex = 0;
      return regex.test(name);
    });
  });
}
