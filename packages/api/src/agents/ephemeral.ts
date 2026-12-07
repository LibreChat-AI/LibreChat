import { Constants, isAgentsEndpoint, isAssistantsEndpoint } from 'librechat-data-provider';
import type { AgentQueuedTurnEphemeralRun, IUser } from '@librechat/data-schemas';
import type { TEphemeralAgent } from 'librechat-data-provider';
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

/** The run a model-only chat's request starts, as a queued turn behind it
 * replays it; undefined for a saved agent or an Assistants endpoint. */
export function toEphemeralRun(
  body?: EphemeralRunRequestBody | null,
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
    ...(typeof option?.spec === 'string' && option.spec !== '' && { spec: option.spec }),
    settings,
    ...(ephemeralAgent != null && { ephemeralAgent }),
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

export interface EphemeralRunAccessDeps {
  getUserById: (userId: string, fields?: string) => Promise<IUser | null>;
  getRoleByName: CheckAccessParams['getRoleByName'];
  getAccessibleMCPServers: (userId: string, role?: string) => Promise<object | null | undefined>;
}

export type EphemeralRunAccess = (
  userId: string,
  run: AgentQueuedTurnEphemeralRun,
) => Promise<boolean>;

/**
 * Whether the user may still use every tool and MCP server a frozen run turns
 * on. No saved agent's permissions cover a model-only run, and a queued turn
 * runs unattended, so one that lost a tool is held for review instead of
 * running without it.
 */
export function createEphemeralRunAccess(deps: EphemeralRunAccessDeps): EphemeralRunAccess {
  return async (userId, run) => {
    const user = await deps.getUserById(userId, 'role tenantId');
    if (user == null) {
      return false;
    }
    for (const tool of resolveEphemeralTools(run.ephemeralAgent, null)) {
      const permissionType = toolRolePermissions[tool];
      if (
        permissionType != null &&
        !(await checkToolRolePermission({
          user,
          permissionType,
          getRoleByName: deps.getRoleByName,
          context: 'ephemeralRunAccess',
        }))
      ) {
        return false;
      }
    }
    const servers = (run.ephemeralAgent?.mcp ?? []).filter((name) => name !== Constants.mcp_clear);
    if (servers.length === 0) {
      return true;
    }
    const accessible = await deps.getAccessibleMCPServers(userId, user.role);
    return servers.every(
      (name) => accessible != null && Object.prototype.hasOwnProperty.call(accessible, name),
    );
  };
}
