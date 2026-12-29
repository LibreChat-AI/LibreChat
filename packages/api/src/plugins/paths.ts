import fs from 'fs';
import path from 'path';

/**
 * Agent Plugins §4.1: a configuration field defined as a plugin-relative path
 * MUST begin with `./`. Bare and parent-relative forms are rejected verbatim
 * rather than normalized, so `data` and `../bin` never resolve.
 */
export function isPluginRelativePath(value: string): boolean {
  return value.startsWith('./');
}

/** False for a folder, a pipe, a device, and where nothing is. */
export async function isRegularFile(target: string): Promise<boolean> {
  try {
    return (await fs.promises.stat(target)).isFile();
  } catch {
    return false;
  }
}

/** The number of symlinks one path may lead through, as on Linux. */
const MAX_LINK_HOPS = 40;

async function readlinkOrNull(target: string): Promise<string | null> {
  try {
    return await fs.promises.readlink(target);
  } catch {
    return null;
  }
}

async function realpathOrNull(target: string): Promise<string | null> {
  try {
    return await fs.promises.realpath(target);
  } catch {
    return null;
  }
}

/**
 * Resolves `target` through every symlink on the way, including one whose own
 * target does not exist yet, so containment is judged against the place the path
 * stands for. Returns `null` when the symlinks never end.
 */
async function resolveLinks(target: string): Promise<string | null> {
  const missingSegments: string[] = [];
  let current = path.resolve(target);
  let hops = 0;

  for (;;) {
    const real = await realpathOrNull(current);
    if (real !== null) {
      if (missingSegments.length === 0) {
        return real;
      }
      return path.join(real, ...missingSegments.reverse());
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return path.join(current, ...missingSegments.reverse());
    }
    const link = await readlinkOrNull(current);
    if (link !== null) {
      hops += 1;
      if (hops > MAX_LINK_HOPS) {
        return null;
      }
      current = path.resolve((await realpathOrNull(parent)) ?? parent, link);
      continue;
    }
    missingSegments.push(path.basename(current));
    current = parent;
  }
}

/** The resolved form of a path whose leaf may not exist yet. */
export async function realpathAllowingMissing(target: string): Promise<string> {
  return (await resolveLinks(target)) ?? path.resolve(target);
}

/** True when `target` is the root itself or sits beneath it. */
export function isWithinRoot(root: string, target: string): boolean {
  if (target === root) {
    return true;
  }
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return target.startsWith(prefix);
}

/**
 * Resolves a package path against the filesystem-resolved plugin root and
 * enforces Agent Plugins §4.1 containment. Returns `null` when the resolved
 * path escapes the root; callers map that to the narrowest applicable failure
 * boundary for the component they are loading.
 */
export async function resolveWithinRoot(
  realRoot: string,
  relativePath: string,
): Promise<string | null> {
  const resolved = await resolveLinks(path.resolve(realRoot, relativePath));
  return resolved !== null && isWithinRoot(realRoot, resolved) ? resolved : null;
}
