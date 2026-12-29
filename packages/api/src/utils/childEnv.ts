const system = ['TEMP', 'TMP', 'TZ', 'LANG', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES', 'LC_TIME'];
const windows = ['SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE'];
/** Only commands look up programs by name. PowerShell also needs PATHEXT. */
const command = ['PATH', 'PATHEXT', 'HOME'];

/** File workers run Node by absolute path and need neither a search path nor a user profile. */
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
  if (platform === 'win32' && kind === 'worker') {
    // libuv fills omitted entries from the parent in make_program_env on Windows.
    return {
      ...env,
      PATH: '',
      HOMEDRIVE: '',
      HOMEPATH: '',
      USERPROFILE: '',
      USERNAME: '',
      USERDOMAIN: '',
      LOGONSERVER: '',
    };
  }
  return env;
}
