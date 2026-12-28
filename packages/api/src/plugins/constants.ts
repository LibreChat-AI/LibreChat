/** Published Agent Plugins specification versions this client implements, oldest first. */
export const AGENT_PLUGINS_VERSIONS = ['1.0.0', '1.1.0'] as const;
export type AgentPluginsVersion = (typeof AGENT_PLUGINS_VERSIONS)[number];

/** The documents of a package that name their own schema. */
export type PluginDocument = 'plugin' | 'mcp' | 'hooks';

/** Canonical schema identifier of one document. It selects local rules and is never retrieved. */
export function pluginSchemaId(document: PluginDocument, version: AgentPluginsVersion): string {
  return `https://agent-plugins.org/schemas/${version}/${document}.schema.json`;
}

/** The implemented version a document's `$schema` names, or `undefined` when there is none. */
export function pluginSchemaVersion(
  document: PluginDocument,
  schemaId: string,
): AgentPluginsVersion | undefined {
  return AGENT_PLUGINS_VERSIONS.find((version) => pluginSchemaId(document, version) === schemaId);
}

export const PLUGIN_MANIFEST_FILE = 'plugin.json';
export const PLUGIN_MCP_FILE = 'mcp.json';
/** Portable hooks, a component type since 1.1.0. */
export const PLUGIN_HOOKS_FILE = 'hooks.json';
export const PLUGIN_SKILLS_DIR = 'skills';
export const SKILL_MANIFEST_FILE = 'SKILL.md';

/**
 * LibreChat's reverse-domain extension namespace. Owns both the `extensions`
 * manifest key and the top-level extension directory of the same name.
 */
export const LIBRECHAT_EXTENSION_NAMESPACE = 'ai.librechat';
export const EXTENSION_HOOKS_FILE = 'hooks/hooks.json';

export const PLUGIN_ROOT_VAR = 'PLUGIN_ROOT';
export const PLUGIN_DATA_VAR = 'PLUGIN_DATA';

export const DEPLOYMENT_PLUGIN_HOOKS_ENV = 'DEPLOYMENT_PLUGIN_HOOKS';
export const DEPLOYMENT_PLUGINS_DIR_ENV = 'DEPLOYMENT_PLUGINS_DIR';
export const DEFAULT_DEPLOYMENT_PLUGINS_DIR = 'plugin';
export const DEPLOYMENT_PLUGIN_DATA_DIR_ENV = 'DEPLOYMENT_PLUGIN_DATA_DIR';
export const DEFAULT_DEPLOYMENT_PLUGIN_DATA_DIR = 'data/plugins';

export const MAX_PLUGIN_NAME_LENGTH = 64;
