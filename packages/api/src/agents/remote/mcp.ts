import { EModelEndpoint } from 'librechat-data-provider';
import type { ScheduleMCPOutcome, TAgentsEndpoint } from 'librechat-data-provider';
import type { ExecutionContext } from '~/agents/authority/context';
import type { KeyRunRequest } from '~/agents/keyRuns';
import {
  readMCPLoad,
  keepMCPLoad,
  skipUnready,
  PreflightError,
} from '~/agents/authority/readiness';
import { AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE } from '~/agents/errors';
import { getSourceKey } from '~/agents/authority/context';
import { isMCPInitializationError } from '~/mcp/errors';
import { findMCPRequestContext } from '~/mcp/request';
import { getRunKeyId } from '~/agents/keyRuns';

/** A remote run's request: the key it authenticated with, if any, and that key's own choice. */
export type MCPLoadRequest = KeyRunRequest & {
  apiKeyMCPStrict?: boolean;
  user?: { id?: string };
};

type RemoteConfig = {
  endpoints?: { [EModelEndpoint.agents]?: Pick<TAgentsEndpoint, 'remoteApi'> };
} | null;

export interface MCPStrictDeps {
  /** The key a run that did not authenticate with it was started by: a worker's or an event's. */
  getAgentApiKeyById: (keyId: string, userId: string) => Promise<{ mcpStrict?: boolean } | null>;
}

/** Requests whose run is refused when an MCP server does not load. */
const strictRuns = new WeakSet<object>();

/**
 * Decides, for a remote run, whether it is refused when an MCP server its agents selected
 * does not load, as a schedule with `mcpStrict` is: the choice of the key that started it,
 * else the deployment's `endpoints.agents.remoteApi.mcpStrict`. Not strict unless one says so.
 * A run that authenticated with its key read the key's choice then; a background or event run
 * reads it from the key that started it. The answer is kept on the request for its checks.
 */
export async function resolveMCPStrict(
  req: MCPLoadRequest,
  appConfig: RemoteConfig | undefined,
  deps: MCPStrictDeps,
): Promise<boolean> {
  return decideMCPStrict(req, getRunKeyId(req), appConfig, deps);
}

/**
 * The same decision for a chat-route run an API key's event started, fresh or resumed from
 * its saved job: the run's trusted execution context names the key when the request no longer
 * does. Any other chat run, a person's own included, is never strict: the deployment default
 * is for remote runs only.
 */
export async function resolveEventMCPStrict(
  req: MCPLoadRequest,
  appConfig: RemoteConfig | undefined,
  deps: MCPStrictDeps,
  context?: ExecutionContext,
): Promise<boolean> {
  const keyId =
    getSourceKey(context) ?? (req._isAgentTrigger === true ? getRunKeyId(req) : undefined);
  if (keyId == null) {
    strictRuns.delete(req);
    return false;
  }
  return decideMCPStrict(req, keyId, appConfig, deps);
}

async function decideMCPStrict(
  req: MCPLoadRequest,
  keyId: string | undefined,
  appConfig: RemoteConfig | undefined,
  deps: MCPStrictDeps,
): Promise<boolean> {
  const fallback = appConfig?.endpoints?.[EModelEndpoint.agents]?.remoteApi?.mcpStrict === true;
  let strict = fallback;
  if (req.apiKeyId != null) strict = req.apiKeyMCPStrict ?? fallback;
  else {
    const userId = req.user?.id;
    if (keyId != null && userId != null) {
      const key = await deps.getAgentApiKeyById(keyId, userId);
      strict = key?.mcpStrict ?? fallback;
    }
  }
  if (strict) strictRuns.add(req);
  else strictRuns.delete(req);
  return strict;
}

/**
 * The MCP servers a run's agents went without, once their tools have loaded. A strict run
 * that would go without one is refused with the schedule's preflight error, before any part
 * of its response is written. Otherwise each is marked skipped and the run goes on.
 */
export function checkMCPLoad(req: object): ScheduleMCPOutcome[] | undefined {
  const outcomes = readMCPLoad(findMCPRequestContext(req));
  if (outcomes.length === 0) return undefined;
  if (strictRuns.has(req)) {
    keepMCPLoad(req, outcomes);
    throw new PreflightError(outcomes);
  }
  const skipped = outcomes.map(skipUnready);
  keepMCPLoad(req, skipped);
  return skipped;
}

/**
 * A tool load's failure, as the refusal it amounts to for a strict run. A strict run whose
 * every MCP tool failed to load, or whose load stopped at a server's credential (which ends
 * any run), answers as `checkMCPLoad` would have: with the code of the servers' state, rather
 * than as a run whose tools went missing or as the credential's own error.
 */
export function asMCPLoadError(req: object, error: unknown): unknown {
  if (!strictRuns.has(req) || error instanceof PreflightError) return error;
  const code =
    error != null && typeof error === 'object' && 'code' in error ? error.code : undefined;
  if (code !== AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE && !isMCPInitializationError(error))
    return error;
  const outcomes = readMCPLoad(findMCPRequestContext(req));
  if (outcomes.length === 0) return error;
  keepMCPLoad(req, outcomes);
  return new PreflightError(outcomes);
}
