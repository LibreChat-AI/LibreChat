import { isPluginRelativePath, resolveWithinRoot } from './paths';

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  return value.every((entry) => typeof entry === 'string') ? (value as string[]) : null;
}

/**
 * §7.2.1 and §7.3.1: `command` is a single executable token — a bare name resolved by the
 * platform, or a plugin-relative path. Shell strings and absolute paths are
 * rejected, and no placeholder expansion applies.
 */
export async function resolveCommand(
  command: string,
  realRoot: string,
): Promise<{ command: string } | { error: string }> {
  if (isPluginRelativePath(command)) {
    const resolved = await resolveWithinRoot(realRoot, command);
    if (resolved === null) {
      return { error: `"command" resolves outside the plugin root: ${command}` };
    }
    return { command: resolved };
  }
  if (/[\\/]/.test(command)) {
    return {
      error: `"command" must be a bare executable name or a "./" plugin-relative path: ${command}`,
    };
  }
  if (/\s/.test(command)) {
    return { error: `"command" must be a single executable token, not a shell string: ${command}` };
  }
  return { command };
}
