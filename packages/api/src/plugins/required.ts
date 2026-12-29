import fs from 'fs';
import path from 'path';
import type { LoadedPlugin } from './types';
import {
  PLUGIN_HOOKS_FILE,
  EXTENSION_HOOKS_FILE,
  pluginSchemaVersion,
  LIBRECHAT_EXTENSION_NAMESPACE,
} from './constants';
import { realpathAllowingMissing } from './paths';
import { isPlainObject } from './values';

/** Events whose hooks can refuse a tool call or a message. */
const GUARD_EVENTS: ReadonlySet<string> = new Set([
  'PreToolUse',
  'PermissionRequest',
  'UserPromptSubmit',
]);

export interface MissingGuards {
  /** The document that declares them. */
  location: string;
  /** At least this many of its guards will not run. */
  count: number;
}

/**
 * How many guards a document declares. One that cannot be understood may declare a guard. Only our
 * own format has groups; in a portable document each entry is a handler, whatever is in it.
 */
function countGuards(raw: string, hasGroups: boolean): number {
  let document: unknown;
  try {
    document = JSON.parse(raw);
  } catch {
    return 1;
  }
  if (!isPlainObject(document) || !isPlainObject(document.hooks)) {
    return 1;
  }
  let count = 0;
  for (const [event, groups] of Object.entries(document.hooks)) {
    if (!GUARD_EVENTS.has(event.trim())) {
      continue;
    }
    for (const group of Array.isArray(groups) ? groups : [groups]) {
      const handlers = hasGroups && isPlainObject(group) ? group.hooks : undefined;
      count += Array.isArray(handlers) ? handlers.length : 1;
    }
  }
  return count;
}

async function countDeclared(file: string, hasGroups: boolean): Promise<number> {
  try {
    /** Reading a pipe would never end. */
    if (!(await fs.promises.stat(file)).isFile()) {
      return 1;
    }
    return countGuards(await fs.promises.readFile(file, 'utf8'), hasGroups);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 0 : 1;
  }
}

const countPortable = ({ portableHooks }: LoadedPlugin): number =>
  (portableHooks?.PreToolUse?.length ?? 0) + (portableHooks?.UserPromptSubmit?.length ?? 0);

const countReady = ({ hooks, dataDirectory }: LoadedPlugin): number =>
  dataDirectory === undefined
    ? 0
    : (hooks?.plan.entries ?? []).filter(
        ({ status, sourceEvent }) => status === 'ready' && GUARD_EVENTS.has(sourceEvent),
      ).length;

/**
 * Compares the guards that the packages in `roots` declare with those that will run. It reads the
 * packages again, so that one that was rejected counts too.
 */
export async function findMissingGuards(
  roots: readonly string[],
  plugins: readonly LoadedPlugin[],
): Promise<MissingGuards[]> {
  const found = await Promise.all(
    roots.map(async (root): Promise<MissingGuards[]> => {
      const realRoot = await realpathAllowingMissing(root);
      const plugin = plugins.find((loaded) => loaded.root === realRoot);
      const own = path.join(realRoot, LIBRECHAT_EXTENSION_NAMESPACE, EXTENSION_HOOKS_FILE);
      const portable = path.join(realRoot, PLUGIN_HOOKS_FILE);
      /** A package of version 1.0.0 can have a file of this name that means something else. */
      const hasPortable =
        plugin === undefined || pluginSchemaVersion('plugin', plugin.manifest.$schema) !== '1.0.0';
      const [declared, declaredPortable] = await Promise.all([
        countDeclared(own, true),
        hasPortable ? countDeclared(portable, false) : 0,
      ]);
      return [
        { location: own, count: declared - (plugin ? countReady(plugin) : 0) },
        { location: portable, count: declaredPortable - (plugin ? countPortable(plugin) : 0) },
      ];
    }),
  );
  return found.flat().filter(({ count }) => count > 0);
}
