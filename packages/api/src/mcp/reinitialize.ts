import type { MCPReinitializeFailureReason } from 'librechat-data-provider';
import type { MCPTool, ParsedServerConfig, LCAvailableTools } from '~/mcp/types';
import type { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import type { MCPToolsSnapshot } from '~/mcp/connection';
import { isMCPServerRefusal, readsAsMCPSignIn } from '~/mcp/errors';
import { connectsWithSavedValues } from '~/mcp/utils';
import { IssuerError } from '~/mcp/oauth/issuer';

/** Result that ends a reinitialization before it connects. */
export interface MCPReinitializeStopResult {
  availableTools: null;
  success: false;
  message: string;
  failureReason: MCPReinitializeFailureReason;
  oauthRequired: false;
  serverName: string;
  oauthUrl: null;
  tools: null;
}

/** The config a reinitialization connects with, or the result that ends it first. */
export type MCPReinitializeConfigResolution =
  | { serverConfig: ParsedServerConfig | undefined; result?: undefined }
  | { serverConfig?: undefined; result: MCPReinitializeStopResult };

/**
 * Resolves the server config a reinitialization connects with. A config that failed inspection
 * is recovered through the registry, so a caller holding the stub connects with what inspection
 * stored, including a recovery another request made. While the server stays unreachable, the
 * reinitialization stops with an `unreachable` result.
 */
export async function resolveMCPReinitializeConfig(
  registry: Pick<MCPServersRegistry, 'recoverServerConfig'>,
  serverName: string,
  serverConfig: ParsedServerConfig | undefined,
  userId?: string,
): Promise<MCPReinitializeConfigResolution> {
  if (!serverConfig?.inspectionFailed) {
    return { serverConfig };
  }
  const recovered = await registry.recoverServerConfig(serverName, serverConfig, userId);
  if (recovered) {
    return {
      serverConfig: serverConfig.agentKey
        ? { ...recovered, agentKey: serverConfig.agentKey }
        : recovered,
    };
  }
  return {
    result: {
      availableTools: null,
      success: false,
      message: `MCP server '${serverName}' is still unreachable`,
      failureReason: 'unreachable',
      oauthRequired: false,
      serverName,
      oauthUrl: null,
      tools: null,
    },
  };
}

function refusedSavedValues(
  error: unknown,
  serverConfig: ParsedServerConfig | undefined,
  customUserVars: Record<string, string> | undefined,
): boolean {
  return (
    serverConfig != null &&
    connectsWithSavedValues(serverConfig, customUserVars) &&
    isMCPServerRefusal(error)
  );
}

/** Why a reinitialization could not connect, as the fixed code a client may see. */
export function getMCPConnectFailureReason({
  error,
  serverConfig,
  oauthRequired,
  customUserVars,
}: {
  error: unknown;
  serverConfig: ParsedServerConfig | undefined;
  /** The values the user saved for this server. */
  customUserVars?: Record<string, string>;
  /** Whether the connection already asked the user to sign in. */
  oauthRequired: boolean;
}): Extract<
  MCPReinitializeFailureReason,
  'oauth_required' | 'sign_in_refused' | 'credentials_rejected' | 'initialization_failed'
> {
  if (error instanceof IssuerError) {
    return 'sign_in_refused';
  }
  if (oauthRequired) {
    return 'oauth_required';
  }
  if (refusedSavedValues(error, serverConfig, customUserVars)) {
    return 'credentials_rejected';
  }
  return readsAsMCPSignIn(error, serverConfig?.requiresOAuth)
    ? 'oauth_required'
    : 'initialization_failed';
}

/**
 * Why a server that accepted the connection gave no tools, as the fixed code a client may see.
 * Unset when its tool list did not fail.
 */
export function getMCPToolListFailureReason(
  snapshot: Pick<MCPToolsSnapshot, 'failure'>,
  serverConfig: ParsedServerConfig | undefined,
  customUserVars?: Record<string, string>,
):
  | Extract<MCPReinitializeFailureReason, 'credentials_rejected' | 'initialization_failed'>
  | undefined {
  if (snapshot.failure == null) {
    return undefined;
  }
  return refusedSavedValues(snapshot.failure, serverConfig, customUserVars)
    ? 'credentials_rejected'
    : 'initialization_failed';
}

export interface MCPReinitializeResult {
  availableTools: LCAvailableTools | null;
  success: boolean;
  message: string;
  failureReason: MCPReinitializeFailureReason | undefined;
  /** The server accepted the connection but gave no tool list. */
  toolListFailed?: true;
  oauthRequired: boolean;
  serverName: string;
  oauthUrl: string | null;
  oauthExpiresAt: number | undefined;
  tools: MCPTool[] | null;
}

/** What a reinitialization that tried to connect reports, once its tools were read. */
export function resolveMCPReinitializeResult({
  tools,
  snapshot,
  oauthUrl,
  connected,
  serverName,
  serverConfig,
  oauthRequired,
  availableTools,
  oauthExpiresAt,
  customUserVars,
  connectFailureReason,
}: Pick<
  MCPReinitializeResult,
  'tools' | 'oauthUrl' | 'serverName' | 'oauthRequired' | 'availableTools' | 'oauthExpiresAt'
> & {
  connected: boolean;
  /** The tool list read over the connection, when there was one to read it over. */
  snapshot: Pick<MCPToolsSnapshot, 'failure'> | undefined;
  serverConfig: ParsedServerConfig | undefined;
  /** The values the user saved for this server. */
  customUserVars?: Record<string, string>;
  connectFailureReason: MCPReinitializeFailureReason;
}): MCPReinitializeResult {
  const hasTools = tools != null && tools.length > 0;
  const listFailureReason =
    snapshot && getMCPToolListFailureReason(snapshot, serverConfig, customUserVars);
  const ready = connected && listFailureReason == null;
  const success = oauthRequired ? Boolean(oauthUrl) || hasTools : ready || hasTools;

  let message = `Failed to reinitialize MCP server '${serverName}'`;
  if (oauthRequired && hasTools) {
    message = `MCP server '${serverName}' tools discovered, OAuth required for execution`;
  } else if (oauthRequired) {
    message = `MCP server '${serverName}' ready for OAuth authentication`;
  } else if (ready) {
    message = `MCP server '${serverName}' reinitialized successfully`;
  }

  let failureReason: MCPReinitializeFailureReason | undefined;
  if (!success) {
    failureReason = oauthRequired ? 'oauth_required' : (listFailureReason ?? connectFailureReason);
  }

  return {
    availableTools,
    success,
    message,
    failureReason,
    ...(listFailureReason != null && { toolListFailed: true as const }),
    oauthRequired,
    serverName,
    oauthUrl,
    oauthExpiresAt,
    tools,
  };
}
