import { validateSkillName } from '@librechat/data-schemas';
import {
  SKILL_NAME_MAX_LENGTH,
  normalizeServerName,
  MCP_SERVER_TITLE_PATTERN,
} from 'librechat-data-provider';
import type { MCPOptions } from 'librechat-data-provider';
import type { PluginMcpServer } from './types';

/** Names that mean something else on a plain object, which is how servers are passed on. */
const RESERVED_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

export interface NamedServer extends PluginMcpServer {
  /** The name the server has in LibreChat, and in the names of its tools. */
  key: string;
}

function isFree(key: string, taken: ReadonlySet<string>): boolean {
  return !RESERVED_NAMES.has(key) && !taken.has(key);
}

function chooseKey(name: string, pluginName: string, taken: ReadonlySet<string>): string {
  const key = normalizeServerName(name);
  if (isFree(key, taken)) {
    return key;
  }
  const qualified = `${pluginName}-${key}`;
  let candidate = qualified;
  for (let count = 2; !isFree(candidate, taken); count++) {
    candidate = `${qualified}-${count}`;
  }
  return candidate;
}

/**
 * Gives every server of one plugin a name that is unique across plugins and survives as part of a
 * tool name. Servers whose own name fits are served first, so `my_server` keeps its name when the
 * same plugin also declares `my server`. The declared name stays visible as the title.
 */
export function nameServers(
  servers: readonly PluginMcpServer[],
  pluginName: string,
  claimed: ReadonlySet<string>,
): NamedServer[] {
  const taken = new Set(claimed);
  const keys = new Map<string, string>();
  const claim = ({ name }: PluginMcpServer) => {
    const key = chooseKey(name, pluginName, taken);
    taken.add(key);
    keys.set(name, key);
  };
  const [fitting, others]: [PluginMcpServer[], PluginMcpServer[]] = [[], []];
  for (const server of servers) {
    (normalizeServerName(server.name) === server.name ? fitting : others).push(server);
  }
  fitting.forEach(claim);
  others.forEach(claim);

  return servers.map((server) => {
    const key = keys.get(server.name) ?? server.name;
    if (key === server.name || !MCP_SERVER_TITLE_PATTERN.test(server.name)) {
      return { ...server, key };
    }
    return { ...server, key, options: { ...server.options, title: server.name } };
  });
}

function isSkillName(name: string): boolean {
  return validateSkillName(name).length === 0;
}

function chooseSkillName(name: string, pluginName: string, taken: ReadonlySet<string>): string {
  const fits = (candidate: string) => isSkillName(candidate) && !taken.has(candidate);
  if (fits(name)) {
    return name;
  }
  const qualified = `${pluginName.replace(/[^a-z0-9-]/g, '-')}-${name}`;
  if (fits(qualified)) {
    return qualified;
  }
  const number = (base: string, count: number) => {
    const suffix = `-${count}`;
    return `${base.slice(0, SKILL_NAME_MAX_LENGTH - suffix.length)}${suffix}`;
  };
  const base = isSkillName(number(name, 2)) ? name : `skill-${name}`;
  let count = 2;
  while (taken.has(number(base, count))) {
    count += 1;
  }
  return number(base, count);
}

/**
 * The names the skills of one plugin have in LibreChat, by the names they declare. A skill keeps
 * its own, unless another plugin has it already or it is a word of the app such as `help`. Then the
 * plugin name goes in front, or, where that makes no valid name, a number behind.
 */
export function nameSkills(
  names: readonly string[],
  pluginName: string,
  claimed: ReadonlySet<string>,
): Map<string, string> {
  const taken = new Set(claimed);
  const chosen = new Map<string, string>();
  const fitting = names.filter((name) => isSkillName(name) && !claimed.has(name));
  for (const name of new Set([...fitting, ...names])) {
    const result = chooseSkillName(name, pluginName, taken);
    taken.add(result);
    chosen.set(name, result);
  }
  return chosen;
}

type ServerRecord = Record<string, MCPOptions>;

export interface MergedServers {
  /** The configured record itself when no plugin adds a server. */
  servers: ServerRecord | null | undefined;
  /** Plugin servers left out because the operator configured a server of that name. */
  skipped: string[];
}

/**
 * Adds plugin servers to the ones configured in `librechat.yaml`, which always win. Names are
 * compared as tool names spell them, so a configured `my server` also wins over `my_server`.
 */
export function mergePluginServers(
  configured: ServerRecord | null | undefined,
  plugins: ServerRecord,
): MergedServers {
  const taken = new Set(Object.keys(configured ?? {}).map(normalizeServerName));
  const added = Object.entries(plugins).filter(([name]) => !taken.has(name));
  return {
    servers: added.length > 0 ? { ...configured, ...Object.fromEntries(added) } : configured,
    skipped: Object.keys(plugins).filter((name) => taken.has(name)),
  };
}
