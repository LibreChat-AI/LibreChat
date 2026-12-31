import fs from 'fs';
import path from 'path';
import type { PluginDiagnostic, PluginLoadResult } from './types';
import type { PluginHookCapabilities } from '~/agents/hooks';
import type { PluginHooksResult } from './hooks';
import type { ManifestResult } from './manifest';
import type { PluginMcpResult } from './mcp';
import { loadPluginHooks, loadPortableHooks, reportUnexecutedHooks } from './hooks';
import { realpathAllowingMissing, resolveWithinRoot } from './paths';
import { PLUGIN_MANIFEST_FILE, PLUGIN_MCP_FILE } from './constants';
import { validateManifest } from './manifest';
import { loadPluginSkills } from './skills';
import { readMcpConfig } from './mcp';

export interface LoadPluginOptions {
  /** Root under which each plugin's persistent `PLUGIN_DATA` directory is created. */
  dataRoot: string;
  hookCapabilities?: PluginHookCapabilities;
  /** Files and folders the skills of one plugin may read through symlinks. */
  maxLinkedFiles?: number;
}

function rejected(root: string, diagnostics: PluginDiagnostic[]): PluginLoadResult {
  return { status: 'rejected', root, diagnostics };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readMcpDocument(
  realRoot: string,
): Promise<{ document?: unknown; diagnostics: PluginDiagnostic[] }> {
  const mcpPath = await resolveWithinRoot(realRoot, PLUGIN_MCP_FILE);
  if (mcpPath === null) {
    return {
      diagnostics: [
        {
          code: 'path_escape',
          severity: 'warning',
          message: 'mcp.json resolves outside the plugin root; MCP was disabled for this plugin',
          location: PLUGIN_MCP_FILE,
        },
      ],
    };
  }

  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(mcpPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { diagnostics: [] };
    }
    return {
      diagnostics: [
        {
          code: 'mcp_unreadable',
          severity: 'warning',
          message: `mcp.json could not be read: ${errorMessage(error)}`,
          location: PLUGIN_MCP_FILE,
        },
      ],
    };
  }
  if (!stat.isFile()) {
    return {
      diagnostics: [
        {
          code: 'component_location_invalid',
          severity: 'warning',
          message: 'mcp.json is not a regular file; MCP was disabled for this plugin',
          location: PLUGIN_MCP_FILE,
        },
      ],
    };
  }

  try {
    return { document: JSON.parse(await fs.promises.readFile(mcpPath, 'utf8')), diagnostics: [] };
  } catch (error) {
    return {
      diagnostics: [
        {
          code: 'mcp_invalid_json',
          severity: 'warning',
          message: `mcp.json is not valid JSON: ${errorMessage(error)}`,
          location: PLUGIN_MCP_FILE,
        },
      ],
    };
  }
}

async function readManifest(realRoot: string): Promise<ManifestResult> {
  const manifestPath = await resolveWithinRoot(realRoot, PLUGIN_MANIFEST_FILE);
  if (manifestPath === null) {
    return {
      status: 'rejected',
      diagnostics: [
        {
          code: 'path_escape',
          severity: 'error',
          message: 'plugin.json resolves outside the plugin root',
          location: PLUGIN_MANIFEST_FILE,
        },
      ],
    };
  }

  let raw: string;
  try {
    raw = await fs.promises.readFile(manifestPath, 'utf8');
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
    return {
      status: 'rejected',
      diagnostics: [
        {
          code: missing ? 'manifest_missing' : 'manifest_unreadable',
          severity: 'error',
          message: missing
            ? 'plugin.json was not found in the plugin root'
            : `plugin.json could not be read: ${errorMessage(error)}`,
          location: PLUGIN_MANIFEST_FILE,
        },
      ],
    };
  }

  let document: unknown;
  try {
    document = JSON.parse(raw);
  } catch (error) {
    return {
      status: 'rejected',
      diagnostics: [
        {
          code: 'manifest_invalid_json',
          severity: 'error',
          message: `plugin.json is not valid JSON: ${errorMessage(error)}`,
          location: PLUGIN_MANIFEST_FILE,
        },
      ],
    };
  }

  return validateManifest(document);
}

/** Creates a plugin's writable data directory and resolves it, or says why there is none (§9.1). */
async function openDataDirectory(
  directory: string,
): Promise<{ directory?: string; diagnostics: PluginDiagnostic[] }> {
  try {
    await fs.promises.mkdir(directory, { recursive: true });
    await fs.promises.access(directory, fs.constants.W_OK);
  } catch (error) {
    return {
      diagnostics: [
        {
          code: 'data_directory_unavailable',
          severity: 'error',
          message: `The persistent data directory is not available for writing, so this plugin starts no programs (stdio MCP servers, hooks): ${errorMessage(error)}`,
          location: directory,
        },
      ],
    };
  }
  return { directory: await realpathAllowingMissing(directory), diagnostics: [] };
}

/** Hook commands are subprocesses, so they run only for a plugin that has its data directory. */
async function readHooks(
  realRoot: string,
  capabilities: PluginHookCapabilities | undefined,
  dataDirectory: string | undefined,
): Promise<PluginHooksResult> {
  if (capabilities === undefined) {
    return { diagnostics: await reportUnexecutedHooks(realRoot) };
  }
  return dataDirectory === undefined
    ? { diagnostics: [] }
    : loadPluginHooks(realRoot, capabilities);
}

/**
 * Only the MCP servers of a package. Local ones are left out: without a folder for `PLUGIN_DATA`
 * none of them can start.
 */
export async function loadPluginServers(root: string): Promise<PluginMcpResult> {
  const realRoot = await realpathAllowingMissing(root);
  const [manifest, { document, diagnostics }] = await Promise.all([
    readManifest(realRoot),
    readMcpDocument(realRoot),
  ]);
  if (manifest.status === 'rejected') {
    return { servers: [], diagnostics: manifest.diagnostics };
  }
  if (document === undefined) {
    return { servers: [], diagnostics };
  }
  return readMcpConfig(document, { realRoot, declaredVersion: manifest.version });
}

/**
 * Loads one Agent Plugins package. A manifest failure rejects the plugin;
 * every component failure below it is isolated so independently valid
 * components still load (§11.3).
 */
export async function loadPlugin(
  root: string,
  options: LoadPluginOptions,
): Promise<PluginLoadResult> {
  const realRoot = await realpathAllowingMissing(root);
  const result = await readManifest(realRoot);
  if (result.status === 'rejected') {
    return rejected(realRoot, result.diagnostics);
  }

  const { manifest, version } = result;
  const data = await openDataDirectory(path.join(options.dataRoot, manifest.name));
  const dataDirectory = data.directory;

  const [skillsResult, mcpDocument, hooksResult, portableHooks] = await Promise.all([
    loadPluginSkills(realRoot, manifest.name, options.maxLinkedFiles),
    readMcpDocument(realRoot),
    readHooks(realRoot, options.hookCapabilities, dataDirectory),
    loadPortableHooks(realRoot, {
      dataDirectory,
      declaredVersion: version,
      enabled: options.hookCapabilities !== undefined,
    }),
  ]);

  const diagnostics: PluginDiagnostic[] = [
    ...result.diagnostics,
    ...data.diagnostics,
    ...skillsResult.diagnostics,
    ...mcpDocument.diagnostics,
    ...hooksResult.diagnostics,
    ...portableHooks.diagnostics,
  ];

  const mcpResult =
    mcpDocument.document === undefined
      ? { servers: [], diagnostics: [] }
      : await readMcpConfig(mcpDocument.document, {
          realRoot,
          dataDirectory,
          declaredVersion: version,
        });
  diagnostics.push(...mcpResult.diagnostics);

  return {
    status: 'loaded',
    plugin: {
      root: realRoot,
      ...(dataDirectory !== undefined && { dataDirectory }),
      manifest,
      skills: skillsResult.skills,
      mcpServers: mcpResult.servers,
      ...(hooksResult.hooks !== undefined && { hooks: hooksResult.hooks }),
      ...(Object.keys(portableHooks.hooks).length > 0 && { portableHooks: portableHooks.hooks }),
      diagnostics,
    },
  };
}
