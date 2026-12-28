import { createHash } from 'node:crypto';
import { Constants } from 'librechat-data-provider';
import type { AllMethods, AppConfig } from '@librechat/data-schemas';
import type { AgentSecretField } from 'librechat-data-provider';
import type { ParsedServerConfig } from '~/mcp/types';
import type { AgentSecretValues } from './store';
import type { SecretAgent } from './slots';
import { carriesPerson, hasPlaceholder } from '~/mcp/utils';
import { getSecretOwner, usesSecret, own } from './slots';
import { decryptCredential } from '~/crypto/credentials';
import { getRunSecrets } from '~/agents/host/context';
import { getOptionalUserVars } from '~/mcp/optional';
import { allowsSecrets } from '../secrets/refusal';
import { AgentCredentialError } from './errors';

/** The slot of an MCP server, by the name it has in the configuration. */
export const getServerSlot = (serverName: string): string => `${Constants.mcp_prefix}${serverName}`;

export const isServerSlot = (slot: string): boolean => slot.startsWith(Constants.mcp_prefix);
export const getServerName = (slot: string): string => slot.slice(Constants.mcp_prefix.length);

/** The servers that an agent uses with a secret of its own, wherever they are configured. */
export const getKeyedServers = (agent: SecretAgent): string[] =>
  (agent.secret_tools ?? []).filter(isServerSlot).map(getServerName);

/**
 * Whether a server can be used with a secret of an agent. Not one that signs the person in or is
 * sent something of theirs: an editor's value could then decide where that goes.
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

/** The fields of a server that a secret can fill, or nothing where it takes none of an agent. */
export function getServerFields(server: ParsedServerConfig): AgentSecretField[] | undefined {
  if (!takesAgentKey(server)) return undefined;
  const optional = getOptionalUserVars(server);
  return Object.entries(server.customUserVars ?? {}).map(([name, field]) => ({
    name,
    ...(field?.title && { title: field.title }),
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
 * The agent's own copy of a server's configuration, where the agent uses a secret for it.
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
    agent?: SecretAgent | null;
    config?: Pick<AppConfig, 'endpoints'> | null;
  },
): T {
  if (!usesSecret(agent, getServerSlot(serverName))) return server;
  return {
    ...server,
    agentKey: { agentId: getSecretOwner(agent), allowed: allowsSecrets(config ?? undefined) },
  };
}

/**
 * Names where a server sends its values. A secret that was switched on for one place is not used
 * for another, so the address and the headers count in full, with their placeholders.
 */
export function digestServerTarget(server: ParsedServerConfig): string {
  const fields: Record<string, unknown> = { ...server };
  const { source, authorization_type, custom_header } = server.apiKey ?? {};
  const target = {
    url: server.url,
    proxy: fields.proxy,
    headers: fields.headers,
    requestHeaders: fields.requestHeaders,
    apiKey: { source, authorization_type, custom_header },
    command: fields.command,
    args: fields.args,
    env: fields.env,
  };
  const text = JSON.stringify(target, (_key, value: unknown) =>
    value != null && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
      : value,
  );
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Whether one of the fields decides where the others are sent. The values of the agent and of the
 * person are then never combined, or one of them could direct the value of the other.
 */
export function hasSteeringField(server: ParsedServerConfig): boolean {
  const fields = Object.keys(server.customUserVars ?? {});
  const test = (text: string) => fields.some((name) => text.includes(`{{${name}}}`));
  return [
    server.url,
    'proxy' in server ? server.proxy : undefined,
    'command' in server ? server.command : undefined,
    'args' in server ? server.args : undefined,
    'env' in server ? server.env : undefined,
  ].some((value) => hasPlaceholder(value, { test }));
}

/** Whether a person can still have to add a value where the agent has a secret for another one. */
export const combinesOwnValues = (server: ParsedServerConfig): boolean =>
  Object.keys(server.customUserVars ?? {}).length > 1 && !hasSteeringField(server);

export interface ServerKeyQuestion {
  agentId: string;
  serverName: string;
  server: ParsedServerConfig;
}

/** Reads the values an agent has for a server, and fails where they are not to be used. */
export type ServerKeyReader = (question: ServerKeyQuestion) => Promise<AgentSecretValues>;

/** Reads the secrets that an agent uses for a server. The web process does so for a run. */
export function createServerKeyReader({
  findToolSecrets,
}: Pick<AllMethods, 'findToolSecrets'>): ServerKeyReader {
  return async ({ agentId, serverName, server }) => {
    if (!takesAgentKey(server)) throw new AgentCredentialError('server_not_allowed');
    const target = digestServerTarget(server);
    const run = getRunSecrets();
    if (run) {
      const answer = await run.serverValues({ agentId, server: serverName, target });
      if ('code' in answer) throw new AgentCredentialError(answer.code);
      return answer.values;
    }
    const rows = await findToolSecrets({ agentId, tool: getServerSlot(serverName) });
    /** One that the server no longer asks for is left out, and does not count as missing. */
    const used = rows.filter(({ field }) => own(server.customUserVars ?? {}, field) != null);
    if (used.length === 0) throw new AgentCredentialError('key_needed');
    if (used.some((row) => row.target !== target)) throw new AgentCredentialError('server_changed');
    const values = await Promise.all(
      used.map(async ({ field, value }) => {
        if (value == null) throw new AgentCredentialError('key_needed');
        return [field, await decryptCredential(value)] as const;
      }),
    );
    return Object.fromEntries(values);
  };
}
