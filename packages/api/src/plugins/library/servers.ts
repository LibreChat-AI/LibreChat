import { createHash } from 'crypto';
import {
  PermissionTypes,
  MCPServerUserInputSchema,
  MCP_SERVER_TITLE_PATTERN,
} from 'librechat-data-provider';
import type { StoredPackage, PackageCache } from './packages';
import type { PluginFinder, PluginUser } from './installed';
import type { PluginMcpServer } from '../types';
import { getSafeErrorMetadata } from '~/utils/errors';
import { loadPluginServers } from '../load';

/** A server as the package describes it. Nothing a person entered is ever part of it. */
export interface PluginServerOptions {
  type: 'sse' | 'streamable-http';
  url: string;
  title?: string;
  headers?: Record<string, string>;
  source: 'user';
  pluginId: string;
  /** A chat never stops for the sign-in of a server that the model may not need. */
  oauthPrompt: 'on_use';
}

export interface PluginServer {
  name: string;
  options: PluginServerOptions;
}

/** With the end of a name 33 characters, which leaves room for the name of a tool: models allow 64
 * for both and the delimiter between them. */
const MAX_WORDS = 15;

const cut = (text: string): string =>
  text
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .slice(0, MAX_WORDS)
    .replace(/^-+|-+$/g, '');

/**
 * The name of a server in LibreChat and in its tools. Sign-ins and keys are kept under it, so a
 * server with another address or other headers has another name and never gets what a person gave to
 * the first one. So two versions of a plugin, each in its own agent, never share a connection either.
 * It depends on nothing else a person has.
 *
 * It ends with `-_` and 64 bits of the hash. A server that a person names has only letters, digits
 * and hyphens (`generateServerNameFromTitle`), or `mcp-` and 16 characters, so the two never meet.
 * The hyphen before the underscore keeps words such as `mcp` from reading as a delimiter in the
 * name of a tool.
 */
export function namePluginServer(
  { pluginId, name: plugin }: Pick<StoredPackage, 'pluginId' | 'name'>,
  {
    name,
    url,
    type,
    headers = {},
  }: { name: string; url: string; type?: string; headers?: Record<string, string> },
): string {
  const sent = Object.keys(headers)
    .sort()
    .map((key) => [key, headers[key]]);
  const hash = createHash('sha256').update(JSON.stringify([pluginId, name, type, url, sent]));
  const words = name === plugin ? name : `${plugin}-${name}`;
  return `${cut(words)}-_${hash.digest('hex').slice(0, 16)}`;
}

/** The remote ones of the servers a package declares. Local ones need a computer and are left out. */
export const toPluginServers = (
  declaredServers: readonly PluginMcpServer[],
  stored: Pick<StoredPackage, 'pluginId' | 'name' | 'displayName'>,
): PluginServer[] =>
  declaredServers.flatMap(({ name, options: declared }) => {
    if (declared.type !== 'sse' && declared.type !== 'streamable-http') {
      return [];
    }
    const { type, url, headers } = declared;
    const title = `${stored.displayName ?? stored.name} ${name}`;
    const described = {
      type,
      url,
      ...(headers && { headers }),
      ...(MCP_SERVER_TITLE_PATTERN.test(title) && { title }),
    };
    /** The same rules as for a server that a person enters by hand. */
    if (!MCPServerUserInputSchema.safeParse(described).success) {
      return [];
    }
    const options: PluginServerOptions = {
      ...described,
      source: 'user',
      oauthPrompt: 'on_use',
      pluginId: stored.pluginId,
    };
    return [{ options, name: namePluginServer(stored, { name, type, url, headers }) }];
  });

/** The remote servers of an unpacked package. */
export const readServers = async (root: string, stored: StoredPackage): Promise<PluginServer[]> =>
  stored.summary.servers === 0
    ? []
    : toPluginServers((await loadPluginServers(root)).servers, stored);

/** Whether a server with this name can be one of the plugin, without reading its package. */
export const mayHaveServer = (plugin: string, server: string): boolean => {
  const start = cut(plugin);
  return start === '' || server.startsWith(`${start}-`);
};

/** What a name of `namePluginServer` looks like. */
const isPluginServerName = (name: string): boolean => /-_[0-9a-f]{16}$/.test(name);

export interface PluginServersDeps extends Pick<PluginFinder, 'findInstalled' | 'mayUse'> {
  /** The agents with plugins that this person may use, or only those that can have this server. */
  findAgents: (
    user: PluginUser,
    server?: string,
  ) => Promise<{ id: string; versions: StoredPackage[] }[]>;
  packages: PackageCache<{ servers: readonly PluginServer[] }>;
  logger: { error: (...args: unknown[]) => void };
}

/** A server that a person has only through the agents in `conveyedBy`. */
export interface AgentServerOptions extends PluginServerOptions {
  consumeOnly?: true;
  conveyedBy?: string[];
}

export interface PluginServers {
  /** The remote servers of these versions, by name. */
  listServers: (versions: readonly StoredPackage[]) => Promise<Record<string, PluginServerOptions>>;
  /** Those of the plugins a person has switched on. */
  findOwnServers: (user: PluginUser) => Promise<Record<string, PluginServerOptions>>;
  /** All a person can reach, their own and those of agents, or only the one with this name. */
  findServers: (
    user: PluginUser & { name?: string },
  ) => Promise<Record<string, AgentServerOptions>>;
}

export function createPluginServers({
  findInstalled,
  findAgents,
  packages,
  mayUse,
  logger,
}: PluginServersDeps): PluginServers {
  const uses = PermissionTypes.MCP_SERVERS;

  async function listServers(
    versions: readonly StoredPackage[],
    only?: string,
  ): Promise<Record<string, PluginServerOptions>> {
    const plugins = versions.filter(
      ({ name, summary }) =>
        summary.servers > 0 && (only === undefined || mayHaveServer(name, only)),
    );
    const found = await Promise.all(
      plugins.map(async (stored): Promise<readonly PluginServer[]> => {
        try {
          return (await packages.get(stored)).servers;
        } catch (error) {
          /** The other plugins still work. */
          logger.error('[plugins] The servers of a plugin cannot be read', {
            pluginId: stored.pluginId,
            ...getSafeErrorMetadata(error),
          });
          return [];
        }
      }),
    );
    return Object.fromEntries(
      found
        .flat()
        .filter(({ name }) => only === undefined || name === only)
        .map(({ name, options }) => [name, options]),
    );
  }

  async function findConveyed(
    user: PluginUser,
    only?: string,
  ): Promise<Record<string, AgentServerOptions>> {
    if (!(await mayUse(user, uses))) {
      return {};
    }
    const agents = await Promise.all(
      (await findAgents(user, only)).map(async ({ id, versions }) => ({
        id,
        servers: await listServers(versions, only),
      })),
    );
    const conveyed: Record<string, AgentServerOptions> = {};
    for (const { id, servers } of agents) {
      for (const [name, options] of Object.entries(servers)) {
        const conveyedBy = [...(conveyed[name]?.conveyedBy ?? []), id];
        conveyed[name] = { ...options, consumeOnly: true, conveyedBy };
      }
    }
    return conveyed;
  }

  return {
    listServers: (versions) => listServers(versions),
    findOwnServers: async (user) => listServers(await findInstalled(user, { uses })),
    findServers: async ({ name, ...user }) => {
      if (name !== undefined && !isPluginServerName(name)) {
        return {};
      }
      const own = await listServers(await findInstalled(user, { uses }), name);
      if (name !== undefined && own[name]) {
        return own;
      }
      return { ...(await findConveyed(user, name)), ...own };
    },
  };
}
