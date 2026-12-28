import { logger } from '@librechat/data-schemas';
import { createHmac, randomBytes } from 'node:crypto';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { Constants, buildServerNameAliases } from 'librechat-data-provider';
import type { AppConfig, PluginAuthMethods } from '@librechat/data-schemas';
import type { TUpdateUserPlugins } from 'librechat-data-provider';
import type { GenericTool } from '@librechat/agents';
import type { RequestHandler } from 'express';
import type { ServerKeyReader } from '~/agents/credentials/server';
import type { SecretAgent } from '~/agents/credentials/slots';
import type { ParsedServerConfig } from './types';
import {
  usesOwnAccess,
  carriesPerson,
  splitMCPToolKey,
  getMissingCustomUserVars,
  toCatalogConnectionConfig,
} from './utils';
import {
  bindAgentKey,
  takesAgentKey,
  getKeyedServers,
  hasSteeringField,
} from '~/agents/credentials/server';
import { AgentCredentialError } from '~/agents/credentials/errors';
import { getRunSecrets } from '~/agents/host/context';
import { getSafeErrorMetadata } from '~/utils/errors';
import { isAccessChecked } from '~/agents/ownAccess';
import { own } from '~/agents/credentials/slots';
import { getPluginAuthMap } from '~/agents/auth';
import { isUserVarSet } from './optional';

/** Reads one server's customUserVars from a `getUserMCPAuthMap` result */
export function getServerCustomUserVars(
  userMCPAuthMap: Record<string, Record<string, string>> | undefined,
  serverName: string,
): Record<string, string> | undefined {
  return userMCPAuthMap?.[`${Constants.mcp_prefix}${serverName}`];
}

const fingerprintKey = randomBytes(32);

/**
 * Identifies one set of saved values without keeping them. Keyed per process, so a fingerprint
 * cannot be matched against guessed values elsewhere; still never log it.
 */
export function fingerprintUserVars(customUserVars: Record<string, string> = {}): string {
  const entries = Object.entries(customUserVars).sort(([a], [b]) => (a < b ? -1 : 1));
  return createHmac('sha256', fingerprintKey).update(JSON.stringify(entries)).digest('base64');
}

/** Whether the agent's values fill every variable of a server, so that none of the person's is read. */
const fillsEveryVariable = (server: ParsedServerConfig, values: Record<string, string>): boolean =>
  Object.keys(server.customUserVars ?? {}).every((name) => isUserVarSet(own(values, name)));

/**
 * The values for a server that is bound to an agent. What the agent has no secret for comes from
 * the person, unless a field of the server decides where the others go: then all of them have to
 * be the agent's.
 */
export async function loadAgentServerKey({
  serverName,
  server,
  readServerKey,
  readOwn,
}: {
  serverName: string;
  server: ParsedServerConfig;
  readServerKey?: ServerKeyReader;
  /** The values that the person saved for the server. */
  readOwn?: () => Promise<Record<string, string> | undefined>;
}): Promise<Record<string, string>> {
  const { agentId, allowed } = server.agentKey ?? {};
  if (!allowed) throw new AgentCredentialError('keys_disabled');
  if (!agentId || !readServerKey) throw new AgentCredentialError('key_needed');
  let values: Record<string, string>;
  try {
    values = await readServerKey({ agentId, serverName, server });
  } catch (error) {
    if (error instanceof AgentCredentialError) throw error;
    logger.error('[MCP] The key of an agent could not be read', getSafeErrorMetadata(error));
    throw new AgentCredentialError('key_unreadable');
  }
  if (hasSteeringField(server)) {
    if (getMissingCustomUserVars(server, values).length > 0) {
      throw new AgentCredentialError('key_needed');
    }
    return values;
  }
  return fillsEveryVariable(server, values) ? values : { ...(await readOwn?.()), ...values };
}

/**
 * Whether anything of the asking person can reach a server in a run: their sign-in, who they are,
 * their API key or a value they saved. A server that is bound to an agent is reached without them
 * only where the agent's secrets fill every variable. Where those secrets are not to be used, this
 * fails with the reason, and the caller has to take the server for the person's or not reach it.
 */
export async function reachesPerson({
  serverName,
  server,
  readServerKey,
}: {
  serverName: string;
  server: ParsedServerConfig;
  readServerKey?: ServerKeyReader;
}): Promise<boolean> {
  /** One that takes a key of an agent signs nobody in and is told nothing of who asks. */
  if (!server.agentKey || !takesAgentKey(server)) return usesOwnAccess(server);
  /** A tool list goes without the chat headers, so a header they replace is sent with it. */
  if (carriesPerson(toCatalogConnectionConfig(server))) return true;
  const values = await loadAgentServerKey({ serverName, server, readServerKey });
  return !fillsEveryVariable(server, values);
}

/**
 * The servers that an agent of a checked run reaches without anything of the person, whose saved
 * values are therefore not read for them.
 */
export async function findFilledServers({
  agent,
  config,
  findConfig,
  readServerKey,
}: {
  agent?: SecretAgent | null;
  config?: Pick<AppConfig, 'endpoints'> | null;
  findConfig: (serverName: string) => Promise<ParsedServerConfig | null | undefined>;
  readServerKey: ServerKeyReader;
}): Promise<ReadonlySet<string>> {
  if (!agent || !isAccessChecked()) return new Set();
  const filled = await Promise.all(
    getKeyedServers(agent).map(async (serverName) => {
      try {
        const found = await findConfig(serverName);
        if (!found) return [];
        const server = bindAgentKey(found, { serverName, agent, config });
        return (await reachesPerson({ serverName, server, readServerKey })) ? [] : [serverName];
      } catch (error) {
        /** Their values are read then, which the run is asked about. */
        logger.warn('[MCP] A server of an agent could not be checked', getSafeErrorMetadata(error));
        return [];
      }
    }),
  );
  return new Set(filled.flat());
}

/** The same, or nothing where the agent has no key that can be used. */
export async function findAgentServerKey(
  params: Parameters<typeof loadAgentServerKey>[0],
): Promise<Record<string, string> | undefined> {
  try {
    return await loadAgentServerKey(params);
  } catch (error) {
    if (error instanceof AgentCredentialError) return undefined;
    throw error;
  }
}

/**
 * What `getUserMCPAuthMap` returned, for the servers one agent is about to load. A server that is
 * bound to the agent has the agent's values in place of the person's, or none where they cannot be
 * used. The result is for this agent alone: the map of the run is shared by all of its agents.
 */
export async function withAgentServerKeys(
  userMCPAuthMap: Record<string, Record<string, string>> | undefined,
  servers: ReadonlyArray<{ serverName: string; config: ParsedServerConfig }>,
  readServerKey: ServerKeyReader,
): Promise<Record<string, Record<string, string>> | undefined> {
  const bound = new Map(
    servers.flatMap(({ serverName, config }) =>
      config.agentKey ? [[serverName, config] as const] : [],
    ),
  );
  if (bound.size === 0) return userMCPAuthMap;
  const entries = await Promise.all(
    [...bound].map(async ([serverName, server]) => {
      const readOwn = async () => getServerCustomUserVars(userMCPAuthMap, serverName);
      const values = await findAgentServerKey({ serverName, server, readServerKey, readOwn });
      return [`${Constants.mcp_prefix}${serverName}`, values ?? {}] as const;
    }),
  );
  return { ...userMCPAuthMap, ...Object.fromEntries(entries) };
}

/**
 * Reads the values a user has saved for one server right before a tool call. A running turn holds
 * the values it started with, and the user may have changed or deleted them since. Throws when
 * they cannot be read or a required one is gone, so the call never goes out with older values.
 */
export async function loadCurrentUserVars({
  userId,
  serverName,
  serverConfig,
  readServerKey,
  findPluginAuthsByKeys,
}: {
  userId: string;
  serverName: string;
  serverConfig: ParsedServerConfig;
  /** Reads the key of an agent, for a configuration that is bound to one. */
  readServerKey?: ServerKeyReader;
  findPluginAuthsByKeys: PluginAuthMethods['findPluginAuthsByKeys'];
}): Promise<Record<string, string>> {
  const readOwn = async (): Promise<Record<string, string> | undefined> => {
    try {
      /** A server with variables of its own has values as a rule, so no look at the store first.
       *  A run that has to ask before it uses them looks first, to ask only for values that exist. */
      const secrets = isAccessChecked() ? undefined : getRunSecrets();
      const auths =
        (await secrets?.servers.values([`${Constants.mcp_prefix}${serverName}`])) ??
        (await getUserMCPAuthMap({
          userId,
          servers: [serverName],
          findPluginAuthsByKeys,
          throwOnError: true,
        }));
      return getServerCustomUserVars(auths, serverName);
    } catch {
      throw new McpError(
        ErrorCode.InternalError,
        `The values saved for MCP server "${serverName}" could not be read. Try again.`,
      );
    }
  };
  const saved = serverConfig.agentKey
    ? await loadAgentServerKey({ serverName, server: serverConfig, readServerKey, readOwn })
    : await readOwn();
  const missing = getMissingCustomUserVars(serverConfig, saved);
  if (missing.length > 0) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      `MCP server "${serverName}" requires user-provided variable(s) [${missing.join(', ')}] which are not set`,
    );
  }
  return saved ?? {};
}

export async function getUserMCPAuthMap({
  userId,
  tools,
  servers,
  toolInstances,
  serverNames,
  findPluginAuthsByKeys,
  throwOnError = false,
  except,
}: {
  userId: string;
  tools?: (string | undefined)[];
  servers?: (string | undefined)[];
  toolInstances?: (GenericTool | null)[];
  /**
   * Configured server names in their RAW config form. Tool keys embed the
   * normalized form, so the boundary is resolved against both spellings and
   * the auth-map key is always built from the raw name — the form plugin-auth
   * rows are stored under and every reader passes.
   */
  serverNames?: readonly string[];
  findPluginAuthsByKeys: PluginAuthMethods['findPluginAuthsByKeys'];
  /**
   * Propagate lookup/decryption failures instead of degrading to an empty map. Callers that must
   * distinguish "this user has no vars" from "we could not read them" (and fail closed rather than
   * proceed with unresolved credentials) opt in; every other caller keeps the swallowing default.
   */
  throwOnError?: boolean;
  /** Servers for which nothing the person saved is read. */
  except?: ReadonlySet<string>;
}): Promise<Record<string, Record<string, string>>> {
  let allMcpCustomUserVars: Record<string, Record<string, string>> = {};
  let mcpPluginKeysToFetch: string[] = [];
  try {
    const uniqueMcpServers = new Set<string>();

    if (servers != null && servers.length) {
      for (const serverName of servers) {
        if (!serverName) {
          continue;
        }
        uniqueMcpServers.add(`${Constants.mcp_prefix}${serverName}`);
      }
    } else if (tools != null && tools.length) {
      const aliases = buildServerNameAliases(serverNames ?? []);
      /** Keys may carry either spelling (normalized going forward, raw in
       *  legacy agent documents), so both forms resolve the boundary. */
      const candidates = [...(serverNames ?? []), ...aliases.keys()];
      for (const toolName of tools) {
        if (!toolName) {
          continue;
        }
        const [, mcpServer] = splitMCPToolKey(toolName, candidates);
        if (!mcpServer) continue;
        /** A server that is left out is left out under either spelling of its name. */
        if (except?.has(aliases.get(mcpServer) ?? mcpServer)) continue;
        uniqueMcpServers.add(`${Constants.mcp_prefix}${mcpServer}`);
        /** A normalized match could equally belong to a user-DB server named
         *  exactly like it, so fetch auth under BOTH spellings — consumers
         *  read by their own server name and pick theirs. */
        const aliasedRaw = aliases.get(mcpServer);
        if (aliasedRaw != null && aliasedRaw !== mcpServer) {
          uniqueMcpServers.add(`${Constants.mcp_prefix}${aliasedRaw}`);
        }
      }
    } else if (toolInstances != null && toolInstances.length) {
      for (const tool of toolInstances) {
        if (!tool) {
          continue;
        }
        const mcpTool = tool as GenericTool & { mcpRawServerName?: string };
        if (mcpTool.mcpRawServerName) {
          uniqueMcpServers.add(`${Constants.mcp_prefix}${mcpTool.mcpRawServerName}`);
        }
      }
    }

    for (const serverName of except ?? []) {
      uniqueMcpServers.delete(`${Constants.mcp_prefix}${serverName}`);
    }

    if (uniqueMcpServers.size === 0) {
      return {};
    }

    mcpPluginKeysToFetch = Array.from(uniqueMcpServers);
    allMcpCustomUserVars = await getPluginAuthMap({
      userId,
      pluginKeys: mcpPluginKeysToFetch,
      throwError: throwOnError,
      findPluginAuthsByKeys,
    });
  } catch (err) {
    logger.error(
      `[handleTools] Error batch fetching customUserVars for MCP tools (keys: ${mcpPluginKeysToFetch.join(
        ', ',
      )}), user ${userId}: ${err instanceof Error ? err.message : 'Unknown error'}`,
      err,
    );
    if (throwOnError) {
      throw err;
    }
  }

  return allMcpCustomUserVars;
}

/** One customUserVars change: a string replaces the stored value, `null` clears it. */
export type MCPAuthEntry = [field: string, value: string | null];

/**
 * Reduces a customUserVars save to the fields it changes. A non-empty string replaces the stored
 * value and `null` clears it; an empty or missing value keeps what is stored, so a form that
 * submits every field cannot erase the ones the user left untouched. The body is untrusted, so
 * any value other than a string or `null` is dropped too.
 */
export function getMCPAuthEntries(auth: TUpdateUserPlugins['auth']): MCPAuthEntry[] {
  const entries: MCPAuthEntry[] = [];
  if (auth == null || typeof auth !== 'object' || Array.isArray(auth)) {
    return entries;
  }
  for (const [field, value] of Object.entries(auth)) {
    if (field.startsWith('LIBRECHAT_')) {
      continue;
    }
    if (value === null || (typeof value === 'string' && value !== '')) {
      entries.push([field, value]);
    }
  }
  return entries;
}

/** Reject reserved credential names before the plugin controller changes any state. */
export const rejectReservedPluginAuth: RequestHandler = (req, res, next) => {
  const auth = req.body?.auth;
  if (
    auth &&
    typeof auth === 'object' &&
    !Array.isArray(auth) &&
    Object.keys(auth).some((field) => field.startsWith('LIBRECHAT_'))
  ) {
    res.status(400).json({ error: 'Reserved credential name' });
    return;
  }
  next();
};

/** Stores and clears one MCP server's customUserVars; both return the error instead of throwing. */
export interface MCPAuthWriter<T> {
  update: (field: string, value: string) => Promise<T | Error>;
  /** Must delete the field for this server only: servers can share a variable name. */
  remove: (field: string) => Promise<T | Error>;
}

/**
 * Applies a customUserVars save in order. A failed field does not stop the rest, so every
 * committed write is in `results` for the authorization fence; `error` is the last failure.
 */
export async function saveMCPAuthEntries<T>(
  entries: MCPAuthEntry[],
  writer: MCPAuthWriter<T>,
): Promise<{ results: Array<T | Error>; error?: Error }> {
  const results: Array<T | Error> = [];
  let error: Error | undefined;
  for (const [field, value] of entries) {
    const result = value === null ? await writer.remove(field) : await writer.update(field, value);
    if (result instanceof Error) {
      error = result;
    }
    results.push(result);
  }
  return error ? { results, error } : { results };
}
