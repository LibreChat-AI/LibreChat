import fs from 'fs';
import path from 'path';
import { createHash } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import { DEFAULT_PLUGIN_HOOK_TIMEOUT_MS } from 'librechat-data-provider';
import type { MCPOptions, PluginGuardFailure, TCustomConfig } from 'librechat-data-provider';
import type { LoadedPlugin, PluginDiagnostic } from './types';
import type { PluginHookCapabilities } from '~/agents/hooks';
import type { DeploymentSkill } from '~/skills';
import {
  DEPLOYMENT_PLUGINS_DIR_ENV,
  DEFAULT_DEPLOYMENT_PLUGINS_DIR,
  DEPLOYMENT_PLUGIN_DATA_DIR_ENV,
  DEFAULT_DEPLOYMENT_PLUGIN_DATA_DIR,
} from './constants';
import { nameServers, nameSkills } from './names';
import { findMissingGuards } from './required';
import { loadPlugin } from './load';

export interface DeploymentPluginOptions {
  projectRoot?: string;
  env?: NodeJS.ProcessEnv;
  hookCapabilities?: PluginHookCapabilities;
  /** `agentPlugins` of librechat.yaml. */
  config?: TCustomConfig['agentPlugins'];
}

interface DirectoryResolution {
  directory: string;
  explicitlyConfigured: boolean;
}

function resolveDirectory(
  envKey: string,
  fallback: string,
  options: DeploymentPluginOptions,
): DirectoryResolution {
  const env = options.env ?? process.env;
  const projectRoot = options.projectRoot ?? process.cwd();
  const configured = env[envKey]?.trim();
  const raw = configured && configured.length > 0 ? configured : fallback;
  return {
    directory: path.isAbsolute(raw) ? raw : path.resolve(projectRoot, raw),
    explicitlyConfigured: configured != null && configured.length > 0,
  };
}

export function resolveDeploymentPluginDirectory(
  options: DeploymentPluginOptions = {},
): DirectoryResolution {
  return resolveDirectory(DEPLOYMENT_PLUGINS_DIR_ENV, DEFAULT_DEPLOYMENT_PLUGINS_DIR, options);
}

export function resolveDeploymentPluginDataDirectory(
  options: DeploymentPluginOptions = {},
): string {
  return resolveDirectory(
    DEPLOYMENT_PLUGIN_DATA_DIR_ENV,
    DEFAULT_DEPLOYMENT_PLUGIN_DATA_DIR,
    options,
  ).directory;
}

/** The portable hooks of a plugin without the folders of this machine, which another may not have. */
function describePortableHooks({
  root,
  dataDirectory = '',
  portableHooks = {},
}: Pick<LoadedPlugin, 'root' | 'dataDirectory' | 'portableHooks'>): unknown {
  const strip = (value: string): string => {
    const inRoot = value.replaceAll(root, '${PLUGIN_ROOT}');
    return dataDirectory ? inRoot.replaceAll(dataDirectory, '${PLUGIN_DATA}') : inRoot;
  };
  return Object.entries(portableHooks)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([event, handlers]) => [
      event,
      handlers.map(({ command, args }) => [command, ...args].map(strip)),
    ]);
}

/**
 * Holds the plugins installed by the operator. Names are unique across the
 * registry: a later plugin declaring an already-claimed plugin name is refused,
 * while its skills and MCP servers get names of their own.
 */
export class DeploymentPluginRegistry {
  private readonly plugins: LoadedPlugin[] = [];
  private readonly pluginsByName = new Map<string, LoadedPlugin>();
  private readonly skillsByName = new Map<string, DeploymentSkill>();
  private readonly serversByName = new Map<string, MCPOptions>();
  /** Where a server comes from, by the name it has in LibreChat. */
  private readonly serverOrigins = new Map<string, { plugin: string; name: string }>();
  private readonly rejections: PluginDiagnostic[] = [];
  private digest?: string;

  constructor(
    private readonly directory: string | null,
    loaded: LoadedPlugin[] = [],
    /** The operator's rule for a guard that fails. */
    readonly onGuardFailure: PluginGuardFailure | undefined = undefined,
    /** Whether the operator wants no start and no run without every declared guard. */
    readonly requireGuards: boolean = false,
    /** How long one portable hook may run. */
    readonly hookTimeoutMs: number = DEFAULT_PLUGIN_HOOK_TIMEOUT_MS,
  ) {
    for (const plugin of loaded) {
      this.add(plugin);
    }
  }

  private add(plugin: LoadedPlugin): void {
    /**
     * `PLUGIN_DATA` is derived from the manifest name, so two packages claiming
     * one name would share a persistent directory and overwrite each other's
     * state. The later package is refused before any of its components land.
     */
    const claimed = this.pluginsByName.get(plugin.manifest.name);
    if (claimed !== undefined) {
      this.rejections.push({
        code: 'manifest_name_conflict',
        severity: 'error',
        message: `Plugin name "${plugin.manifest.name}" is already claimed by ${claimed.root}; this package was skipped`,
        location: plugin.root,
      });
      return;
    }
    this.pluginsByName.set(plugin.manifest.name, plugin);

    const skillNames = nameSkills(
      plugin.skills.map((skill) => skill.name),
      plugin.manifest.name,
      new Set(this.skillsByName.keys()),
    );
    for (const skill of plugin.skills) {
      const name = skillNames.get(skill.name) ?? skill.name;
      if (name !== skill.name) {
        plugin.diagnostics.push({
          code: 'skill_renamed',
          severity: 'warning',
          message: `Skill "${skill.name}" is called "${name}" in LibreChat`,
          location: `skills/${skill.name}`,
        });
      }
      this.skillsByName.set(name, { ...skill, name });
    }

    const claimedServers = new Set(this.serversByName.keys());
    for (const server of nameServers(plugin.mcpServers, plugin.manifest.name, claimedServers)) {
      if (server.key !== server.name) {
        plugin.diagnostics.push({
          code: 'mcp_server_renamed',
          severity: 'warning',
          message: `MCP server "${server.name}" is called "${server.key}" in LibreChat and in its tool names`,
          location: 'mcp.json',
        });
      }
      this.serversByName.set(server.key, server.options);
      this.serverOrigins.set(server.key, { plugin: plugin.manifest.name, name: server.name });
    }

    this.plugins.push(plugin);
  }

  addRejection(diagnostics: PluginDiagnostic[]): void {
    this.rejections.push(...diagnostics);
  }

  getDirectory(): string | null {
    return this.directory;
  }

  list(): LoadedPlugin[] {
    return this.plugins;
  }

  skills(): DeploymentSkill[] {
    return Array.from(this.skillsByName.values());
  }

  /** Plugin MCP servers keyed by server name, shaped for `appConfig.mcpConfig`. */
  mcpServers(): Record<string, MCPOptions> {
    return Object.fromEntries(this.serversByName);
  }

  /**
   * What the hooks of a plugin may call the MCP server `key` besides `key`: Claude puts the name of
   * the plugin in front, and a plugin knows its own servers by the names it declares.
   */
  serverNames(pluginName: string, key: string): string[] {
    const origin = this.serverOrigins.get(key);
    if (origin === undefined) {
      return [];
    }
    const { plugin, name } = origin;
    return [`plugin_${plugin}_${name}`, ...(plugin === pluginName ? [name] : [])];
  }

  /**
   * Stands for the plugins, their hooks and the rule for failed guards, so that two processes can
   * tell whether they have the same. Programs behind the hooks are not compared, and neither are
   * folders, which can differ between two machines.
   */
  fingerprint(): string {
    this.digest ??= createHash('sha256')
      .update(
        JSON.stringify([
          this.plugins.map(({ manifest, hooks, ...plugin }) => [
            manifest.name,
            manifest.version,
            hooks?.plan.entries.map((entry) => [
              entry.status,
              entry.sourceEvent,
              entry.sourceMatcher,
              entry.matcher,
              entry.condition,
              entry.timeoutMs,
              entry.handler,
            ]),
            describePortableHooks(plugin),
          ]),
          [...this.skillsByName.keys()],
          [...this.serversByName.keys()],
          this.onGuardFailure,
          this.hookTimeoutMs,
        ]),
      )
      .digest('base64url');
    return this.digest;
  }

  diagnostics(): PluginDiagnostic[] {
    return [
      ...this.rejections,
      ...this.plugins.flatMap(({ manifest, diagnostics }) =>
        diagnostics.map((diagnostic) => ({ ...diagnostic, plugin: manifest.name })),
      ),
    ];
  }
}

let registry = new DeploymentPluginRegistry(null, []);

export function getDeploymentPluginRegistry(): DeploymentPluginRegistry {
  return registry;
}

export function getDeploymentPluginSkills(): DeploymentSkill[] {
  return registry.skills();
}

export function getDeploymentPluginMcpServers(): Record<string, MCPOptions> {
  return registry.mcpServers();
}

async function listPackages(directory: string): Promise<string[]> {
  const entries = await fs.promises.readdir(directory, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => path.join(directory, entry.name))
    .sort();
}

/** Ends the start when a declared guard will not run. The reasons are in the log by then. */
async function assertGuards(directory: string, plugins: readonly LoadedPlugin[]): Promise<void> {
  const roots = await listPackages(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {
      return [];
    }
    throw error;
  });
  const missing = await findMissingGuards(roots, plugins);
  if (missing.length > 0) {
    const places = missing.map(({ location, count }) => `${location} (${count})`).join(', ');
    throw new Error(
      `agentPlugins.requireGuards is set, but these files declare guards that will not run: ${places}`,
    );
  }
}

/**
 * Scans a directory of Agent Plugins packages. Each immediate child directory
 * is one plugin; a rejected plugin is reported and skipped so the remaining
 * packages still load.
 */
export async function loadPluginsFromDirectory(
  directory: string,
  options: DeploymentPluginOptions & { explicitlyConfigured?: boolean } = {},
): Promise<DeploymentPluginRegistry> {
  const { onGuardFailure, requireGuards, hookTimeoutMs } = options.config ?? {};
  let candidates: string[];
  try {
    candidates = await listPackages(directory);
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === 'ENOENT' &&
      options.explicitlyConfigured !== true
    ) {
      return new DeploymentPluginRegistry(
        directory,
        [],
        onGuardFailure,
        requireGuards,
        hookTimeoutMs,
      );
    }
    throw new Error(`Deployment plugins directory could not be read: ${directory}`);
  }

  const dataRoot = resolveDeploymentPluginDataDirectory(options);

  const results = await Promise.all(
    candidates.map((candidate) =>
      loadPlugin(candidate, {
        dataRoot,
        maxLinkedFiles: options.config?.maxLinkedFiles,
        ...(options.hookCapabilities !== undefined && {
          hookCapabilities: options.hookCapabilities,
        }),
      }),
    ),
  );

  const loaded: LoadedPlugin[] = [];
  const rejections: PluginDiagnostic[] = [];
  for (const result of results) {
    if (result.status === 'loaded') {
      loaded.push(result.plugin);
      continue;
    }
    /**
     * A rejected package has no manifest name to identify it, so its directory
     * is the only thing that tells an operator which one to fix.
     */
    for (const diagnostic of result.diagnostics) {
      rejections.push({
        ...diagnostic,
        location:
          diagnostic.location === undefined ? result.root : `${result.root}/${diagnostic.location}`,
      });
    }
  }

  const nextRegistry = new DeploymentPluginRegistry(
    directory,
    loaded,
    onGuardFailure,
    requireGuards,
    hookTimeoutMs,
  );
  nextRegistry.addRejection(rejections);
  return nextRegistry;
}

function reportDiagnostics(current: DeploymentPluginRegistry): void {
  for (const diagnostic of current.diagnostics()) {
    const location = diagnostic.location === undefined ? '' : ` (${diagnostic.location})`;
    const name = diagnostic.plugin === undefined ? '' : `${diagnostic.plugin}: `;
    const message = `[agentPlugins] ${name}${diagnostic.message}${location}`;
    if (diagnostic.severity === 'error') {
      logger.error(message);
      continue;
    }
    logger.warn(message);
  }
}

export async function initializeDeploymentPlugins(
  options: DeploymentPluginOptions = {},
): Promise<DeploymentPluginRegistry> {
  const resolved = resolveDeploymentPluginDirectory(options);
  registry = await loadPluginsFromDirectory(resolved.directory, {
    ...options,
    explicitlyConfigured: resolved.explicitlyConfigured,
  });
  reportDiagnostics(registry);
  if (registry.requireGuards) {
    await assertGuards(resolved.directory, registry.list());
  }

  const count = registry.list().length;
  if (count === 0) {
    logger.debug(`[agentPlugins] No plugins loaded from ${resolved.directory}`);
    return registry;
  }

  const skillCount = registry.skills().length;
  const serverCount = Object.keys(registry.mcpServers()).length;
  logger.info(
    `[agentPlugins] Loaded ${count} plugin(s) from ${resolved.directory}: ${skillCount} skill(s), ${serverCount} MCP server(s)`,
  );
  return registry;
}
