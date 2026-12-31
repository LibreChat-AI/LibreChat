import { Constants, ErrorTypes } from 'librechat-data-provider';
import type {
  ScheduleMCPStatus,
  ScheduleMCPOutcome,
  MCPReinitializeFailureReason,
} from 'librechat-data-provider';
import {
  MCPOAuthDeferredError,
  MCPAuthenticationRejectedError,
  MCPOAuthSecretReentryRequiredError,
  isOAuthAuthenticationError,
} from '~/mcp/errors';
import { BackgroundSignInRequiredError } from '~/auth/background/errors';
import { OAuthPromptUnattendedError } from '~/mcp/oauth/unattended';
import { OboTokenResolutionError } from '~/mcp/oauth/obo';
import { OpenIDReauthRequiredError } from '~/utils/oidc';
import { IssuerError } from '~/mcp/oauth/issuer';

/** Why a server is not ready, as the outcome it stands for. */
export type MCPFailure = Pick<ScheduleMCPOutcome, 'detail' | 'signInRefused' | 'signedOut'> & {
  status: Exclude<ScheduleMCPStatus, 'ready'>;
};

/** A cause a tool load names without an error. */
export type MCPLoadReason =
  | MCPReinitializeFailureReason
  | 'not_configured'
  | 'not_permitted'
  /** The server's templates need a request value this run does not have. */
  | 'request_value_missing';

/** What a server failed with: an error, with whether it asked for sign-in, or a named cause. */
export type MCPFailureCause = { error: unknown; reauth?: boolean } | { reason: MCPLoadReason };

const REASONS: Readonly<Record<MCPLoadReason, MCPFailure['status']>> = {
  oauth_required: 'mcp_reauth_required',
  sign_in_refused: 'mcp_reauth_required',
  credentials_rejected: 'mcp_reauth_required',
  missing_custom_user_vars: 'mcp_configuration_missing',
  not_configured: 'mcp_configuration_missing',
  request_value_missing: 'mcp_configuration_missing',
  not_permitted: 'mcp_permission_denied',
  unreachable: 'mcp_unavailable',
  initialization_failed: 'mcp_unavailable',
};

/**
 * The one table from a server's failure to its readiness status. A schedule's preflight probe
 * and a run's own tool load both judge through it, so the same server fails the same way.
 */
export function mcpFailure(cause: MCPFailureCause): MCPFailure {
  if ('reason' in cause) {
    const status = REASONS[cause.reason];
    return cause.reason === 'sign_in_refused' ? { status, signInRefused: true } : { status };
  }
  const { error, reauth } = cause;
  if (error instanceof OboTokenResolutionError && error.reason === 'missing_upstream_provider') {
    return { status: 'mcp_configuration_missing', detail: 'unattended_auth_required' };
  }
  if (error instanceof OboTokenResolutionError && error.reason === 'setup_required') {
    return { status: 'mcp_configuration_missing' };
  }
  if (error instanceof BackgroundSignInRequiredError)
    return { status: 'mcp_reauth_required', signedOut: true };
  if (error instanceof IssuerError) return { status: 'mcp_reauth_required', signInRefused: true };
  if (
    reauth === true ||
    error instanceof MCPOAuthDeferredError ||
    error instanceof OAuthPromptUnattendedError ||
    error instanceof MCPAuthenticationRejectedError ||
    error instanceof OpenIDReauthRequiredError ||
    (error instanceof OboTokenResolutionError && !error.retryable) ||
    error instanceof MCPOAuthSecretReentryRequiredError ||
    isOAuthAuthenticationError(error)
  ) {
    return { status: 'mcp_reauth_required' };
  }
  return { status: 'mcp_unavailable' };
}

/** The HTTP status a run refused for this code answers with, on every admission surface. */
export function mcpRefusalStatus(code: MCPFailure['status']): 400 | 503 {
  return code === 'mcp_unavailable' ? 503 : 400;
}

/** One response discriminator for every admission surface. */
export function preflightCode(outcomes: ScheduleMCPOutcome[]): Exclude<ScheduleMCPStatus, 'ready'> {
  if (outcomes.some((item) => item.status === 'mcp_permission_denied'))
    return 'mcp_permission_denied';
  if (outcomes.some((item) => item.status === 'mcp_configuration_missing'))
    return 'mcp_configuration_missing';
  if (outcomes.some((item) => item.status === 'mcp_reauth_required')) return 'mcp_reauth_required';
  return 'mcp_unavailable';
}

/** A run refused because MCP servers it needs did not load: `outcomes` names each one's state. */
export class MCPRefusal extends Error {
  constructor(
    message: string,
    readonly outcomes: ScheduleMCPOutcome[],
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** At least one MCP server a run needs is not ready. With no outcome, the owner was not found. */
export class PreflightError extends MCPRefusal {
  readonly code: Exclude<ScheduleMCPStatus, 'ready'>;
  /** The HTTP status a run refused for it answers with. */
  readonly status: 400 | 503;

  constructor(outcomes: ScheduleMCPOutcome[]) {
    const code = preflightCode(outcomes);
    super(`${code}: ${JSON.stringify(outcomes)}`, outcomes);
    this.code = code;
    this.status = mcpRefusalStatus(code);
  }
}

/**
 * A server that was not ready, as the note that the run went on without it. It is a note for
 * the owner, not a denial: `automaticReplay` and `detail` are left off, since either marks an
 * outcome that denies the run. The reason is kept, since the owner's way out depends on it, and
 * the unattended-auth diagnosis is kept as the reason it amounts to.
 */
export function skipUnready(outcome: ScheduleMCPOutcome): ScheduleMCPOutcome {
  if (outcome.status === 'ready') return outcome;
  const reason =
    outcome.reason ??
    (outcome.detail === 'unattended_auth_required' ? ('provider_missing' as const) : undefined);
  return {
    server: outcome.server,
    ...(outcome.agentId != null && { agentId: outcome.agentId }),
    ...(outcome.signInRefused && { signInRefused: outcome.signInRefused }),
    ...(outcome.signedOut && { signedOut: outcome.signedOut }),
    ...(reason != null && { reason }),
    ...(outcome.recovery != null && { recovery: outcome.recovery }),
    status: outcome.status,
    skipped: true,
  };
}

/** What one request's tool loads found: why servers failed, and the ones each agent went without. */
interface Load {
  causes: Map<string, MCPFailure>;
  /** The last error each server threw, to find the server whose error stopped a load. */
  errors: Map<string, unknown>;
  outcomes: Map<string, ScheduleMCPOutcome>;
}

/** Keyed by the request's MCP context, which every agent the request loads tools for shares. */
const loads = new WeakMap<object, Load>();

function loadOf(context: object): Load {
  let load = loads.get(context);
  if (load == null) {
    load = { causes: new Map(), errors: new Map(), outcomes: new Map() };
    loads.set(context, load);
  }
  return load;
}

/**
 * Notes why a server failed in this request's tool load. The first cause stands: the error the
 * connection threw says more than the result that reports it afterwards.
 */
export function noteMCPLoadFailure(
  context: object | null | undefined,
  server: string,
  cause: MCPFailureCause,
): void {
  if (context == null) return;
  const { causes, errors } = loadOf(context);
  if (!causes.has(server)) causes.set(server, mcpFailure(cause));
  if ('error' in cause) errors.set(server, cause.error);
}

/**
 * Notes a reconnect that gave no tools, by the reason it reports. One put off until its templates
 * have their request values was never tried, so the run lacks configuration; the server is not down.
 */
export function noteMCPReinit(
  context: object | null | undefined,
  server: string,
  result:
    | {
        availableTools?: object | null;
        failureReason?: MCPReinitializeFailureReason;
        connectionDeferred?: boolean;
      }
    | null
    | undefined,
): void {
  if (result?.availableTools != null) return;
  const fallback =
    result?.connectionDeferred === true ? 'request_value_missing' : 'initialization_failed';
  noteMCPLoadFailure(context, server, { reason: result?.failureReason ?? fallback });
}

/** A server an agent's tool load ended without; `listed` when its catalog loaded but lacked them. */
export interface MCPUnloaded {
  server: string;
  listed: boolean;
}

/**
 * Records the servers one agent's tool load ended without, each with the cause noted for it.
 * A server still waiting for its user to sign in needs sign-in. A server whose catalog loaded
 * without the selected tools is missing configuration; one with no catalog and no cause is
 * unavailable.
 */
export function endMCPLoad(
  context: object | null | undefined,
  agentId: string | undefined,
  unloaded: readonly MCPUnloaded[],
  signIn: Iterable<string> = [],
  /** Servers whose tools were set aside before the load, each with its cause noted. */
  dropped: Iterable<string> = [],
): void {
  const all = [...unloaded];
  for (const server of dropped)
    if (!all.some((item) => item.server === server)) all.push({ server, listed: false });
  if (context == null || all.length === 0) return;
  for (const server of signIn) noteMCPLoadFailure(context, server, { reason: 'oauth_required' });
  const load = loadOf(context);
  for (const { server, listed } of all) {
    const failure: MCPFailure = load.causes.get(server) ?? {
      status: listed ? 'mcp_configuration_missing' : 'mcp_unavailable',
    };
    load.outcomes.set(`${agentId ?? ''}\u0000${server}`, {
      server,
      ...(agentId != null && { agentId }),
      ...failure,
    });
  }
}

/**
 * Records the server whose error stopped an agent's tool load before `endMCPLoad` was reached.
 * Agents share one context, so only the server that threw this error is the stopped agent's.
 */
export function stopMCPLoad(
  context: object | null | undefined,
  agentId: string | undefined,
  error: unknown,
): void {
  const errors = context == null ? undefined : loads.get(context)?.errors;
  if (errors == null) return;
  const unloaded: MCPUnloaded[] = [];
  for (const [server, thrown] of errors)
    if (thrown === error) unloaded.push({ server, listed: false });
  endMCPLoad(context, agentId, unloaded);
}

/** One agent's tool load, as the service loading it reports each server it goes without. */
export interface MCPLoad {
  /** The server's configuration could not be read. */
  failed(server: string, error: unknown): void;
  /** The server has no configuration this user can reach. */
  unconfigured(server: string): void;
  /** The server needs user-provided values that are not saved. */
  incomplete(server: string): void;
  /** The server's tools were set aside by the name-collision audit before the load. */
  setAside(server: string): void;
  /** A reconnect's result: a server that gave no tools is noted with its failure reason. */
  reinit(server: string, result: Parameters<typeof noteMCPReinit>[2]): void;
  /** The load is done: records each server the agent went without, under its first cause. */
  end(
    agentId: string | undefined,
    unloaded: readonly MCPUnloaded[],
    signIn?: Iterable<string>,
  ): void;
}

/** A recorder for one agent's tool load on the request's MCP context. */
export function createMCPLoad(context: object | null | undefined): MCPLoad {
  const setAside = new Set<string>();
  return {
    failed: (server, error) => noteMCPLoadFailure(context, server, { error }),
    unconfigured: (server) => noteMCPLoadFailure(context, server, { reason: 'not_configured' }),
    incomplete: (server) =>
      noteMCPLoadFailure(context, server, { reason: 'missing_custom_user_vars' }),
    setAside: (server) => {
      noteMCPLoadFailure(context, server, { reason: 'not_configured' });
      setAside.add(server);
    },
    reinit: (server, result) => noteMCPReinit(context, server, result),
    end: (agentId, unloaded, signIn = []) =>
      endMCPLoad(context, agentId, unloaded, signIn, setAside),
  };
}

/** Records that an agent's MCP tools were all withheld, when its user may not use MCP. */
export function denyMCPLoad(
  context: object | null | undefined,
  agentId: string | undefined,
  tools: readonly string[],
  permitted: boolean,
): void {
  if (permitted) return;
  const servers = new Set<string>();
  for (const tool of tools) {
    const at = tool.lastIndexOf(Constants.mcp_delimiter);
    if (at > 0) servers.add(tool.slice(at + Constants.mcp_delimiter.length));
  }
  if (context == null || servers.size === 0) return;
  for (const server of servers) noteMCPLoadFailure(context, server, { reason: 'not_permitted' });
  endMCPLoad(
    context,
    agentId,
    [...servers].map((server) => ({ server, listed: false })),
  );
}

/** The servers this request's agents went without, in the order their loads ended. */
export function readMCPLoad(context: object | null | undefined): ScheduleMCPOutcome[] {
  if (context == null) return [];
  return [...(loads.get(context)?.outcomes.values() ?? [])];
}

/** What each request's run went without or was refused for, kept past its MCP context. */
const checked = new WeakMap<object, ScheduleMCPOutcome[]>();

/** Keeps, on the request, what its run's check found: the servers it went without or was
 *  refused for. The request's MCP context is released when its response ends; this is not. */
export function keepMCPLoad(req: object, outcomes: ScheduleMCPOutcome[]): void {
  checked.set(req, outcomes);
}

/** The servers the request's run went without or was refused for, as its check found them. */
export function getMCPLoad(req: object): ScheduleMCPOutcome[] | undefined {
  return checked.get(req);
}

/** The servers whose sign-in was refused, each once. */
const refusedServers = (outcomes: readonly ScheduleMCPOutcome[] = []): string[] => [
  ...new Set(outcomes.flatMap(({ server, signInRefused }) => (signInRefused ? [server] : []))),
];

/** The note on a reply that was written without servers whose sign-in was refused. */
export function getMCPNote(req: object): { mcpRefused: string[] } | undefined {
  const servers = refusedServers(getMCPLoad(req));
  return servers.length > 0 ? { mcpRefused: servers } : undefined;
}

/** Our own words for the failure below, for clients that cannot localize its type. */
const SIGN_IN_REFUSED_MESSAGE =
  'The sign-in for an MCP server that this agent needs was not started because its sign-in provider could not be confirmed.';

/** What the chat shows of a run refused over servers whose sign-in was refused. */
export interface MCPSignInFailure {
  type: ErrorTypes.MCP_SIGN_IN_REFUSED;
  servers: string[];
}

/** The type and the servers of such a refusal; `undefined` for any other error. */
export function getMCPSignInFailure(error: unknown): MCPSignInFailure | undefined {
  const servers = refusedServers(refusedMCP(error));
  return servers.length > 0 ? { type: ErrorTypes.MCP_SIGN_IN_REFUSED, servers } : undefined;
}

/** The same as the text of an error row. */
export function getMCPFailureText(error: unknown): string | undefined {
  const failure = getMCPSignInFailure(error);
  return failure && `${SIGN_IN_REFUSED_MESSAGE}\n${JSON.stringify(failure)}`;
}

/** The servers a refusal names, for the response body's `mcp` field. */
export function refusedMCP(error: unknown): ScheduleMCPOutcome[] | undefined {
  return error instanceof MCPRefusal && error.outcomes.length > 0 ? error.outcomes : undefined;
}

/**
 * An error body as it answers `cause`: a run refused because an MCP server it needs did not
 * load names each server's state in `mcp`, beside `error`, on either protocol. Any other cause
 * leaves the body as it is.
 */
export function withRefusedMCP<T extends object>(
  body: T,
  cause: unknown,
): T | (T & { mcp: ScheduleMCPOutcome[] }) {
  const mcp = refusedMCP(cause);
  return mcp ? { ...body, mcp } : body;
}
