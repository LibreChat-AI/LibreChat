import { logger } from '@librechat/data-schemas';
import { extractEnvVariable } from 'librechat-data-provider';
import type { MCPOptions, TPluginAuthConfig } from 'librechat-data-provider';
import { getAdminApiKeyHeader, isGeneratedUserApiKeyVariable } from './headers';

type UserVar = { title?: string; description?: string; sensitive?: boolean; optional?: boolean };

/** The parts of a server config that decide which of its user variables may stay unset. */
interface UserVarConfig {
  customUserVars?: Record<string, UserVar | undefined>;
  source?: string;
  dbId?: string;
  oauth?: unknown;
  url?: string;
  apiKey?: Partial<NonNullable<MCPOptions['apiKey']>> | null;
  headers?: Record<string, string | undefined>;
}

/** Everything before the path: the scheme and the host, also when a variable supplies either. */
const URL_ORIGIN = /^(?:[^/?#\\]*:)?[/\\]*[^/?#\\]*/;

/** Unset, empty and whitespace-only values are all missing: none of them can authenticate. */
export function isUserVarSet(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/** Names `processMCPEnv` resolves as user variables, as opposed to its own namespace. */
function isResolvable(name: string): boolean {
  return (
    !name.startsWith('LIBRECHAT_') && !/[{}]/.test(name) && !isGeneratedUserApiKeyVariable(name)
  );
}

function flaggedUserVars(config: UserVarConfig): string[] {
  return Object.entries(config.customUserVars ?? {})
    .filter(([, field]) => field?.optional === true)
    .map(([name]) => name);
}

/**
 * The variables a user may leave unset. The flag has no effect on a variable that is part of the
 * server's address or of its OAuth settings, since neither works with a piece missing. An operator
 * can reach a variable through `${ENV}`, so the templates are expanded first.
 */
export function getOptionalUserVars(config: UserVarConfig): string[] {
  const flagged = flaggedUserVars(config).filter(isResolvable);
  if (flagged.length === 0) {
    return flagged;
  }
  const sandboxed = config.source === 'user' || !!config.dbId;
  const expand = (value: string) => (sandboxed ? value : extractEnvVariable(value));
  const essential = [URL_ORIGIN.exec(expand(config.url ?? ''))?.[0] ?? ''];
  if (config.oauth != null && typeof config.oauth === 'object') {
    for (const value of Object.values(config.oauth)) {
      if (typeof value === 'string') {
        essential.push(expand(value));
      }
    }
  }
  return flagged.filter((name) => !essential.some((value) => value.includes(`{{${name}}}`)));
}

/** Whether a template uses one of these variables, directly or through an operator's `${ENV}`. */
export function referencesUserVar(value: unknown, names: string[], sandboxed: boolean): boolean {
  if (names.length === 0 || typeof value !== 'string') {
    return false;
  }
  const template = sandboxed ? value : extractEnvVariable(value);
  return names.some((name) => template.includes(`{{${name}}}`));
}

/** Whether a value the user saved for an optional variable takes the operator's key's header. */
export function replacesAdminKey(
  config: UserVarConfig,
  saved: Record<string, string> | null | undefined,
  sandboxed: boolean = config.source === 'user' || !!config.dbId,
): boolean {
  const header = getAdminApiKeyHeader(config.apiKey)?.name.toLowerCase();
  if (header == null) {
    return false;
  }
  const optional = getOptionalUserVars(config);
  const unset = optional.filter((name) => !isUserVarSet(saved?.[name]));
  return Object.entries(config.headers ?? {}).some(
    ([name, value]) =>
      name.toLowerCase() === header &&
      referencesUserVar(value, optional, sandboxed) &&
      !referencesUserVar(value, unset, sandboxed),
  );
}

/** Tells the operator, once per inspection, which `optional` flags cannot take effect. */
export function warnOnIneffectiveOptional(serverName: string, config: UserVarConfig): void {
  const optional = new Set(getOptionalUserVars(config));
  const ignored = flaggedUserVars(config).filter((name) => !optional.has(name));
  if (ignored.length > 0) {
    logger.warn(
      `[MCP][${serverName}] \`optional\` has no effect on ${ignored.join(', ')}: a variable used in the server's host or its \`oauth\` settings, or with a reserved name, stays required`,
    );
  }
}

/** The declared variables as a user may see them: `optional` only where it takes effect. */
export function describeUserVars<T extends UserVar>(
  config: UserVarConfig & { customUserVars?: Record<string, T> },
): Record<string, T> | undefined {
  const fields = config.customUserVars;
  if (!fields || flaggedUserVars(config).length === 0) {
    return fields;
  }
  const optional = new Set(getOptionalUserVars(config));
  return Object.fromEntries(
    Object.entries(fields).map(([name, field]) => [
      name,
      field.optional === true && !optional.has(name) ? { ...field, optional: false } : field,
    ]),
  );
}

/**
 * The fields a server's variables add to the tools payload. Only a required variable marks the
 * server as needing setup; otherwise its sign-in state stays as the caller determined it.
 */
export function getUserVarSetup(config: UserVarConfig | null | undefined): {
  authConfig?: TPluginAuthConfig[];
  authenticated?: false;
} {
  const names = Object.keys(config?.customUserVars ?? {});
  if (!config || names.length === 0) {
    return {};
  }
  const optional = new Set(getOptionalUserVars(config));
  return {
    authConfig: names.map((name) => {
      const field = config.customUserVars?.[name];
      return {
        authField: name,
        label: field?.title || name,
        description: field?.description || '',
        sensitive: field?.sensitive,
        ...(optional.has(name) && { optional: true }),
      };
    }),
    ...(names.some((name) => !optional.has(name)) && { authenticated: false as const }),
  };
}
