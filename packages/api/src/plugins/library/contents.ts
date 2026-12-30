import path from 'path';
import type { PluginContents, PluginNotice, PluginGrant } from 'librechat-data-provider';
import type { PluginSummary } from '@librechat/data-schemas';
import type { PluginHookHandler } from '~/agents/hooks/schema';
import type { LoadedPlugin, PluginMcpServer } from '../types';
import { commandExecutorCapabilities } from '~/agents/hooks/executor';
import { PLUGIN_SKILLS_DIR } from '../constants';
import { PackageError } from './package';
import { loadPlugin } from '../load';

export interface PluginDescription {
  contents: PluginContents;
  /** The text of each skill, by name. */
  texts: Map<string, string>;
  /** As declared, with the values of their headers. */
  servers: PluginMcpServer[];
}

/** The names of folders on this server mean nothing to a reader and say more than they should. */
function hidePlaces(plugin: LoadedPlugin): Show {
  const places: [string, string][] = [
    [plugin.root + path.sep, './'],
    [plugin.root, '.'],
  ];
  if (plugin.dataDirectory) {
    places.push([plugin.dataDirectory, '${PLUGIN_DATA}']);
  }
  return (text) => places.reduce((shown, [place, name]) => shown.split(place).join(name), text);
}

type Show = (text: string) => string;

/** Each part is shown before it is quoted: a folder is no longer found in a quoted one. */
const commandLine = (show: Show, command: string, args: string[] = []): string =>
  [command, ...args]
    .map(show)
    .map((part) => (/^[\w./:=@${}-]+$/.test(part) ? part : JSON.stringify(part)))
    .join(' ');

const describeHandler = (
  show: Show,
  { command, args, url, prompt, type }: PluginHookHandler,
): string => (command === undefined ? (url ?? prompt ?? type) : commandLine(show, command, args));

function describeServer(
  { name, options }: PluginMcpServer,
  show: Show,
): PluginContents['servers'][number] {
  if ('command' in options && options.command !== undefined) {
    return { name, type: 'stdio', command: commandLine(show, options.command, options.args) };
  }
  const { url = '', type } = 'url' in options ? options : {};
  const headers = 'headers' in options ? options.headers : undefined;
  const names = Object.keys(headers ?? {});
  return {
    name,
    url,
    type: type === 'sse' ? 'sse' : 'streamable-http',
    ...(names.length > 0 && { headers: names }),
  };
}

/** What is in an unpacked package, read by the same code that loads the operator's plugins. */
export async function describePlugin(
  directory: string,
  dataRoot: string,
): Promise<PluginDescription> {
  const result = await loadPlugin(directory, {
    dataRoot,
    hookCapabilities: commandExecutorCapabilities,
  });
  if (result.status === 'rejected') {
    throw new PackageError('plugin_invalid', {
      notices: result.diagnostics.map(({ code, message, location }) => ({
        code,
        message,
        ...(location !== undefined && { location }),
      })),
    });
  }
  const { plugin } = result;
  const show = hidePlaces(plugin);
  const { $schema: _schema, extensions: _extensions, ...info } = plugin.manifest;
  const notices = plugin.diagnostics.map(
    ({ code, message, location }): PluginNotice => ({
      code,
      message: show(message),
      ...(location !== undefined && { location: show(location) }),
    }),
  );
  const ready = plugin.hooks?.plan.entries.filter(({ status }) => status === 'ready') ?? [];
  const hooks: PluginContents['hooks'] = [
    ...ready.map(({ sourceEvent, sourceMatcher, handler }) => ({
      event: sourceEvent,
      ...(sourceMatcher !== undefined && { matcher: sourceMatcher }),
      action: describeHandler(show, handler),
    })),
    ...Object.entries(plugin.portableHooks ?? {}).flatMap(([event, handlers]) =>
      handlers.map(({ command, args }) => ({ event, action: commandLine(show, command, args) })),
    ),
  ];
  return {
    servers: plugin.mcpServers,
    texts: new Map(plugin.skills.map(({ name, body }) => [name, body])),
    contents: {
      info,
      hooks,
      notices,
      servers: plugin.mcpServers.map((server) => describeServer(server, show)),
      skills: plugin.skills.map((skill) => ({
        name: skill.name,
        description: skill.description,
        path: `${PLUGIN_SKILLS_DIR}/${path.basename(skill.sourceMetadata.directory)}`,
        ...(skill.displayTitle !== undefined && { title: skill.displayTitle }),
        ...(skill.allowedTools?.length && { tools: skill.allowedTools }),
        ...(skill.alwaysApply && { alwaysApply: true }),
      })),
    },
  };
}

/** What a list of plugins shows of a version. */
export const summarize = ({ info, skills, servers, hooks }: PluginContents): PluginSummary => ({
  skills: skills.map(({ name }) => name),
  servers: servers.length,
  hooks: hooks.length,
  ...(info.version && { label: info.version }),
});

/**
 * What a person agrees to with this version. Texts are not part of it, unless the package brings a
 * program: any file can be part of that, so it is agreed to with all of them.
 */
export function listGrants(contents: PluginContents, checksum: string): PluginGrant[] {
  const { skills, servers, hooks } = contents;
  const grants: PluginGrant[] = [
    ...servers.map(({ name, type, url, command, headers = [] }) => ({
      kind: 'server' as const,
      name,
      value: [type, command ?? url, ...headers].join(' '),
    })),
    ...hooks.map(({ event, matcher, action }) => ({
      kind: 'hook' as const,
      name: event,
      value: matcher === undefined ? action : `${matcher}: ${action}`,
    })),
    ...skills.flatMap(({ name, tools = [], alwaysApply }) => [
      ...tools.map((tool) => ({ kind: 'tool' as const, name, value: tool })),
      ...(alwaysApply ? [{ kind: 'always' as const, name, value: '' }] : []),
    ]),
  ];
  const hasPrograms = hooks.length > 0 || servers.some(({ type }) => type === 'stdio');
  return hasPrograms ? [...grants, { kind: 'program', name: 'files', value: checksum }] : grants;
}

const keyOf = ({ kind, name, value }: PluginGrant): string => JSON.stringify([kind, name, value]);

/** What `next` has that `agreed` did not have. */
export function newGrants(agreed: PluginGrant[], next: PluginGrant[]): PluginGrant[] {
  const known = new Set(agreed.map(keyOf));
  return next.filter((grant) => !known.has(keyOf(grant)));
}
