const system = ['TEMP', 'TMP', 'LANG', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES', 'LC_TIME'];
const windows = ['SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE'];
// PowerShell needs PATHEXT for program lookup. Keep TZ command-only because SheetJS
// can shift calendar dates in zones that skipped a day (Kiritimati, 1994-12-31).
const command = ['PATH', 'PATHEXT', 'HOME', 'TZ'];

/** File workers run Node by absolute path. Leave Windows profile defaults to libuv. */
export function childEnv(
  kind: 'worker' | 'command',
  source: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const names = [...system, ...(platform === 'win32' ? windows : ['TMPDIR'])];
  if (kind === 'command') names.push(...command);

  const env: NodeJS.ProcessEnv = {};
  // Plain objects, unlike process.env on Windows, have case-sensitive keys.
  // Match Node's first spelling in lexical order when a name occurs twice.
  const keys = platform === 'win32' ? Object.keys(source).sort() : names;
  for (const key of keys) {
    if (!/^[a-zA-Z_]+$/.test(key)) continue;
    const name = platform === 'win32' ? key.toUpperCase() : key;
    if (!names.includes(name) || env[name] !== undefined) continue;
    const value = source[key];
    if (value !== undefined && !value.startsWith('()')) env[name] = value;
  }
  return env;
}
