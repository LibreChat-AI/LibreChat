import cluster from 'node:cluster';
import { relative, resolve } from 'node:path';
import { logger } from '@librechat/data-schemas';
import { existsSync, readFileSync } from 'node:fs';
import { extractEnvVariable } from 'librechat-data-provider';
import type { MCPServers, StdioOptions } from '~/mcp/types';
import type { Environment } from './settings';
import { PROGRAM_SERVICE, UNDECIDED } from './settings';
import { isStdioOptions } from '~/mcp/program';

const SYSTEM_FOLDERS = ['/proc', '/dev', '/sys', '/tmp'];
const HOST = /\w+:\/\/(?:[^@/\s]*@)?(\[[^\]]+\]|[^:/?#\s]+)/g;

const isInside = (path: string, folder: string): boolean =>
  !/^\.\.(?![^/\\])/.test(relative(folder, path));

/**
 * The folders that were added to this container, which another container of the same image does not
 * have. Nothing where this process does not run in one.
 */
export function readAddedFolders(file: string = '/proc/self/mountinfo'): string[] | undefined {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return;
  }
  const mounts = text
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [left, right = ''] = line.split(' - ');
      return { folder: left.split(' ')[4], type: right.split(' ')[0] };
    });
  if (mounts.find(({ folder }) => folder === '/')?.type !== 'overlay') return;
  return mounts
    .map(({ folder }) => folder)
    .filter((folder) => folder !== '/' && !SYSTEM_FOLDERS.some((own) => isInside(folder, own)));
}

const textsOf = ({ command, args = [], env = {}, cwd }: StdioOptions): string[] =>
  [command, ...args, ...Object.values(env), cwd ?? ''].map((text) => extractEnvVariable(text));

/** Whether a program names a file in one of the folders, as `path` or `--option=path`. */
function namesFile(options: StdioOptions, folders: readonly string[]): boolean {
  return textsOf(options)
    .flatMap((text) => [text, text.slice(text.indexOf('=') + 1)])
    .filter((text) => text.includes('/') && !text.includes('://') && text.length < 4096)
    .map((text) => resolve(options.cwd ?? '.', text))
    .some((path) => folders.some((folder) => isInside(path, folder)) && existsSync(path));
}

/** Whether it names this container itself, or a neighbour that only its networks know by name. */
function namesNeighbour(options: StdioOptions): boolean {
  return textsOf(options)
    .flatMap((text) => [...text.matchAll(HOST)].map(([, host]) => host.toLowerCase()))
    .some((host) => /^(127\.[\d.]+|\[::1\]|[a-z0-9_-]+)$/.test(host));
}

type Need = 'folder' | 'address';

const STEPS: Record<Need, string> = {
  folder: 'add that folder to the service `mcp-programs`',
  address: 'make that address reachable from the service `mcp-programs`',
};

function needsOf(options: StdioOptions, folders: readonly string[]): Need[] {
  const needs: Need[] = [];
  if (namesFile(options, folders)) needs.push('folder');
  if (namesNeighbour(options)) needs.push('address');
  return needs;
}

export interface NeedsReport {
  servers: MCPServers;
  /** Where the programs run, if not in this process. */
  place?: string;
  folders?: readonly string[];
  env?: Environment;
}

/**
 * Says for each program that uses something which only this container has what to do about it: for a
 * folder that was added to it, and for an address on its networks. The program service needs both too.
 *
 * With the service off this prepares for the release in which the Compose files turn it on. Nothing is
 * said without them, or once somebody has set `MCP_PROGRAMS`.
 */
export function reportProgramNeeds({
  servers,
  place,
  folders = readAddedFolders(),
  env = process.env,
}: NeedsReport): void {
  const isOn = place === PROGRAM_SERVICE;
  /** Another process runs them, and says it for its own container. */
  if (place != null && !isOn) return;
  if (!folders || (!isOn && env.MCP_PROGRAMS !== UNDECIDED)) return;
  /** Every worker of a cluster gets here. */
  if (cluster.worker && cluster.worker.id !== 1) return;
  for (const [name, options] of Object.entries(servers)) {
    const needs = isStdioOptions(options) ? needsOf(options, folders) : [];
    if (needs.length === 0) continue;
    const uses = `[MCP] The program of "${name}" uses ${needs.map((need) => (need === 'folder' ? 'a folder' : 'an address')).join(' and ')} of the LibreChat container`;
    const steps = needs.map((need) => STEPS[need]).join(' and ');
    logger.warn(
      isOn
        ? `${uses}. If it does not work in the program service, ${steps}: docs/mcp-programs.md`
        : `${uses}. A later release runs it in a container of its own by default. Before that, ${steps}, or set MCP_PROGRAMS=0 to keep it here: docs/mcp-programs.md`,
    );
  }
}
