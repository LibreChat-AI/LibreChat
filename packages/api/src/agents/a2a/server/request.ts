import {
  Role,
  TaskState,
  GetTaskRequest,
  ListTasksRequest,
  SendMessageRequest,
  A2A_PROTOCOL_VERSION,
} from '@a2a-js/sdk';
import {
  VersionNotSupportedError,
  ContentTypeNotSupportedError,
  PushNotificationNotSupportedError,
} from '@a2a-js/sdk/errors';
import type { ResponseTaskCursor } from '@librechat/data-schemas';
import type { Message } from '@a2a-js/sdk';
import { malformed, notFound, unsupported } from './errors';

const MAX_ID_LENGTH = 256;
const MAX_PAGE = 100;
const DEFAULT_PAGE = 50;

/** What a caller says, once it is known to be text of an allowed size. */
export interface IncomingMessage {
  id: string;
  text: string;
  taskId?: string;
  contextId?: string;
}

export interface SendCall {
  method: 'send';
  message: IncomingMessage;
  /** `wait`: hold the call until the task ends or pauses. */
  reply: 'stream' | 'wait' | 'now';
  historyLength?: number;
}

export interface ListCall {
  method: 'list';
  contextId?: string;
  state?: TaskState;
  updatedAfter?: Date;
  limit: number;
  after?: ResponseTaskCursor;
  historyLength?: number;
  artifacts: boolean;
}

export type Call =
  | SendCall
  | ListCall
  | { method: 'get'; taskId: string; historyLength?: number }
  | { method: 'cancel' | 'subscribe'; taskId: string };

const isObject = (value: unknown): value is Record<string, unknown> =>
  value != null && typeof value === 'object' && !Array.isArray(value);

/** The id a JSON-RPC answer has to repeat, or null when the request has none that can be used. */
export function readRpcId(body: unknown): string | number | null {
  if (!isObject(body)) return null;
  const { id } = body;
  return typeof id === 'string' || (typeof id === 'number' && Number.isInteger(id)) ? id : null;
}

/** Decodes with the protocol's own codec, whose errors can repeat what the caller sent. */
function decode<T>(codec: { fromJSON: (value: unknown) => T }, params: unknown): T {
  try {
    return codec.fromJSON(params);
  } catch {
    throw malformed('Invalid parameters.');
  }
}

function readId(value: string): string | undefined {
  if (value.length > MAX_ID_LENGTH) throw notFound();
  return value || undefined;
}

function readHistoryLength(value: number | undefined): { historyLength?: number } {
  if (value == null) return {};
  if (!Number.isInteger(value) || value < 0) throw malformed('Invalid history length.');
  return { historyLength: value };
}

function readText({ parts }: Message, maxBytes: number): string {
  const texts: string[] = [];
  for (const { content } of parts) {
    if (content?.$case !== 'text')
      throw new ContentTypeNotSupportedError('This agent accepts text only.');
    texts.push(content.value);
  }
  const text = texts.join('\n');
  if (!text.trim()) throw malformed('The message has no text.');
  if (Buffer.byteLength(text) > maxBytes) throw malformed('The message is too long.');
  return text;
}

const acceptsText = (modes: string[]): boolean =>
  modes.length === 0 || modes.some((mode) => ['text/plain', 'text/*', '*/*'].includes(mode));

function readSend(params: unknown, stream: boolean, maxBytes: number): SendCall {
  const { message, configuration } = decode(SendMessageRequest, params);
  if (!message || message.role !== Role.ROLE_USER) throw malformed('A user message is required.');
  if (!message.messageId || message.messageId.length > MAX_ID_LENGTH)
    throw malformed('A message id of at most 256 characters is required.');
  if (configuration?.taskPushNotificationConfig) throw new PushNotificationNotSupportedError();
  if (configuration && !acceptsText(configuration.acceptedOutputModes))
    throw new ContentTypeNotSupportedError('This agent answers with text only.');
  const taskId = readId(message.taskId);
  const contextId = readId(message.contextId);
  const wait = configuration?.returnImmediately ? 'now' : 'wait';
  return {
    method: 'send',
    reply: stream ? 'stream' : wait,
    message: {
      id: message.messageId,
      text: readText(message, maxBytes),
      ...(taskId && { taskId }),
      ...(contextId && { contextId }),
    },
    ...readHistoryLength(configuration?.historyLength),
  };
}

function readCursor(token: string): ResponseTaskCursor | undefined {
  if (!token) return undefined;
  const [time, responseId] = Buffer.from(token, 'base64url').toString('utf8').split('.');
  const updatedAt = new Date(Number(time));
  if (!time || !responseId || Number.isNaN(updatedAt.getTime()))
    throw malformed('Invalid page token.');
  return { updatedAt, responseId };
}

export function writeCursor({ updatedAt, responseId }: ResponseTaskCursor): string {
  return Buffer.from(`${updatedAt.getTime()}.${responseId}`).toString('base64url');
}

function readList(params: unknown): ListCall {
  const request = decode(ListTasksRequest, params);
  const { pageSize: limit = DEFAULT_PAGE, status: state, statusTimestampAfter: time } = request;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE)
    throw malformed('The page size has to be between 1 and 100.');
  const updatedAfter = time ? new Date(time) : undefined;
  if (updatedAfter && Number.isNaN(updatedAfter.getTime())) throw malformed('Invalid time.');
  if (state === TaskState.UNRECOGNIZED) throw malformed('Unknown task state.');
  const contextId = readId(request.contextId);
  const after = readCursor(request.pageToken);
  return {
    method: 'list',
    limit,
    artifacts: request.includeArtifacts === true,
    ...(state !== TaskState.TASK_STATE_UNSPECIFIED && { state }),
    ...(contextId && { contextId }),
    ...(updatedAfter && { updatedAfter }),
    ...(after && { after }),
    ...readHistoryLength(request.historyLength),
  };
}

function readTaskCall(params: unknown): { taskId: string; historyLength?: number } {
  // The three requests that name a task share these two fields.
  const { id, historyLength } = decode(GetTaskRequest, params);
  const taskId = readId(id);
  if (!taskId) throw malformed('A task id is required.');
  return { taskId, ...readHistoryLength(historyLength) };
}

/** Reads one JSON-RPC call of the protocol's version 1, or throws the error it is refused with. */
export function readCall(
  body: unknown,
  version: string | undefined,
  maxMessageBytes: number,
): Call {
  if (version !== A2A_PROTOCOL_VERSION)
    throw new VersionNotSupportedError(`Supported versions: ${A2A_PROTOCOL_VERSION}`);
  if (!isObject(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string')
    throw malformed('A single JSON-RPC 2.0 request is required.');
  const { method, params } = body;
  if (!isObject(params)) throw malformed('Invalid parameters.');
  switch (method) {
    case 'SendMessage':
    case 'SendStreamingMessage':
      return readSend(params, method === 'SendStreamingMessage', maxMessageBytes);
    case 'GetTask':
      return { method: 'get', ...readTaskCall(params) };
    case 'CancelTask':
      return { method: 'cancel', taskId: readTaskCall(params).taskId };
    case 'SubscribeToTask':
      return { method: 'subscribe', taskId: readTaskCall(params).taskId };
    case 'ListTasks':
      return readList(params);
    case 'CreateTaskPushNotificationConfig':
    case 'GetTaskPushNotificationConfig':
    case 'ListTaskPushNotificationConfigs':
    case 'DeleteTaskPushNotificationConfig':
      throw new PushNotificationNotSupportedError();
    default:
      throw unsupported('This method is not supported.');
  }
}
