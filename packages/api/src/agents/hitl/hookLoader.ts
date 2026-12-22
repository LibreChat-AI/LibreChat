import path from 'node:path';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { logger } from '@librechat/data-schemas';
import type { TToolApprovalHookConfig } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { CustomConfigLoadMode } from '~/app/loader';
import type { ToolApprovalHookFactory } from './hooks';
import { registerToolApprovalHook, failClosedHook } from './hooks';
import { getSafeErrorMetadata } from '~/utils/errors';
import { isHITLEnabled } from './policy';

/**
 * The default-export contract a tool-approval hook MODULE must satisfy: a builder that takes
 * the config entry's static `options` and returns a per-run {@link ToolApprovalHookFactory}.
 *
 *   // my-hook.js
 *   module.exports = (options) => (context) => async (input) => ({ decision: 'ask' });
 */
export type ToolApprovalHookModule = (options?: Record<string, unknown>) => ToolApprovalHookFactory;

export interface LoadToolApprovalHooksOptions {
  /** Directory to resolve relative module paths against. Defaults to `process.cwd()`. */
  basePath?: string;
  /** Override the dynamic importer (used by tests to avoid touching the filesystem). */
  importModule?: (specifier: string) => Promise<unknown>;
}

/**
 * Unregister fns for the hooks THIS loader registered. Tracked so a config reload can drop
 * its previous batch without disturbing hooks registered directly in code.
 */
let loadedUnregisters: Array<() => void> = [];

/** Imported hooks that are not in force yet. */
interface ToolApprovalHookBatch {
  entries: Array<{
    factory: ToolApprovalHookFactory;
    options: { matcher?: string; timeoutMs?: number };
  }>;
  /** How many entries are the configured hook rather than its stand-in guard. */
  loaded: number;
}

/** Batches imported for a reloaded config that has not been published yet. */
const stagedBatches = new WeakMap<AppConfig, ToolApprovalHookBatch>();

/** Swap the previous batch for this one in one step, WITHOUT clearing code-registered hooks. */
function applyBatch({ entries }: ToolApprovalHookBatch): void {
  for (const off of loadedUnregisters) {
    off();
  }
  loadedUnregisters = entries.map(({ factory, options }) =>
    registerToolApprovalHook(factory, options),
  );
}

/**
 * Turn a config `module` string into an importable specifier. Explicit paths (absolute, or
 * `./`-relative) resolve against `basePath` and become a `file://` URL so `import()` accepts
 * them on every platform. A bare specifier prefers a real FILE under `basePath` (so
 * `config/hooks/workspace.js` works without a leading `./`), falling back to a package
 * specifier when no such file exists; scoped names (`@scope/pkg`) are always packages.
 */
function resolveModuleSpecifier(spec: string, basePath: string): string {
  if (path.isAbsolute(spec)) {
    return pathToFileURL(spec).href;
  }
  if (spec.startsWith('.')) {
    return pathToFileURL(path.resolve(basePath, spec)).href;
  }
  if (!spec.startsWith('@')) {
    const candidate = path.resolve(basePath, spec);
    if (existsSync(candidate)) {
      return pathToFileURL(candidate).href;
    }
  }
  return spec;
}

/**
 * Load + register the programmatic tool-approval hooks declared under
 * `endpoints.agents.toolApproval.hooks`. Call once at startup; a config reload goes through
 * {@link stageToolApprovalHooks}. Each call replaces the previous batch once every entry is
 * ready, so it never double-registers, and a rejected call leaves the previous batch in force.
 *
 * A bad entry (invalid matcher, unimportable module, non-function export, builder that throws
 * or returns a non-function) follows its `onLoadError` policy: `fail_closed` (default)
 * registers a guard that asks for approval on the entry's tools (all tools when the matcher
 * itself is invalid), `crash` rejects so startup aborts, `skip` logs and leaves the tools
 * unguarded. Other entries still load. Returns the number of hooks successfully registered.
 *
 * SECURITY: each `module` is dynamically imported and executed in-process. This is
 * admin-level config (librechat.yaml); only reference trusted code.
 */
export async function loadToolApprovalHooks(
  hooks: TToolApprovalHookConfig[] | undefined,
  options: LoadToolApprovalHooksOptions = {},
): Promise<number> {
  const batch = await importToolApprovalHooks(hooks, options);
  applyBatch(batch);
  return batch.loaded;
}

/**
 * Import the hooks of a reloaded `librechat.yaml` without putting them in force, so the previous
 * hooks keep guarding until {@link applyStagedToolApprovalHooks} runs with the config's
 * publication. A `crash` entry that fails rejects, which refuses the reload. Startup loads its
 * hooks itself once plugins are ready, so nothing is staged for it.
 */
export async function stageToolApprovalHooks(
  appConfig: AppConfig,
  { mode, ...options }: LoadToolApprovalHooksOptions & { mode?: CustomConfigLoadMode },
): Promise<void> {
  if (mode !== 'reload') {
    return;
  }
  stagedBatches.set(appConfig, await importConfiguredHooks(appConfig, options));
}

/** Load the hooks `librechat.yaml` lists and put them in force. Call once at startup. */
export async function loadConfiguredToolApprovalHooks(
  appConfig: AppConfig | undefined,
  options?: LoadToolApprovalHooksOptions,
): Promise<number> {
  const batch = await importConfiguredHooks(appConfig, options);
  applyBatch(batch);
  return batch.loaded;
}

/**
 * Import the hooks `librechat.yaml` lists, even while it leaves tool approval off: an admin
 * override can turn approval on for a run, but cannot list hooks. They then act only in runs
 * whose merged config turned it on, and a `crash` entry guards its tools instead of refusing a
 * config that does not use it.
 */
async function importConfiguredHooks(
  appConfig: AppConfig | undefined,
  options: LoadToolApprovalHooksOptions = {},
): Promise<ToolApprovalHookBatch> {
  const policy = appConfig?.endpoints?.agents?.toolApproval;
  if (policy?.enabled === true) {
    return importToolApprovalHooks(policy.hooks, options);
  }
  const hooks = policy?.hooks?.map((entry) =>
    entry.onLoadError === 'crash' ? { ...entry, onLoadError: 'fail_closed' as const } : entry,
  );
  const { entries, loaded } = await importToolApprovalHooks(hooks, options);
  return {
    loaded,
    entries: entries.map((entry) => ({
      ...entry,
      factory: (context) =>
        isHITLEnabled(context.appConfig?.endpoints?.agents?.toolApproval)
          ? entry.factory(context)
          : undefined,
    })),
  };
}

/** Put the hooks staged for this config in force; does nothing when none were staged. */
export function applyStagedToolApprovalHooks(appConfig: AppConfig): void {
  const batch = stagedBatches.get(appConfig);
  if (batch) {
    stagedBatches.delete(appConfig);
    applyBatch(batch);
  }
}

/** Import and build every entry, applying each one's `onLoadError` policy; registers nothing. */
async function importToolApprovalHooks(
  hooks: TToolApprovalHookConfig[] | undefined,
  options: LoadToolApprovalHooksOptions,
): Promise<ToolApprovalHookBatch> {
  const basePath = options.basePath ?? process.cwd();
  const importModule = options.importModule ?? ((specifier: string) => import(specifier));

  const batch: ToolApprovalHookBatch = { entries: [], loaded: 0 };
  if (!Array.isArray(hooks) || hooks.length === 0) {
    return batch;
  }

  for (const entry of hooks) {
    const policy = entry.onLoadError ?? 'fail_closed';
    let matcher = entry.matcher;
    /** Apply the entry's `onLoadError` policy; `crash` throws, the others return. */
    const failed = (message: string, err?: unknown): void => {
      if (policy === 'crash') {
        throw new Error(`[toolApprovalHooks] ${message}`, { cause: err });
      }
      if (policy === 'skip') {
        if (err !== undefined) {
          logger.error(`[toolApprovalHooks] ${message}; skipping`, getSafeErrorMetadata(err));
        } else {
          logger.error(`[toolApprovalHooks] ${message}; skipping`);
        }
        return;
      }
      if (err !== undefined) {
        logger.error(
          `[toolApprovalHooks] ${message}; requiring approval for its tools`,
          getSafeErrorMetadata(err),
        );
      } else {
        logger.error(`[toolApprovalHooks] ${message}; requiring approval for its tools`);
      }
      batch.entries.push({
        factory: () => failClosedHook,
        options: { matcher, timeoutMs: entry.timeoutMs },
      });
    };
    try {
      // Validate the matcher regex up front: the SDK compiles it with `new RegExp` at
      // run-build time, where a bad pattern would throw out of buildHITLRunWiring and break
      // EVERY HITL run. An invalid one guards every tool, since the intended scope is unknown.
      if (entry.matcher != null) {
        try {
          void new RegExp(entry.matcher);
        } catch (regexErr) {
          matcher = undefined;
          failed(
            `Invalid matcher regex ${JSON.stringify(entry.matcher)} for module "${entry.module}"`,
            regexErr,
          );
          continue;
        }
      }

      const specifier = resolveModuleSpecifier(entry.module, basePath);
      const mod = (await importModule(specifier)) as { default?: unknown };
      let builder: unknown = mod && typeof mod === 'object' && 'default' in mod ? mod.default : mod;
      // CJS/transpiled interop: TypeScript/Babel `exports.default = fn` (esModuleInterop)
      // surfaces through import() as `{ default: { default: fn } }`, so unwrap one more level
      // before rejecting — otherwise documented "default export" hook modules fail to load.
      if (
        builder != null &&
        typeof builder === 'object' &&
        'default' in builder &&
        typeof (builder as { default: unknown }).default === 'function'
      ) {
        builder = (builder as { default: unknown }).default;
      }
      if (typeof builder !== 'function') {
        failed(`Module "${entry.module}" did not export a hook-builder function`);
        continue;
      }

      const factory = (builder as ToolApprovalHookModule)(entry.options);
      if (typeof factory !== 'function') {
        failed(`Builder from "${entry.module}" did not return a factory function`);
        continue;
      }

      batch.entries.push({
        factory,
        options: { matcher, timeoutMs: entry.timeoutMs },
      });
      batch.loaded++;
      logger.info(
        `[toolApprovalHooks] Registered tool-approval hook from "${entry.module}"` +
          (entry.matcher ? ` (matcher: ${entry.matcher})` : ''),
      );
    } catch (err) {
      if (policy === 'crash') {
        throw err;
      }
      failed(`Failed to load tool-approval hook module "${entry.module}"`, err);
    }
  }

  return batch;
}
