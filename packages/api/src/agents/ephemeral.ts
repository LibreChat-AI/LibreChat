import {
  Constants,
  isAgentsEndpoint,
  isAssistantsEndpoint,
  resolveSpecUserToggles,
} from 'librechat-data-provider';
import type { AgentQueuedTurnEphemeralRun, IUser } from '@librechat/data-schemas';
import type { TEphemeralAgent, TModelSpec } from 'librechat-data-provider';
import type { CheckAccessParams } from '~/middleware/access';
import { checkToolRolePermission, toolRolePermissions } from '~/tools/rolePermissions';
import { resolveEphemeralTools, withRequestedMCPSelection } from './toggles';

/** A chat request after `buildEndpointOption` parsed it. */
export interface EphemeralRunRequestBody {
  ephemeralAgent?: TEphemeralAgent | null;
  endpointOption?: {
    endpoint?: string;
    endpointType?: string;
    spec?: string | null;
    model_parameters?: Record<string, unknown>;
  } | null;
}

/**
 * The run a model-only chat's request starts, as a queued turn behind it
 * replays it; undefined for a saved agent or an Assistants endpoint.
 * `modelSpecs` is the app config's list, which resolves the tools a spec turns
 * on by default, the same way the run's loader resolves them.
 */
export function toEphemeralRun(
  body?: EphemeralRunRequestBody | null,
  modelSpecs?: { list?: TModelSpec[] } | null,
): AgentQueuedTurnEphemeralRun | undefined {
  const option = body?.endpointOption;
  const endpoint = option?.endpoint;
  if (
    typeof endpoint !== 'string' ||
    endpoint === '' ||
    isAgentsEndpoint(endpoint) ||
    isAssistantsEndpoint(endpoint)
  ) {
    return undefined;
  }
  /** The user's own picker selection, not the servers a loader resolved onto it. */
  const ephemeralAgent = withRequestedMCPSelection(body?.ephemeralAgent);
  const spec = typeof option?.spec === 'string' && option.spec !== '' ? option.spec : undefined;
  const modelSpec = spec != null ? (modelSpecs?.list?.find((s) => s.name === spec) ?? null) : null;
  /** Settings only: identity, routing and per-turn fields belong to the turn. */
  const {
    agent_id: _agent,
    endpoint: _endpoint,
    endpointType: _type,
    spec: _spec,
    conversationId: _conversation,
    parentMessageId: _parent,
    codeApprovalMode: _approval,
    ...settings
  } = option?.model_parameters ?? {};
  return {
    endpoint,
    ...(option?.endpointType != null && { endpointType: option.endpointType }),
    ...(spec != null && { spec }),
    settings,
    ...(ephemeralAgent != null && { ephemeralAgent }),
    tools: resolveEphemeralTools(
      resolveSpecUserToggles(ephemeralAgent ?? undefined, modelSpec),
      modelSpec,
    ),
  };
}

/** The chat request body a frozen run is replayed as. `settings` came from the
 * route's own conversation parser, so it holds settings only; the caller adds
 * the turn's own fields after it, and the route parses all of it again. */
export function toEphemeralRequest(run: AgentQueuedTurnEphemeralRun): {
  endpoint: string;
  body: Record<string, unknown>;
} {
  return {
    endpoint: run.endpoint,
    body: {
      ...run.settings,
      ...(run.endpointType != null && { endpointType: run.endpointType }),
      ...(run.spec != null && { spec: run.spec }),
      ...(run.ephemeralAgent != null && { ephemeralAgent: run.ephemeralAgent }),
    },
  };
}

export type MCPServerLookup = (userId: string, role?: string) => Promise<object | null | undefined>;

export interface EphemeralRunAccessDeps {
  getUserById: (userId: string, fields?: string) => Promise<IUser | null>;
  getRoleByName: CheckAccessParams['getRoleByName'];
}

/**
 * `denied`: the user is gone or their role no longer grants one of the run's
 * tools. `unreachable`: a selected MCP server is missing from the user's
 * catalog, which a revoked server and a catalog that failed to resolve in part
 * both produce, so admission retries it before holding the turn.
 */
export type EphemeralRunAccessResult = 'allowed' | 'denied' | 'unreachable';

export type EphemeralRunAccess = (
  userId: string,
  run: AgentQueuedTurnEphemeralRun,
) => Promise<EphemeralRunAccessResult>;

export interface EphemeralRunAccessHandle {
  authorize: EphemeralRunAccess;
  /** Supplies the MCP server lookup once the app can provide it. Until then a
   * run that selects servers throws, which defers its turn instead of failing it. */
  bind: (lookup: MCPServerLookup | undefined) => void;
}

/**
 * Whether the user may still use every tool and MCP server a frozen run turns
 * on. No saved agent's permissions cover a model-only run, and a queued turn
 * runs unattended, so one that lost a tool is held for review instead of
 * running without it. A failed lookup throws, so admission retries it.
 */
export function createEphemeralRunAccess(deps: EphemeralRunAccessDeps): EphemeralRunAccessHandle {
  let lookup: MCPServerLookup | undefined;
  const authorize: EphemeralRunAccess = async (userId, run) => {
    const user = await deps.getUserById(userId, 'role tenantId');
    if (user == null) {
      return 'denied';
    }
    for (const tool of run.tools) {
      const permissionType = toolRolePermissions[tool];
      if (
        permissionType != null &&
        !(await checkToolRolePermission({
          user,
          permissionType,
          getRoleByName: deps.getRoleByName,
          context: 'ephemeralRunAccess',
          throwOnError: true,
        }))
      ) {
        return 'denied';
      }
    }
    const servers = (run.ephemeralAgent?.mcp ?? []).filter((name) => name !== Constants.mcp_clear);
    if (servers.length === 0) {
      return 'allowed';
    }
    if (lookup == null) {
      throw new Error('MCP server lookup is not available yet');
    }
    const accessible = await lookup(userId, user.role);
    const reachable = servers.every(
      (name) => accessible != null && Object.prototype.hasOwnProperty.call(accessible, name),
    );
    return reachable ? 'allowed' : 'unreachable';
  };
  return {
    authorize,
    bind: (next) => {
      lookup = next;
    },
  };
}
