import { z } from 'zod';
import { createHash } from 'node:crypto';
import { Constants } from 'librechat-data-provider';
import type { AgentToolKeys, AgentSecretField } from 'librechat-data-provider';
import type { AllMethods, AppConfig } from '@librechat/data-schemas';
import type { CredentialWriteFormat } from '~/crypto/credentials';
import type { ParsedServerConfig } from '~/mcp/types';
import type { AgentSecretValues } from './store';
import { decryptCredential, encryptCredential } from '~/crypto/credentials';
import { getRunSecrets } from '~/agents/host/context';
import { getOptionalUserVars } from '~/mcp/optional';
import { AgentCredentialError } from './errors';
import { getCredentialChoice } from './slots';
import { carriesPerson } from '~/mcp/utils';
import { allowsToolKeys } from './allowed';

/** The slot of an MCP server, by the name it has in the configuration. */
export const getServerSlot = (serverName: string): string => `${Constants.mcp_prefix}${serverName}`;

export const isServerSlot = (slot: string): boolean => slot.startsWith(Constants.mcp_prefix);
export const getServerName = (slot: string): string => slot.slice(Constants.mcp_prefix.length);

/** The servers that an agent uses with a key of its own, wherever they are configured. */
export const getKeyedServers = (keys: AgentToolKeys = {}): string[] =>
  Object.entries(keys).flatMap(([slot, choice]) =>
    choice === 'agent' && isServerSlot(slot) ? [getServerName(slot)] : [],
  );

/**
 * Whether a server can be used with a key of an agent. Not one that signs the person in or is sent
 * something of theirs: an editor's value could then decide where that goes.
 */
export function takesAgentKey(server: ParsedServerConfig): boolean {
  return (
    server.requiresOAuth === false &&
    server.oauth == null &&
    server.obo == null &&
    Object.keys(server.customUserVars ?? {}).length > 0 &&
    !carriesPerson(server)
  );
}

/** What makes up the key of a server, or nothing where it takes none of an agent. */
export function getServerFields(server: ParsedServerConfig): AgentSecretField[] | undefined {
  if (!takesAgentKey(server)) return undefined;
  const optional = getOptionalUserVars(server);
  return Object.entries(server.customUserVars ?? {}).map(([name, field]) => ({
    name,
    required: !optional.includes(name),
    sensitive: field?.sensitive !== false,
  }));
}

/** The values that are secrets, for taking them out of what the server answers. */
export const getServerSecrets = (server: ParsedServerConfig, values: AgentSecretValues): string[] =>
  Object.entries(values).flatMap(([name, value]) =>
    server.customUserVars?.[name]?.sensitive === false ? [] : [value],
  );

/**
 * The agent's own copy of a server's configuration, where the agent uses a key of its own for it.
 * What is opened with the copy belongs to the run and to this agent, and is never kept for the
 * person. The configuration that was passed in stays as it is.
 */
export function bindAgentKey<T extends ParsedServerConfig>(
  server: T,
  {
    serverName,
    agent,
    config,
  }: {
    serverName: string;
    agent?: { id?: string; tool_keys?: AgentToolKeys } | null;
    config?: Pick<AppConfig, 'endpoints'> | null;
  },
): T {
  if (getCredentialChoice(agent?.tool_keys, getServerSlot(serverName)) !== 'agent') return server;
  return {
    ...server,
    agentKey: { agentId: agent?.id ?? '', allowed: allowsToolKeys(config) },
  };
}

/**
 * Where a server's values are sent. A key that was saved for one place is not used for another, so
 * the address and the headers count in full, with their placeholders.
 */
export function getServerTarget(server: ParsedServerConfig): string {
  const fields: Record<string, unknown> = { ...server };
  const { source, authorization_type, custom_header } = server.apiKey ?? {};
  const target = {
    dbId: server.dbId,
    url: server.url,
    proxy: fields.proxy,
    headers: fields.headers,
    requestHeaders: fields.requestHeaders,
    apiKey: { source, authorization_type, custom_header },
    command: fields.command,
    args: fields.args,
    env: fields.env,
  };
  return JSON.stringify(target, (_key, value: unknown) =>
    value != null && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
      : value,
  );
}

/** Names a target without what is in it, for a process that asks another one for the values. */
export const digestServerTarget = (server: ParsedServerConfig): string =>
  createHash('sha256').update(getServerTarget(server)).digest('hex');

const serverKeySchema = z.object({ target: z.string(), values: z.record(z.string(), z.string()) });

/** The target is sealed with the values, so neither can be exchanged on its own. */
export const sealServerKey = (
  server: ParsedServerConfig,
  values: AgentSecretValues,
  format?: CredentialWriteFormat,
): Promise<string> =>
  encryptCredential(JSON.stringify({ target: getServerTarget(server), values }), format);

export interface ServerKeyQuestion {
  agentId: string;
  serverName: string;
  server: ParsedServerConfig;
}

/** Reads the values an agent has for a server, and fails where they are not to be used. */
export type ServerKeyReader = (question: ServerKeyQuestion) => Promise<AgentSecretValues>;

/** Reads the key that an agent has for a server. The web process does so for a run. */
export function createServerKeyReader({
  findAgentSecretValue,
}: Pick<AllMethods, 'findAgentSecretValue'>): ServerKeyReader {
  return async ({ agentId, serverName, server }) => {
    if (!takesAgentKey(server)) throw new AgentCredentialError('server_not_allowed', 'agent');
    const run = getRunSecrets();
    if (run) {
      const target = digestServerTarget(server);
      const answer = await run.serverValues({ agentId, server: serverName, target });
      if ('code' in answer) throw new AgentCredentialError(answer.code, 'agent');
      return answer.values;
    }
    const sealed = await findAgentSecretValue({ agentId, slot: getServerSlot(serverName) });
    if (sealed == null) throw new AgentCredentialError('key_needed', 'agent');
    const { target, values } = serverKeySchema.parse(JSON.parse(await decryptCredential(sealed)));
    if (target !== getServerTarget(server)) {
      throw new AgentCredentialError('server_changed', 'agent');
    }
    return values;
  };
}
