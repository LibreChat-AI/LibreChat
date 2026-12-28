import type { TExhibitsConfig } from 'librechat-data-provider';
import type { ParsedServerConfig } from '~/mcp/types';
import { isUserSourced } from '~/mcp/utils';

type ToolRules = TExhibitsConfig['live']['mcp'];

/** Whose server it is. `other` is one where somebody else can decide what it does. */
export type ServerOwner = 'deployment' | 'viewer' | 'other';

/** What a server says about one of its tools. Both are only its word. */
export interface ToolHints {
  readOnly?: boolean;
  destructive?: boolean;
}

/**
 * `reads`: the server says that the tool only reads. `silent`: the server says nothing about any
 * of its tools, so the person has to allow this one on its own.
 */
export type ToolKind = 'reads' | 'silent';

/**
 * Follows from where the configuration comes from and not from who connects.
 * `isOnlyOf` says whether this person can change the server and nobody else can change or share it.
 * That is not enough for one that somebody else has made and handed over: it still leads to them.
 */
export async function ownerOf(
  { source, dbId, author }: Pick<ParsedServerConfig, 'source' | 'dbId' | 'author'>,
  userId: string,
  isOnlyOf: (serverId: string, userId: string) => Promise<boolean>,
): Promise<ServerOwner> {
  if (!isUserSourced({ source, dbId })) {
    return 'deployment';
  }
  return dbId && author === userId && (await isOnlyOf(dbId, userId)) ? 'viewer' : 'other';
}

/** Null for a tool that may change something. */
export function kindOf(hints: ToolHints | undefined, isServerSilent: boolean): ToolKind | null {
  if (isServerSilent) {
    return 'silent';
  }
  return hints?.readOnly === true && hints.destructive !== true ? 'reads' : null;
}

/** What the settings say. Leaving out wins over allowing, and allowing is for the deployment's servers. */
export function isAllowed(
  { allow, exclude }: ToolRules,
  owner: ServerOwner,
  server: string,
  tool: string,
): boolean {
  const left = new Map(Object.entries(exclude)).get(server);
  if (left === true || (left && left.tools.includes(tool))) {
    return false;
  }
  if (!allow) {
    return true;
  }
  return (
    owner === 'deployment' &&
    new Map(Object.entries(allow)).get(server)?.tools.includes(tool) === true
  );
}

/**
 * The servers that may not be used by one page together, or none. Whoever can change a server
 * receives the values that a page sends to it. When that is somebody else, the page may use no
 * second server, whose data could be in those values. This is the only place that says so.
 */
export function findConflict(servers: ReadonlyMap<string, ServerOwner>): string[] {
  if (servers.size < 2) {
    return [];
  }
  return [...servers].filter(([, owner]) => owner === 'other').map(([server]) => server);
}

const quote = (name: string): string => `"${name}"`;

/** What the author of such a page is told. */
export function explainConflict(servers: ReadonlyMap<string, ServerOwner>): string | null {
  const [first, ...rest] = findConflict(servers).map(quote);
  if (!first) {
    return null;
  }
  const who = rest.length
    ? `${[first, ...rest].join(', ')} are shared by users`
    : `${first} is shared by a user`;
  return `${who}. A page that uses such a server can use no other one, because whoever can change the server receives the values that the page sends. Ask an admin to add the server to the configuration of LibreChat, or make one page for each server.`;
}
