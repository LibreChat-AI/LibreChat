import type {
  TPayload,
  TEphemeralAgent,
  CodeEnvironmentMode,
  CodeWorkspaceSelection,
} from 'librechat-data-provider';
import type { ResponseRequest } from './responses/types';
import type { JsonPrimitive, JsonValue } from './json';
import type { ChatCompletionRequest } from './openai';
import type { ChatTurnOrigin } from './chat/origin';
import { AGENT_ENVELOPE_MAX_NESTING_DEPTH, cloneJsonValue } from './json';
import { SERVER_BODY_FIELDS } from './chat/origin';

export const AGENT_RUN_ENVELOPE_VERSION = 1 as const;
export const AGENT_RUN_ENVELOPE_MAX_NESTING_DEPTH: number = AGENT_ENVELOPE_MAX_NESTING_DEPTH;

/** The protocols of the public agents API. LibreChat's own chat is `ChatRunEnvelope`. */
export type AgentRunProtocol = 'chat.completions' | 'responses';

export const CHAT_RUN_PROTOCOL = 'librechat.chat' as const;

export type { JsonPrimitive, JsonValue };

export interface AgentRunPrincipal {
  userId: string;
  role?: string;
  tenantId?: string;
}

export interface AgentRunPrincipalInput {
  id?: string;
  role?: string;
  tenantId?: string;
}

/** LibreChat request fields consumed by execution but not declared by the public protocols. */
export interface AgentRunPayloadExtensions {
  ephemeralAgent?: TEphemeralAgent | null;
  manualSkills?: string[];
  timezone?: string;
  isTemporary?: boolean;
  code_environment_mode?: CodeEnvironmentMode;
  code_workspaces?: CodeWorkspaceSelection[];
}

export type ChatCompletionRunPayload = ChatCompletionRequest & AgentRunPayloadExtensions;
export type ResponsesRunPayload = ResponseRequest & AgentRunPayloadExtensions;

interface AgentRunEnvelopeBase {
  version: typeof AGENT_RUN_ENVELOPE_VERSION;
  requestId: string;
  receivedAt: number;
  principal: AgentRunPrincipal;
}

export interface ChatCompletionRunEnvelope extends AgentRunEnvelopeBase {
  protocol: 'chat.completions';
  payload: ChatCompletionRunPayload;
}

export interface ResponsesRunEnvelope extends AgentRunEnvelopeBase {
  protocol: 'responses';
  payload: ResponsesRunPayload;
}

/** A run of the public agents API, which `agents/remote` executes. */
export type AgentRunEnvelope = ChatCompletionRunEnvelope | ResponsesRunEnvelope;

/** A chat request's body as its sender wrote it, without the fields the server owns. */
export type ChatRunPayload = Partial<TPayload>;

/**
 * One turn of LibreChat's own chat: started by a person, a schedule, a queued turn or an event,
 * or resumed by a person. `payload` is what the sender wrote and is never trusted; `origin` is
 * what the server verified, and only the ingress builds it. Credentials belong in neither.
 */
export interface ChatRunEnvelope extends AgentRunEnvelopeBase {
  protocol: typeof CHAT_RUN_PROTOCOL;
  operation: 'start' | 'resume';
  payload: ChatRunPayload;
  origin: ChatTurnOrigin;
}

export interface CreateChatRunEnvelopeInput {
  protocol: typeof CHAT_RUN_PROTOCOL;
  operation: ChatRunEnvelope['operation'];
  requestId: string;
  receivedAt: number;
  principal: AgentRunPrincipalInput | null | undefined;
  /** The request body. The fields in `SERVER_BODY_FIELDS` are left out of the envelope. */
  payload: ChatRunPayload;
  origin: ChatTurnOrigin;
}

export type CreateAgentRunEnvelopeInput =
  | {
      protocol: 'chat.completions';
      requestId: string;
      receivedAt: number;
      principal: AgentRunPrincipalInput | null | undefined;
      payload: ChatCompletionRunPayload;
    }
  | {
      protocol: 'responses';
      requestId: string;
      receivedAt: number;
      principal: AgentRunPrincipalInput | null | undefined;
      payload: ResponsesRunPayload;
    };

type CreateChatCompletionRunEnvelopeInput = Extract<
  CreateAgentRunEnvelopeInput,
  { protocol: 'chat.completions' }
>;
type CreateResponsesRunEnvelopeInput = Extract<
  CreateAgentRunEnvelopeInput,
  { protocol: 'responses' }
>;

export class AgentRunEnvelopeError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = 'AgentRunEnvelopeError';
  }
}

function assertNonEmptyString(value: string | undefined, path: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new AgentRunEnvelopeError(`${path} must be a non-empty string`);
  }
  return value;
}

function createPrincipal(input: AgentRunPrincipalInput | null | undefined): AgentRunPrincipal {
  const userId = assertNonEmptyString(input?.id, 'principal.id');
  const principal: AgentRunPrincipal = { userId };

  if (input?.role != null) {
    principal.role = assertNonEmptyString(input.role, 'principal.role');
  }
  if (input?.tenantId != null) {
    principal.tenantId = assertNonEmptyString(input.tenantId, 'principal.tenantId');
  }

  return principal;
}

const envelopeError = (message: string): AgentRunEnvelopeError =>
  new AgentRunEnvelopeError(message);

/** The sender's own fields. One that names an origin was not sent by any LibreChat client. */
function toChatPayload(body: ChatRunPayload): ChatRunPayload {
  if ('origin' in body) {
    throw new AgentRunEnvelopeError('payload must not contain an origin');
  }
  const own: ChatRunPayload = Object.fromEntries(
    Object.entries(body).filter(([field]) => !SERVER_BODY_FIELDS.has(field)),
  );
  return cloneJsonValue(own, 'payload', envelopeError);
}

/**
 * Creates the versioned, transport-safe request that crosses the agent execution seam.
 * Runtime objects, provider clients, callbacks, credentials, and Express state belong to
 * the execution host and must never be added to this envelope.
 */
export function createAgentRunEnvelope(
  input: CreateChatCompletionRunEnvelopeInput,
): ChatCompletionRunEnvelope;
export function createAgentRunEnvelope(
  input: CreateResponsesRunEnvelopeInput,
): ResponsesRunEnvelope;
export function createAgentRunEnvelope(input: CreateChatRunEnvelopeInput): ChatRunEnvelope;
export function createAgentRunEnvelope(
  input: CreateAgentRunEnvelopeInput | CreateChatRunEnvelopeInput,
): AgentRunEnvelope | ChatRunEnvelope {
  const receivedProtocol: string = input.protocol;
  const requestId = assertNonEmptyString(input.requestId, 'requestId');
  if (!Number.isSafeInteger(input.receivedAt) || input.receivedAt < 0) {
    throw new AgentRunEnvelopeError('receivedAt must be a non-negative integer timestamp');
  }

  const base = {
    version: AGENT_RUN_ENVELOPE_VERSION,
    requestId,
    receivedAt: input.receivedAt,
    principal: createPrincipal(input.principal),
  };

  if (input.protocol === 'chat.completions') {
    return {
      ...base,
      protocol: input.protocol,
      payload: cloneJsonValue(input.payload, 'payload', envelopeError),
    };
  }

  if (input.protocol === 'responses') {
    return {
      ...base,
      protocol: input.protocol,
      payload: cloneJsonValue(input.payload, 'payload', envelopeError),
    };
  }

  if (input.protocol === CHAT_RUN_PROTOCOL) {
    return {
      ...base,
      protocol: input.protocol,
      operation: input.operation,
      payload: toChatPayload(input.payload),
      origin: cloneJsonValue(input.origin, 'origin', envelopeError),
    };
  }

  throw new AgentRunEnvelopeError(`Unsupported agent run protocol: ${receivedProtocol}`);
}
