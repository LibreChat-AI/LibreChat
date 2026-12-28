import { logger } from '@librechat/data-schemas';
import { isActionTool, splitMCPToolKey } from 'librechat-data-provider';
import { toolkitParent } from '~/tools/toolkits/mapping';
import { getSafeErrorMetadata } from '~/utils/errors';
import { isRunFileCodeTool } from './tools';

interface ToolPreparation {
  unavailable: Map<string, string>;
  refuse(names: readonly string[], error: unknown, reason?: string): void;
  prepare<T>(
    names: readonly string[],
    load: () => T | Promise<T>,
    reason?: string,
  ): Promise<T | undefined>;
  capabilities(
    names: readonly string[],
    actionsEnabled: boolean | undefined,
    read: () => Promise<Set<string>>,
  ): Promise<Set<string> | undefined>;
  actionTools<Entry, Tool>(
    names: readonly string[],
    resolve: (name: string) => Entry | undefined,
    create: (name: string, entry: Entry) => Promise<Tool | null | undefined>,
  ): Promise<Tool[]>;
  regular<T, P extends { tools: string[] }>(
    load: (params: P) => Promise<{ loadedTools?: T[] }>,
    params: P,
  ): Promise<T[]>;
}

/** One batch only. Never retry a failed permission check or reuse another batch's tools. */
export function createToolPreparation(signal?: AbortSignal): ToolPreparation {
  const unavailable = new Map<string, string>();

  function refuse(
    names: readonly string[],
    error: unknown,
    reason = 'The tool could not be prepared.',
  ) {
    // An individual worker may abort its own request while the run is still live.
    signal?.throwIfAborted();
    logger.warn(`[Tool preparation] ${reason}`, {
      ...getSafeErrorMetadata(error),
      toolCount: names.length,
      errorName: error instanceof Error ? error.name : typeof error,
      cause: error instanceof Error && error.cause ? getSafeErrorMetadata(error.cause) : undefined,
    });
    for (const name of names) {
      unavailable.set(name, `${reason} This tool was not run.`);
    }
  }

  async function prepare<T>(names: readonly string[], load: () => T | Promise<T>, reason?: string) {
    if (names.length && names.every((name) => unavailable.has(name))) return;
    try {
      return await load();
    } catch (error) {
      refuse(names, error, reason);
    }
  }

  async function capabilities(
    names: readonly string[],
    actionsEnabled: boolean | undefined,
    read: () => Promise<Set<string>>,
  ) {
    if (actionsEnabled !== undefined && !names.some(isRunFileCodeTool)) return;
    try {
      return await read();
    } catch (error) {
      refuse(
        names.filter(
          (name) => isRunFileCodeTool(name) || (actionsEnabled === undefined && isActionTool(name)),
        ),
        error,
        'Tool permissions could not be checked.',
      );
      return new Set<string>();
    }
  }

  async function actionTools<Entry, Tool>(
    names: readonly string[],
    resolve: (name: string) => Entry | undefined,
    create: (name: string, entry: Entry) => Promise<Tool | null | undefined>,
  ): Promise<Tool[]> {
    const loaded: Tool[] = [];
    for (const name of names) {
      const entry = resolve(name);
      if (!entry) continue;
      const tool = await prepare([name], () => create(name, entry));
      if (tool) loaded.push(tool);
      else if (!unavailable.has(name)) refuse([name], new Error('Action factory returned no tool'));
    }
    return loaded;
  }

  /** Keep concurrent construction, without retrying a failed check or discarding loaded siblings. */
  async function regular<T, P extends { tools: string[] }>(
    load: (params: P) => Promise<{ loadedTools?: T[] }>,
    params: P,
  ): Promise<T[]> {
    // Tools sharing one constructor or MCP connection need a single initialization.
    const groups = new Map<string, string[]>();
    for (const name of params.tools) {
      const [, server] = splitMCPToolKey(name);
      const parent = Object.prototype.hasOwnProperty.call(toolkitParent, name)
        ? toolkitParent[name]
        : name;
      const key = server == null ? `tool:${parent}` : `mcp:${server}`;
      const group = groups.get(key);
      if (group) group.push(name);
      else groups.set(key, [name]);
    }
    const loaded = await Promise.all(
      Array.from(groups.values(), async (tools) => {
        const result = await prepare(tools, () => load({ ...params, tools }));
        return result?.loadedTools ?? [];
      }),
    );
    return loaded.flat();
  }

  return { unavailable, refuse, prepare, capabilities, actionTools, regular };
}
