import { delimiter, join, resolve } from 'node:path';
import { accessSync, constants, statSync } from 'node:fs';
import type { StdioServerParameters } from '@modelcontextprotocol/client/stdio';
import type { Place } from './places';

export interface ProgramCommand {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

const LAUNCH_VARIABLE = 'LIBRECHAT_PROGRAM';

/**
 * Becomes the user of the program and then the program itself, in the same process. What it runs
 * comes in a variable, because everybody may read a command line. That variable ends with it.
 */
const LAUNCH = `
const { user, groups, folder, file, args, env } = JSON.parse(process.env.${LAUNCH_VARIABLE});
process.setgroups(groups);
process.setgid(user);
process.setuid(user);
process.chdir(folder);
process.execve(file, args, env);`;

/** Where the command is, as a shell in the folder would find it. */
function locate(command: string, folder: string, path: string): string {
  const files = command.includes('/')
    ? [resolve(folder, command)]
    : path.split(delimiter).map((entry) => resolve(folder, entry, command));
  const found = files.find((file) => {
    try {
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch {
      return false;
    }
  });
  if (!found) throw new Error('There is no such command');
  return found;
}

/** How a program is started in its place. */
export function readLaunch(
  { command, args = [], env: own, cwd }: ProgramCommand,
  { folder: home, user }: Place,
  /** Groups that every program is in besides its own, for folders that an operator adds. */
  groups: readonly number[] = [],
): StdioServerParameters {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: home,
    USER: 'program',
    LOGNAME: 'program',
    TMPDIR: join(home, 'tmp'),
    ...own,
  };
  const folder = cwd == null ? home : resolve(home, cwd);
  if (!statSync(folder).isDirectory()) throw new Error('There is no such folder');
  if (user == null) return { command, args, env, cwd: folder };
  const file = locate(command, folder, env.PATH);
  const program = JSON.stringify({ user, groups, folder, file, args: [command, ...args], env });
  return {
    command: process.execPath,
    args: ['--no-warnings', '-e', LAUNCH],
    env: { [LAUNCH_VARIABLE]: program },
    cwd: '/',
  };
}
