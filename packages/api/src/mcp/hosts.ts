import { logger } from '@librechat/data-schemas';
import { extractEnvVariable } from 'librechat-data-provider';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import type { MCPOptions } from 'librechat-data-provider';
import { getEffectivePort, isOAuthUrlAllowed } from '~/auth/domain';
import { getAdminApiKeyHeader } from './headers';

/** The server fields that hold credentials or decide where they are sent, on any transport. */
export interface CredentialDefinition {
  type?: string;
  url?: string;
  apiKey?: MCPOptions['apiKey'];
  headers?: Record<string, string>;
  requestHeaders?: Record<string, string>;
  oauth_headers?: Record<string, string>;
  oauth?: MCPOptions['oauth'];
}

/** The addresses a connection uses, once every variable is filled in. */
interface Destinations {
  url?: string;
  oauth?: { token_url?: string; revocation_endpoint?: string };
}

/** Filled in per user or per request: a `customUserVars` name or a `LIBRECHAT_*` placeholder. */
const VARIABLE = /\{\{[^{}]+\}\}/;

/** Ids of letters, digits, `_` and `-` only, so a host label with one cannot end or change a host. */
const LABEL_ID = /\{\{LIBRECHAT_(?:USER|AGENT)_ID\}\}/g;

/** A URL prefix whose host is complete, so nothing that follows can change it. */
const COMPLETE_HOST = /^[a-z][a-z\d+.-]*:\/\/[^\s/?#\\]+[/?#\\]/i;

/** A value filled in per user, with the scheme or name that introduces it. */
const USER_VALUE = /(?:\b(?:basic|bearer|token|apikey)\s+|[\w-]+=)?\{\{[^{}]+\}\}/gi;

/** Flags, small numbers, versions and dates, which configure a server rather than authenticate. */
const SETTING = /^(?:true|false|v?\d{1,4}(?:[.-]\d{1,2}){0,3})$/i;

/** Names of headers and query options whose fixed value counts whatever it looks like. */
const CREDENTIAL_NAME = /key|token|secret|pass|auth|sig|cred|code/i;

/** Other query options are usually settings, so one counts only when it is as long as a key. */
const KEY_LENGTH = 16;

const STANDARD_HEADERS = new Set([
  'accept',
  'accept-language',
  'cache-control',
  'content-type',
  'user-agent',
]);

/** Whether a variable decides the host, alone or as part of it. */
function hasVariableHost(template?: string): boolean {
  const url = extractEnvVariable(template ?? '').replace(LABEL_ID, '');
  const start = url.search(VARIABLE);
  return start !== -1 && !COMPLETE_HOST.test(url.slice(0, start));
}

/** The part of a value that is the deployment's own: written in the config or its environment. */
function getShared(value?: string): string {
  return extractEnvVariable(value ?? '')
    .replace(USER_VALUE, '')
    .replace(/[\s;,:]+/g, '');
}

function isShared(value?: string): boolean {
  return getShared(value) !== '';
}

function isSharedParameter([name, value]: [string, string]): boolean {
  if (getShared(value || name).length >= KEY_LENGTH) return true;
  return CREDENTIAL_NAME.test(name) && isShared(value);
}

function hasSharedHeader(headers?: Record<string, string>): boolean {
  return Object.entries(headers ?? {}).some(([name, value]) => {
    const shared = getShared(value);
    if (shared === '' || STANDARD_HEADERS.has(name.toLowerCase())) return false;
    return CREDENTIAL_NAME.test(name) || !SETTING.test(shared);
  });
}

/** Whether the URL itself carries a shared value, as user info or in its query. */
function hasSharedUrlValue(template: string): boolean {
  const url = extractEnvVariable(template).split('#', 1)[0];
  const [address, ...query] = url.split('?');
  const authority = address.replace(/^[a-z][a-z\d+.-]*:\/\//i, '').split(/[/\\]/, 1)[0];
  const userInfo = authority.slice(0, Math.max(authority.lastIndexOf('@'), 0));
  return isShared(userInfo) || [...new URLSearchParams(query.join('?'))].some(isSharedParameter);
}

/** Whether the server's own URL receives a shared value. A WebSocket sends no headers. */
function sendsShared(definition: CredentialDefinition): boolean {
  if (hasSharedUrlValue(definition.url ?? '')) return true;
  if (hasSharedHeader(definition.oauth_headers)) return true;
  return (
    definition.type !== 'websocket' &&
    (isShared(getAdminApiKeyHeader(definition.apiKey)?.value) ||
      hasSharedHeader(definition.headers) ||
      hasSharedHeader(definition.requestHeaders))
  );
}

/**
 * Reads the host as the connection does, then asks the `mcpSettings.allowedDomains` matcher. The
 * port is always written out, since parsing drops a default one that a rule may name.
 */
function isCovered(url: string | undefined, allowedDomains?: string[] | null): boolean {
  try {
    const { protocol, hostname, port } = new URL(url ?? '');
    const origin = `${protocol}//${hostname}:${getEffectivePort(protocol, port)}`;
    return isOAuthUrlAllowed(origin, allowedDomains);
  } catch {
    return false;
  }
}

/**
 * Refuses a server that would send the deployment's credentials to a variable host, unless
 * `mcpSettings.allowedDomains` covers that host. Fixed hosts, and servers that send only what the
 * user holds, always pass.
 *
 * `definition` is the config before its variables are filled in, since afterwards a user's value
 * reads like a fixed one. The OAuth client secret only goes to the configured OAuth endpoints, so
 * those decide for it rather than the server's URL.
 */
export function assertCredentialHosts({
  serverName,
  definition,
  destinations,
  allowedDomains,
}: {
  serverName: string;
  definition: CredentialDefinition;
  destinations: Destinations;
  allowedDomains?: string[] | null;
}): void {
  const { oauth, ...server }: CredentialDefinition = definition;
  const oauthShared = isShared(oauth?.client_secret) || hasSharedHeader(server.oauth_headers);
  const covered =
    (!hasVariableHost(server.url) ||
      !sendsShared(server) ||
      isCovered(destinations.url, allowedDomains)) &&
    (['token_url', 'revocation_endpoint'] as const).every(
      (field) =>
        !hasVariableHost(oauth?.[field]) ||
        !oauthShared ||
        isCovered(destinations.oauth?.[field], allowedDomains),
    );
  if (covered) return;

  logger.warn(
    `[MCP][${serverName}] Not connecting: a user or request value sets the host that would receive credentials from the server's configuration. Add the host to mcpSettings.allowedDomains to allow it.`,
  );
  throw new McpError(
    ErrorCode.InvalidRequest,
    'The MCP server URL is not allowed by the configured domain policy.',
  );
}
