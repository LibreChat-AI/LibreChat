import { createHash } from 'crypto';
import {
  PermissionTypes,
  MCPServerUserInputSchema,
  MCP_SERVER_TITLE_PATTERN,
} from 'librechat-data-provider';
import type { FindInstalledPlugins, PluginUser } from './installed';
import type { StoredPackage, PackageCache } from './packages';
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
 * server with another address has another name and never gets what a person gave to the first one.
 * It depends on nothing else a person has.
 *
 * It ends with `-_` and 64 bits of the hash. A server that a person names has only letters, digits
 * and hyphens (`generateServerNameFromTitle`), or `mcp-` and 16 characters, so the two never meet.
 * The hyphen before the underscore keeps words such as `mcp` from reading as a delimiter in the
 * name of a tool.
 */
export function namePluginServer(
  { pluginId, name: plugin }: Pick<StoredPackage, 'pluginId' | 'name'>,
  { name, url, type }: { name: string; url: string; type?: string },
): string {
  const hash = createHash('sha256').update(JSON.stringify([pluginId, name, type, url]));
  const words = name === plugin ? name : `${plugin}-${name}`;
  return `${cut(words)}-_${hash.digest('hex').slice(0, 16)}`;
}

/** The remote servers of an unpacked package. Local ones need a computer and are left out. */
export async function readServers(root: string, stored: StoredPackage): Promise<PluginServer[]> {
  if (stored.summary.servers === 0) {
    return [];
  }
  const { servers } = await loadPluginServers(root);
  return servers.flatMap(({ name, options: declared }) => {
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
    return [{ options, name: namePluginServer(stored, { name, type, url }) }];
  });
}

export interface PluginServersDeps {
  findPlugins: FindInstalledPlugins;
  packages: PackageCache<{ servers: readonly PluginServer[] }>;
  logger: { error: (...args: unknown[]) => void };
}

/** The remote servers of the plugins a person has switched on, by name. */
export type FindPluginServers = (user: PluginUser) => Promise<Record<string, PluginServerOptions>>;

export function createPluginServers({
  findPlugins,
  packages,
  logger,
}: PluginServersDeps): FindPluginServers {
  return async (user) => {
    const plugins = (await findPlugins(user, { uses: PermissionTypes.MCP_SERVERS })).filter(
      ({ summary }) => summary.servers > 0,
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
    return Object.fromEntries(found.flat().map(({ name, options }) => [name, options]));
  };
}
