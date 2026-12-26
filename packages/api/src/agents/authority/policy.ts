import { createHash } from 'node:crypto';
import { Constants as AgentConstants } from '@librechat/agents';
import {
  Constants,
  mcpToolItem,
  isActionTool,
  isUnclearGrantItem,
  normalizeServerName,
  createGrantItemReader,
} from 'librechat-data-provider';
import type {
  RunGrantToolSelection,
  RunGrantFailureReason,
  ScheduleMCPOutcome,
} from 'librechat-data-provider';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { RunGrantFailure } from './contract';
import { failureFixtures } from './failures';

const readItem = createGrantItemReader();

/** Only MCP selections and side-effect-free SDK controls belong to this consent phase. */
export function isRunGrantCandidate(name: string): boolean {
  if (isActionTool(name)) return false;
  return (
    (name.includes(Constants.mcp_delimiter) &&
      !name.startsWith(`${Constants.mcp_server}${Constants.mcp_delimiter}`) &&
      !name.startsWith(`${Constants.mcp_all}${Constants.mcp_delimiter}`)) ||
    name === AgentConstants.SUBAGENT ||
    name === AgentConstants.TOOL_SEARCH ||
    name === 'ask_user_question'
  );
}

/**
 * A tool an agent carries that is neither an MCP tool nor one of the SDK's own controls:
 * code execution, web search, file search, an action. Each is its own item for the owner to
 * allow or leave out.
 */
export function isRunGrantToolItem(name: string): boolean {
  return !name.includes(Constants.mcp_delimiter) && !isRunGrantCandidate(name);
}

/**
 * Every key a tool on a server could be listed under among an agent's other tools: by either
 * spelling of the server, by name or as part of a selection of the whole server. The tools of
 * a server the operator declared nothing for are listed that way. Built from the server's
 * own name, never by splitting a key: a server name may contain the delimiter. Last comes the
 * item that holds the two names apart.
 */
export function listedMCPKeys(serverName: string, selectionName: string): string[] {
  const keys = [serverName, normalizeServerName(serverName)].flatMap((spelling) => [
    `${selectionName}${Constants.mcp_delimiter}${spelling}`,
    `${Constants.mcp_all}${Constants.mcp_delimiter}${spelling}`,
  ]);
  return [...keys, mcpToolItem(serverName, selectionName) ?? []].flat();
}

/** The key an agent has the tool of an item by. Any other item is its own. */
export function grantItemKey(item: string): string {
  const read = readItem(item);
  if (read.kind !== 'mcp' || item.includes(Constants.mcp_delimiter)) return item;
  return `${read.tool}${Constants.mcp_delimiter}${normalizeServerName(read.server)}`;
}

/**
 * Of the items a grant lists for an agent, the single ones a group the agent selects stands
 * for. Nothing for an item that is no group, and none whose key can be read in two ways.
 */
export function listedSingles(items: Iterable<string>, group: string): string[] {
  const read = createGrantItemReader();
  const whole = read(group);
  if (whole.kind === 'skills') return [...items].filter((item) => read(item).kind === 'skill');
  if (whole.kind !== 'server') return [];
  const name = normalizeServerName(whole.server);
  return [...items].filter((key) => {
    const item = read(key);
    return (
      item.kind === 'mcp' && !isUnclearGrantItem(key) && normalizeServerName(item.server) === name
    );
  });
}

/** Stable across object insertion order. Arrays retain their semantic order. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, entry]) => entry !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : Number(a > b)))
        .map(([key, entry]) => [key, canonical(entry)]),
    );
  }
  return value;
}

/** Covers the whole upstream definition: name, description, schemas and annotations. */
export function getRunGrantToolDefinitionDigest(tool: Tool): string {
  return createHash('sha256')
    .update(JSON.stringify(canonical(tool)))
    .digest('hex');
}

/** Identifies one set of permitted selections; a grant and its bearer cache entries bind to it. */
export function getRunGrantPolicyRevision(selections: readonly RunGrantToolSelection[]): string {
  return createHash('sha256')
    .update(JSON.stringify(canonical({ selections })))
    .digest('hex');
}

/** Expected denial. Only the approved projection can reach a client or persisted run. */
export class RunGrantPolicyError extends Error {
  readonly failure: RunGrantFailure;
  readonly outcomes: ScheduleMCPOutcome[];
  readonly code: RunGrantFailure['status'];
  readonly statusCode: number;
  readonly retryable = false;

  constructor(reason: RunGrantFailureReason, server: string, agentId?: string) {
    const failure = failureFixtures[reason];
    const outcomes = [{ server, ...(agentId ? { agentId } : {}), ...failure }];
    super(`${failure.status}: ${JSON.stringify(outcomes)}`);
    this.name = 'RunGrantPolicyError';
    this.failure = failure;
    this.outcomes = outcomes;
    this.code = failure.status;
    this.statusCode = failure.status === 'mcp_unavailable' ? 503 : 403;
  }
}
