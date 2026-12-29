import fs from 'fs';
import type { PluginDiagnostic, PluginHookContribution } from './types';
import type { PluginHookCapabilities } from '~/agents/hooks';
import type { AgentPluginsVersion } from './constants';
import type { PortableHooksResult } from './portable';
import {
  PLUGIN_HOOKS_FILE,
  EXTENSION_HOOKS_FILE,
  DEPLOYMENT_PLUGIN_HOOKS_ENV,
  LIBRECHAT_EXTENSION_NAMESPACE,
} from './constants';
import { parsePluginHooks, planPluginHooks } from '~/agents/hooks';
import { readPortableHooks } from './portable';
import { resolveWithinRoot } from './paths';

export interface PluginHooksResult {
  hooks?: PluginHookContribution;
  diagnostics: PluginDiagnostic[];
}

const NOT_ENABLED = `This plugin declares hooks, but plugin hook execution is disabled; set ${DEPLOYMENT_PLUGIN_HOOKS_ENV}=true to run them. The document was ignored`;

/** Reads the portable `hooks.json` that 1.1.0 defines (§7.3). In 1.0.0 the file means nothing. */
export async function loadPortableHooks(
  realRoot: string,
  {
    enabled,
    dataDirectory,
    declaredVersion,
  }: { enabled: boolean; dataDirectory?: string; declaredVersion: AgentPluginsVersion },
): Promise<PortableHooksResult> {
  const none = (code: PluginDiagnostic['code'], message: string): PortableHooksResult => ({
    hooks: {},
    diagnostics: [{ code, severity: 'warning', message, location: PLUGIN_HOOKS_FILE }],
  });
  if (declaredVersion === '1.0.0') {
    return { hooks: {}, diagnostics: [] };
  }
  const hooksPath = await resolveWithinRoot(realRoot, PLUGIN_HOOKS_FILE);
  if (hooksPath === null) {
    return none(
      'path_escape',
      'hooks.json resolves outside the plugin root; none of its hooks run',
    );
  }
  let raw: string;
  try {
    const stat = await fs.promises.stat(hooksPath);
    if (!stat.isFile()) {
      return none('hooks_invalid', 'hooks.json is not a regular file; none of its hooks run');
    }
    raw = await fs.promises.readFile(hooksPath, 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { hooks: {}, diagnostics: [] }
      : none('hooks_invalid', 'hooks.json could not be read; none of its hooks run');
  }
  if (!enabled) {
    return none('hooks_unsupported', NOT_ENABLED);
  }
  /** Without its folder a plugin starts no programs, which the log says already. */
  if (dataDirectory === undefined) {
    return { hooks: {}, diagnostics: [] };
  }
  let document: unknown;
  try {
    document = JSON.parse(raw);
  } catch {
    return none('hooks_invalid', 'hooks.json is not valid JSON; none of its hooks run');
  }
  return readPortableHooks(document, { realRoot, dataDirectory, declaredVersion });
}

/**
 * Reports a package that declares hooks when the host has registered no hook
 * capabilities (execution not opted into via `DEPLOYMENT_PLUGIN_HOOKS`).
 * Silently ignoring the document would leave an operator believing it runs.
 */
export async function reportUnexecutedHooks(realRoot: string): Promise<PluginDiagnostic[]> {
  const location = `${LIBRECHAT_EXTENSION_NAMESPACE}/${EXTENSION_HOOKS_FILE}`;
  const hooksPath = await resolveWithinRoot(realRoot, location);
  if (hooksPath === null) {
    return [];
  }
  try {
    await fs.promises.access(hooksPath);
  } catch {
    return [];
  }
  return [
    {
      code: 'hooks_unsupported',
      severity: 'warning',
      message: NOT_ENABLED,
      location,
    },
  ];
}

/**
 * Hooks are outside the portable Agent Plugins v1 format, so LibreChat reads
 * them from its own extension directory (§8.2). Absence is normal; a malformed
 * document disables only this plugin's hooks, a malformed declaration only itself.
 */
export async function loadPluginHooks(
  realRoot: string,
  capabilities: PluginHookCapabilities,
): Promise<PluginHooksResult> {
  const location = `${LIBRECHAT_EXTENSION_NAMESPACE}/${EXTENSION_HOOKS_FILE}`;
  const hooksPath = await resolveWithinRoot(realRoot, location);
  if (hooksPath === null) {
    return {
      diagnostics: [
        {
          code: 'path_escape',
          severity: 'warning',
          message: 'The extension hooks document resolves outside the plugin root',
          location,
        },
      ],
    };
  }

  let raw: string;
  try {
    raw = await fs.promises.readFile(hooksPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { diagnostics: [] };
    }
    return {
      diagnostics: [
        {
          code: 'hooks_invalid',
          severity: 'warning',
          message: `Extension hooks document could not be read: ${
            error instanceof Error ? error.message : String(error)
          }`,
          location,
        },
      ],
    };
  }

  let document: unknown;
  try {
    document = JSON.parse(raw);
  } catch (error) {
    return {
      diagnostics: [
        {
          code: 'hooks_invalid',
          severity: 'warning',
          message: `Extension hooks document is not valid JSON: ${
            error instanceof Error ? error.message : String(error)
          }`,
          location,
        },
      ],
    };
  }

  const parsed = parsePluginHooks(document);
  const problems = parsed.issues
    .map((issue) => `${issue.path || 'hooks'}: ${issue.message}`)
    .join('; ');
  if (!parsed.success) {
    return {
      diagnostics: [{ code: 'hooks_invalid', severity: 'warning', message: problems, location }],
    };
  }

  const plan = planPluginHooks(parsed.document, capabilities);
  const diagnostics: PluginDiagnostic[] = [];
  if (problems) {
    diagnostics.push({
      code: 'hooks_invalid',
      severity: 'warning',
      message: `These hook declarations will not run: ${problems}`,
      location,
    });
  }
  if (plan.summary.unsupported > 0) {
    diagnostics.push({
      code: 'hooks_unsupported',
      severity: 'warning',
      message: `${plan.summary.unsupported} of ${plan.summary.declared} hook declaration(s) are unsupported and will not run`,
      location,
    });
  }

  return { hooks: { plan, document: parsed.document, location }, diagnostics };
}
