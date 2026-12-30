import jwt from 'jsonwebtoken';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ResourceType, ToolApprovalGrantStorage } from 'librechat-data-provider';
import type { CommandSecretName, SealAnswer, SealQuestion } from '../secrets/types';
import type { AgentCredentialErrorCode } from '../credentials/errors';
import type { Located, LocateQuestion } from '../events/locate';
import type { TextPurpose } from '~/protection/private/keys';
import type { CodeBridgeWorkerStatus } from '~/code/bridge';
import type { AutomationCall } from '../automations/call';
import type { MCPOAuthTokens } from '~/mcp/oauth/types';
import type { MessageReaders } from '../hooks/source';
import type { WorkerQuestion } from '~/code/worker';

/** The generation a chat turn began, or the one it answered. */
export interface TurnGeneration {
  streamId: string;
  createdAt: number;
}

/**
 * Keys for what a run seals or signs itself, each made from the deployment's credential key for
 * one purpose. None of them opens a stored credential.
 */
export interface RunKeys {
  /** Seals private text, reasoning and the files of queued responses. */
  text: Buffer;
  /** Hides who used an item, in the usage records of the run's tenant. */
  usage: Buffer;
  /** Signs a paused event run. */
  actor: Buffer;
}

/** A credential, and until when it may be used again without asking, in milliseconds since 1970. */
export interface Lent {
  token: string;
  until: number;
}

/**
 * What a run asks the web process for because only that one can open or sign it. Always for the
 * run's own user, whom the web process reads from the ticket.
 */
export interface RunSecrets {
  /** The person's own key for a provider. Fails as `getUserKey` does where they have none. */
  key: (question: { name: string; activeOnly?: boolean }) => Promise<string>;
  /** The person's own key for texts of one purpose, or nothing where they have none that opens. */
  textKey: (purpose: TextPurpose) => Promise<Buffer | undefined>;
  /** A value the person saved for a tool, or nothing. */
  value: (question: { field: string; plugin?: string }) => Promise<string | null>;
  /** The key saved for a tool of an agent that the person may run, or nothing. */
  agentValues: (question: {
    agentId: string;
    tool: string;
  }) => Promise<Record<string, string> | null>;
  /**
   * The key saved for an MCP server of an agent that the person may run, or why there is none.
   * `target` is the digest of where the run sends it, which has to be where it was saved for.
   */
  serverValues: (question: {
    agentId: string;
    server: string;
    target: string;
  }) => Promise<{ values: Record<string, string> } | { code: AgentCredentialErrorCode }>;
  /** The credentials of an action, which belong to its author. */
  action: (question: { agentId: string; actionId: string }) => Promise<Record<string, string>>;
  /** The person's token for an action, or nothing where they have to sign in. */
  actionToken: (
    question: { agentId: string; actionId: string },
    signal?: AbortSignal,
  ) => Promise<{ access_token: string; expires_at?: string } | undefined>;
  /** Signs the person in to the sandbox. */
  sandbox: (worker?: string) => Promise<string>;
  /** What a worker the person may use can do now, or nothing where it cannot be reached. */
  worker: (question: WorkerQuestion) => Promise<CodeBridgeWorkerStatus | null>;
  /** The secrets of an agent for its commands. The run gets their names and what only the computer
   *  that runs the command can open, never a value. */
  commands: {
    list: (agentId: string) => Promise<CommandSecretName[]>;
    seal: (question: SealQuestion) => Promise<SealAnswer>;
  };
  /** Signs the person in to the file search, for their own files or also those of an agent or a
   *  member of the run's project. */
  search: (entityId?: string) => Promise<string>;
  servers: RunServers;
  /** What the person approved for later calls. Only what they approved for this run is stored. */
  approvals: RunApprovals;
  /** Has the person made the owner of what the run made for them. */
  own: (question: RunOwnQuestion) => Promise<void>;
  /** Whether the key of a queued response, made for one message, may still run its agent. */
  binding: (question: RunBindingQuestion) => Promise<boolean>;
  /** Has the web process post the answer of an event run that ended. */
  answer: (row: EventRow) => Promise<void>;
  /** Has the web process look up an item that the run wants to follow. */
  find: (question: LocateQuestion) => Promise<Located>;
  /** Has the web process execute a call of a tool for schedules or subscriptions. */
  automate: (call: AutomationCall, signal?: AbortSignal) => Promise<Record<string, unknown>>;
  /** The opened credentials of the settings that apply to the user now, by their stored form. */
  settings: () => Promise<Map<string, string>>;
}

export interface RunBindingQuestion {
  keyId: string;
  agentId: string;
}

export interface RunOwnQuestion {
  type:
    | ResourceType.AGENT
    | ResourceType.SKILL
    | ResourceType.ARTIFACT
    | ResourceType.EVENT_CONNECTION;
  id: string;
}

export type RunApprovals = Pick<
  ToolApprovalGrantStorage,
  'getToolApprovalGrants' | 'rememberToolApprovalGrants'
>;

/** One MCP server, as the run knows it. */
export interface RunServerQuestion {
  server: string;
  /** Tells the web process whether it knows the same server by this name. */
  generation: string;
  /** What the server's address asks for of the request. */
  body?: Record<string, string | undefined>;
  /** The token an API caller sent, where the server's address or sign-in is made from it. */
  caller?: { access_token: string; expires_at?: number };
}

export interface RunTokenQuestion extends RunServerQuestion {
  /** The server refused the tokens of `rejected`, so they are replaced before they expire. */
  renew?: boolean;
  rejected?: string | null;
}

/** What a run asks for to use MCP servers. */
export interface RunServers {
  /** The key of a server from the database, or nothing where it does not open. */
  key: (question: { id: string; mark: string }) => Promise<string | null>;
  /** What the person saved for these servers, by server and field. */
  values: (plugins: string[]) => Promise<Record<string, Record<string, string>>>;
  /** Has the servers of the person's settings inspected, or the one that failed. */
  inspect: (server?: string) => Promise<void>;
  /** The person's tokens for a server, or nothing where they have to sign in. */
  tokens: (question: RunTokenQuestion, signal?: AbortSignal) => Promise<MCPOAuthTokens | null>;
  /** Notes that the server refused the tokens of `rejected`, so that they are not offered again. */
  reject: (question: RunServerQuestion & { rejected: string }) => Promise<void>;
  /** Opens a sign-in. Nothing where the person has just finished one. */
  signIn: (question: RunServerQuestion, signal?: AbortSignal) => Promise<string | null>;
}

/** The run of a subscription that an event started, by the key of its delivery. */
export interface EventRow {
  subscription: string;
  key: string;
  occurredAt: number;
}

/** What the web process sent with the run, so that using it takes no question. */
export interface RunGrant {
  keys: RunKeys;
  /** Credentials from the settings that apply to the run's user, by their stored form. */
  settings: Map<string, string>;
}

/** Has the web process count what the run's user did wrong. */
export type RunViolationReport = (violation: {
  type: string;
  details: Record<string, unknown>;
  score: number | string;
}) => Promise<{ details: Record<string, unknown>; signedOut: boolean }>;

interface RunContext {
  ticket: string;
  turn?: TurnGeneration;
  onTurn?: (turn: TurnGeneration) => void;
  /** The project whose files the run uses. The web process checks it before it relies on it. */
  project?: string;
  secrets?: RunSecrets;
  report?: RunViolationReport;
  grant?: RunGrant;
  readers?: MessageReaders;
}

const runs = new AsyncLocalStorage<RunContext>();

/** The ticket of the run this code belongs to, its background tools included. */
export function getRunTicket(): string | undefined {
  return runs.getStore()?.ticket;
}

/** Undefined where this process opens and signs everything itself. */
export function getRunSecrets(): RunSecrets | undefined {
  return runs.getStore()?.secrets;
}

/** Undefined where this process counts violations itself. */
export function getRunViolationReport(): RunViolationReport | undefined {
  return runs.getStore()?.report;
}

/** Undefined for a run that was not handed over. */
export function getRunGrant(): RunGrant | undefined {
  return runs.getStore()?.grant;
}

/** The plugins that the web process has read messages with. Undefined where it has none. */
export function getMessageReaders(): MessageReaders | undefined {
  return runs.getStore()?.readers;
}

/** Runs `work`, and everything it starts, as part of the run the ticket was issued for. */
export function withRunTicket<T>(
  ticket: string,
  work: () => T,
  lent: Pick<RunContext, 'secrets' | 'report' | 'grant' | 'readers' | 'onTurn'> = {},
): T {
  return runs.run({ ticket, ...lent }, work);
}

const recoveries = new AsyncLocalStorage<string | undefined>();

/** Cleanup can run in a sweep or while serving the next turn in the same conversation. */
export function withRunRecovery<T>(id: string | undefined, work: () => T): T {
  return recoveries.run(id, work);
}

export function getRecoveryTicket(): string | undefined {
  const id = recoveries.getStore();
  const ticket = getRunTicket();
  if (!id?.includes('.')) return ticket; // Earlier releases recorded a UUID.
  if (!ticket) return id;
  // A later turn can outlive the recorded handover. Prefer its request for the same
  // owner, including during a rolling update. The web process verifies the selection.
  const current = jwt.decode(ticket, { json: true });
  const owner = jwt.decode(id, { json: true });
  if (
    current?.exp &&
    current.exp * 1000 > Date.now() &&
    current.userId === owner?.userId &&
    current.tenantId === owner?.tenantId
  ) {
    return ticket;
  }
  return id;
}

/** Keeps which project this run's files come from, for the run's own questions. */
export function nameRunProject(projectId: string): void {
  const run = runs.getStore();
  if (run) run.project = projectId;
}

export function getRunProject(): string | undefined {
  return runs.getStore()?.project;
}

/** Keeps the generation this run's chat turn began or goes on with, for the run's own questions. */
export function nameRunTurn(turn: TurnGeneration): void {
  const run = runs.getStore();
  if (!run) return;
  run.turn = turn;
  run.onTurn?.(turn);
}

export function getRunTurn(): TurnGeneration | undefined {
  return runs.getStore()?.turn;
}

/** Tells the tickets of two hand-overs apart. Undefined for a run that was not handed over. */
export function getRunTicketId(): string | undefined {
  const ticket = getRunTicket();
  const payload = ticket ? jwt.decode(ticket, { json: true }) : null;
  return payload?.jti;
}
