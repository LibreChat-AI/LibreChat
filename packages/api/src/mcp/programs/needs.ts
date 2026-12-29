import { relative, resolve } from 'node:path';
import { logger } from '@librechat/data-schemas';
import { existsSync, readFileSync } from 'node:fs';
import { extractEnvVariable } from 'librechat-data-provider';
import type { MCPServers, StdioOptions } from '~/mcp/types';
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

/**
 * Names the programs that use something which only this container has: a folder that was added to
 * it, or an address on its networks. They need the same in the container of the program service.
 */
export function reportProgramNeeds(
  servers: MCPServers,
  place?: string,
  folders: readonly string[] | undefined = readAddedFolders(),
): void {
  if (!folders) return;
  const needs = Object.entries(servers).flatMap(([name, options]) => {
    if (!isStdioOptions(options)) return [];
    const what = [
      ...(namesFile(options, folders) ? ['a folder'] : []),
      ...(namesNeighbour(options) ? ['an address'] : []),
    ];
    return what.length > 0 ? [`${name} (${what.join(' and ')})`] : [];
  });
  if (needs.length === 0) return;
  const list = needs.join(', ');
  logger.info(
    place === 'program service'
      ? `[MCP] These programs name something of the LibreChat container. The program service needs it too, see docs/mcp-programs.md: ${list}`
      : `[MCP] These programs name something that the program service does not have by itself. Before you turn it on, see docs/mcp-programs.md: ${list}`,
  );
}
