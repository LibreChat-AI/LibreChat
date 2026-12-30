import { logger } from '@librechat/data-schemas';
import { Constants, buildServerNameAliases } from 'librechat-data-provider';
import type { AgentSecretField, AgentSecretTool, TCustomConfig } from 'librechat-data-provider';
import type { AllMethods, AppConfig, IUser } from '@librechat/data-schemas';
import type { AgentSecretRequestContext, StoredAgent } from './refusal';
import type { ToolManifest } from '../credentials/slots';
import type { ParsedServerConfig } from '~/mcp/types';
import type { WebSearchEnv } from '~/web/web';
import {
  isServerSlot,
  getServerName,
  getServerSlot,
  takesAgentKey,
  getServerFields,
  hasSteeringField,
  digestServerTarget,
} from '../credentials/server';
import { getCredentialSlot, getSlotFields, own } from '../credentials/slots';
import { getSafeErrorMetadata } from '~/utils/errors';
import { splitMCPToolKey } from '~/mcp/utils';
import { allowsSecrets } from './refusal';

export interface SecretToolDeps {
  /** The built-in tools by their key, with the fields each one takes. */
  manifest: ToolManifest;
  env: WebSearchEnv;
  mcp: {
    /** Whether the editor may use MCP servers at all. */
    canUse: (req: AgentSecretRequestContext) => Promise<boolean>;
    /** The servers that this person can reach, by name. */
    resolve: (
      userId: string,
      user: IUser,
    ) => Promise<Record<string, ParsedServerConfig | undefined>>;
  };
}

type Servers = ReadonlyMap<string, ParsedServerConfig | undefined>;

/** What the tools of an agent ask for, as one editor can reach them. */
export interface SecretTools {
  /** The agent's own tools, and those in `used`, each with what a secret can fill. */
  list: (agent: StoredAgent, used: string[]) => AgentSecretTool[];
  /** The field that a secret is to fill, or nothing where the tool has none of that name. */
  find: (tool: string, field: string) => AgentSecretField | undefined;
  /** Names where a server sends its values now. Built-in tools have no such place. */
  getTarget: (tool: string) => string | undefined;
}

/** The tools as secrets name them. Those of one MCP server share the server's name. */
function getAttachedSlots(tools: string[], servers: Servers | ReadonlySet<string>): string[] {
  const names = [...servers.keys()];
  const aliases = buildServerNameAliases(names);
  const candidates = [...names, ...aliases.keys()];
  const slots = tools.map((tool) => {
    const [, name] = tool.includes(Constants.mcp_delimiter)
      ? splitMCPToolKey(tool, candidates)
      : [];
    if (!name) return getCredentialSlot(tool);
    return getServerSlot(servers.has(name) ? name : (aliases.get(name) ?? name));
  });
  return [...new Set(slots)];
}

/** Stage only settings for the filtered copy. The agent becomes visible with its final tool list. */
export async function withCopiedAgentSecrets<T>(
  db: Pick<AllMethods, 'copyAgentSecrets' | 'deleteCopiedAgentSecrets'>,
  config: Pick<AppConfig, 'endpoints'> | undefined,
  fromAgentId: string,
  {
    id,
    tools = [],
    mcpServerNames = [],
  }: { id: string; tools?: string[]; mcpServerNames?: string[] },
  create: (slots?: string[]) => Promise<T>,
): Promise<T> {
  if (!allowsSecrets(config)) return create();
  const attached = new Set(getAttachedSlots(tools, new Set(mcpServerNames)));
  try {
    const slots = await db.copyAgentSecrets(fromAgentId, id, attached);
    return await create(slots.length ? slots : undefined);
  } catch (error) {
    await db.deleteCopiedAgentSecrets(id).catch((cleanupError) => {
      logger.error(
        '[agentSecrets] Failed to remove copied settings',
        getSafeErrorMetadata(cleanupError),
      );
    });
    throw error;
  }
}

function describeServer(tool: string, servers: Servers): Omit<AgentSecretTool, 'attached'> {
  const name = getServerName(tool);
  const server = servers.get(name);
  const base = { tool, kind: 'mcp' as const, name: server?.title ?? name, combines: false };
  const icon = server?.iconPath;
  if (!server) return { ...base, fields: [], blocked: 'unavailable' };
  const shown = { ...base, ...(icon && { icon }) };
  const fields = getServerFields(server);
  if (fields) return { ...shown, fields, combines: !hasSteeringField(server) };
  /** What keeps it from taking one is that it asks for nothing, or something of the person. */
  const probe = { ...server, customUserVars: { KEY: { title: '', description: '' } } };
  return { ...shown, fields: [], blocked: takesAgentKey(probe) ? 'no_key' : 'signs_in' };
}

export async function loadSecretTools(
  { manifest, env, mcp }: SecretToolDeps,
  req: AgentSecretRequestContext,
  /** Whether any of the tools in question is one of an MCP server. */
  needsServers: boolean,
): Promise<SecretTools> {
  const { user, config } = req;
  const canUse = needsServers && user != null && (await mcp.canUse(req));
  const servers: Servers = new Map(canUse ? Object.entries(await mcp.resolve(user.id, user)) : []);
  const webSearch: TCustomConfig['webSearch'] = config?.webSearch;

  function describe(tool: string): Omit<AgentSecretTool, 'attached'> | undefined {
    if (isServerSlot(tool)) return describeServer(tool, servers);
    const fields = getSlotFields(tool, { env, manifest, webSearch });
    if (!fields?.length) return undefined;
    const { name, icon } = own(manifest, tool) ?? {};
    return {
      tool,
      kind: 'builtin',
      combines: false,
      fields,
      ...(name && { name }),
      ...(icon && { icon }),
    };
  }

  return {
    list: (agent, used) => {
      const attached = getAttachedSlots(agent.tools ?? [], servers);
      return [...new Set([...attached, ...used])].flatMap((tool) => {
        const found = describe(tool);
        return found ? [{ ...found, attached: attached.includes(tool) }] : [];
      });
    },
    find: (tool, field) => describe(tool)?.fields.find(({ name }) => name === field),
    getTarget: (tool) => {
      const server = isServerSlot(tool) ? servers.get(getServerName(tool)) : undefined;
      return server && digestServerTarget(server);
    },
  };
}

/** Whether a tool in a list of an agent's tools, or in the uses of a secret, is a server's. */
export const isServerTool = (tool: string): boolean =>
  tool.includes(Constants.mcp_delimiter) || isServerSlot(tool);
