import type { ParsedServerConfig } from './types';
import { ScheduledMCPBearerError, isMCPToolFailure, isAuthorizationRequired } from './errors';
import { RunGrantPolicyError } from '~/agents/authority/policy';
import { OpenIDReauthRequiredError } from '~/utils/oidc';
import { requiresOAuthMachinery } from './utils';

const OAUTH_FLOW_SIGNALS = new Set([
  'OAuth flow initiated - return early',
  'Pending OAuth flow reused - return early',
]);

/**
 * The error of a tool call as the agent is told it. One that already has a text for the agent stays
 * as it is. A refused sign-in is named for the way this server signs in: a server with `obo` has no
 * authorization page of its own, so nobody is sent to look for one.
 */
export function toMCPToolCallError({
  error,
  toolName,
  serverName,
  serverConfig,
}: {
  error: unknown;
  toolName: string;
  serverName: string;
  serverConfig?: ParsedServerConfig;
}): unknown {
  if (
    error instanceof ScheduledMCPBearerError ||
    error instanceof RunGrantPolicyError ||
    error instanceof OpenIDReauthRequiredError ||
    isMCPToolFailure(error)
  ) {
    return error;
  }
  const message = error instanceof Error ? error.message : '';
  const prefix = `[MCP][${serverName}][${toolName}]`;
  const isObo = serverConfig?.obo != null;
  const isRefused = isObo
    ? isAuthorizationRequired(error)
    : /401|OAuth|authentication/.test(message);
  if (!isRefused) {
    return new Error(`${prefix} tool call failed${message ? `: ${message}` : '.'}`);
  }
  if (isObo) {
    return new Error(
      `${prefix} the server did not accept the sign-in of this person, which LibreChat exchanged for it. They can sign in to LibreChat again. If that does not help, an administrator has to check the server's \`obo\` settings.`,
    );
  }
  if (serverConfig && !requiresOAuthMachinery(serverConfig) && !OAUTH_FLOW_SIGNALS.has(message)) {
    return new Error(
      `${prefix} upstream authentication failed; MCP OAuth is not configured for this server.`,
    );
  }
  return new Error(
    `${prefix} OAuth authentication required. Please check the server logs for the authentication URL.`,
  );
}
