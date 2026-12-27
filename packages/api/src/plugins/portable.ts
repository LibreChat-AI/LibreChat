import type { PortableHookEvent, PortableHookHandler, PortableHooks } from '~/agents/hooks';
import type { AgentPluginsVersion } from './constants';
import type { PluginDiagnostic } from './types';
import { isPlainObject, readStringArray, resolveCommand } from './values';
import { PLUGIN_HOOKS_FILE, pluginSchemaId } from './constants';
import { PORTABLE_HOOK_EVENTS } from '~/agents/hooks';
import { expandPluginVariables } from './mcp';

const DOCUMENT_FIELDS = new Set(['$schema', 'hooks']);
const HANDLER_FIELDS = new Set(['command', 'args', 'extensions']);

export interface PortableHooksContext {
  /** Filesystem-resolved plugin root. */
  realRoot: string;
  dataDirectory: string;
  /** Agent Plugins version declared by `plugin.json`. */
  declaredVersion: AgentPluginsVersion;
}

export interface PortableHooksResult {
  hooks: PortableHooks;
  diagnostics: PluginDiagnostic[];
}

function invalid(message: string, location: string = PLUGIN_HOOKS_FILE): PluginDiagnostic {
  return { code: 'hooks_invalid', severity: 'warning', message, location };
}

function isPortableEvent(name: string): name is PortableHookEvent {
  return PORTABLE_HOOK_EVENTS.some((event) => event === name);
}

/** Says what is wrong with the document as a whole, which disables the hooks of the plugin. */
function documentIssue(
  document: unknown,
  version: AgentPluginsVersion,
): { hooks: Record<string, unknown> } | { error: string } {
  if (!isPlainObject(document)) {
    return { error: 'hooks.json must be a JSON object' };
  }
  const foreign = Object.keys(document).find((key) => !DOCUMENT_FIELDS.has(key));
  if (foreign !== undefined) {
    return { error: `"${foreign}" is not a valid hooks.json field` };
  }
  const expected = pluginSchemaId('hooks', version);
  if (document.$schema !== expected) {
    return { error: `"$schema" must be "${expected}", the version plugin.json names` };
  }
  if (!isPlainObject(document.hooks)) {
    return { error: '"hooks" must be an object' };
  }
  return { hooks: document.hooks };
}

async function readHandler(
  value: unknown,
  { realRoot, dataDirectory }: PortableHooksContext,
): Promise<PortableHookHandler | { error: string }> {
  if (!isPlainObject(value)) {
    return { error: 'a handler must be an object' };
  }
  const foreign = Object.keys(value).find((key) => !HANDLER_FIELDS.has(key));
  if (foreign !== undefined) {
    return { error: `"${foreign}" is not a valid handler field` };
  }
  if (typeof value.command !== 'string' || value.command.length === 0) {
    return { error: 'a handler requires a "command" string' };
  }
  const args = value.args === undefined ? [] : readStringArray(value.args);
  if (args === null) {
    return { error: '"args" must be an array of strings' };
  }
  const { extensions } = value;
  if (
    extensions !== undefined &&
    !(isPlainObject(extensions) && Object.values(extensions).every(isPlainObject))
  ) {
    return { error: '"extensions" must be an object of objects' };
  }
  const resolved = await resolveCommand(value.command, realRoot);
  if ('error' in resolved) {
    return resolved;
  }
  return {
    command: resolved.command,
    args: args.map((arg) => expandPluginVariables(arg, realRoot, dataDirectory)),
  };
}

/**
 * Reads the portable `hooks.json` (§7.3.2). A document that is wrong as a whole contributes no
 * hooks; a wrong event or handler is left out alone.
 */
export async function readPortableHooks(
  document: unknown,
  context: PortableHooksContext,
): Promise<PortableHooksResult> {
  const read = documentIssue(document, context.declaredVersion);
  if ('error' in read) {
    return {
      hooks: {},
      diagnostics: [invalid(`${read.error}; no hook of this plugin was loaded`)],
    };
  }

  const hooks: PortableHooks = {};
  const diagnostics: PluginDiagnostic[] = [];
  for (const [event, entries] of Object.entries(read.hooks)) {
    const location = `${PLUGIN_HOOKS_FILE}#/hooks/${event}`;
    if (!isPortableEvent(event)) {
      diagnostics.push(invalid(`"${event}" is not a hook event; it was left out`, location));
      continue;
    }
    if (!Array.isArray(entries) || entries.length === 0) {
      diagnostics.push(invalid('An event needs a list of handlers; it was left out', location));
      continue;
    }
    const handlers: PortableHookHandler[] = [];
    for (const [index, entry] of entries.entries()) {
      const handler = await readHandler(entry, context);
      if ('error' in handler) {
        diagnostics.push(
          invalid(`${handler.error}; this handler was left out`, `${location}/${index}`),
        );
        continue;
      }
      handlers.push(handler);
    }
    if (handlers.length > 0) {
      hooks[event] = handlers;
    }
  }
  return { hooks, diagnostics };
}
