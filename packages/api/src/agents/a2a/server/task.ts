import { Role, TaskState } from '@a2a-js/sdk';
import { ErrorTypes } from 'librechat-data-provider';
import type { StoredResponseRecord, StoredResponseStatus } from '@librechat/data-schemas';
import type { Artifact, Message, Part, Task, TaskStatus } from '@a2a-js/sdk';
import type { Agents } from 'librechat-data-provider';
import type { ResponseRequest, Response } from '~/agents/responses/types';
import { responseOutputText } from '~/agents/responses/segments';

/** Where a message keeps the id its sender gave it, in the stored request. */
export const MESSAGE_ID_KEY = 'a2a_message_id';

export const ANSWER_ARTIFACT = 'answer';
const FILES_ARTIFACT = 'files';

/** What a task shows beside its stored record. */
export interface TaskDetails {
  /** The answer so far, of a task that has not ended. */
  text?: string;
  /** Whether an answer to the question it asks, or a decision, is accepted now (`isAnswerable`). */
  answerable?: boolean;
  /** Names of the files the agent made. */
  files?: readonly string[];
  /** Where the owner of the key finds the chat the task belongs to. */
  chatURL?: string;
  historyLength?: number;
  artifacts?: boolean;
}

type Pause =
  | { kind: 'question'; questions: Agents.AskUserQuestionRequest[] }
  | { kind: 'approval' | 'sign_in' | 'tool_question'; url?: string; expiresAt?: number };

const ENDED: Partial<Record<StoredResponseStatus, TaskState>> = {
  completed: TaskState.TASK_STATE_COMPLETED,
  incomplete: TaskState.TASK_STATE_COMPLETED,
  cancelled: TaskState.TASK_STATE_CANCELED,
  failed: TaskState.TASK_STATE_FAILED,
};

/** The stored states that can stand for a state of the protocol. */
export function storedStatuses(state: TaskState): StoredResponseStatus[] {
  switch (state) {
    case TaskState.TASK_STATE_SUBMITTED:
      return ['queued'];
    case TaskState.TASK_STATE_WORKING:
      return ['in_progress', 'materializing', 'requires_action'];
    case TaskState.TASK_STATE_INPUT_REQUIRED:
    case TaskState.TASK_STATE_AUTH_REQUIRED:
      return ['requires_action'];
    case TaskState.TASK_STATE_COMPLETED:
      return ['completed', 'incomplete'];
    case TaskState.TASK_STATE_CANCELED:
      return ['cancelled'];
    case TaskState.TASK_STATE_FAILED:
      return ['failed'];
    default:
      return [];
  }
}

export const isEnded = ({ status }: Pick<StoredResponseRecord, 'status'>): boolean =>
  ENDED[status] !== undefined;

const parse = <T>(json: string | undefined): T | undefined =>
  json == null ? undefined : JSON.parse(json);

const readResponse = (record: StoredResponseRecord): Response | undefined =>
  parse<Response>(record.responseJSON);

/** The action a paused run waits with, or nothing once it is decided. */
export function readPendingAction(record: StoredResponseRecord): Agents.PendingAction | undefined {
  if (record.status !== 'requires_action' || record.resume) return undefined;
  return parse<Agents.PendingAction>(record.review?.pendingActionJSON);
}

/**
 * What a paused run waits for. A question or approval is stored before the run has let go, and an
 * answer is refused until then, so it is shown only once it can be given.
 */
function readPause(
  record: StoredResponseRecord,
  answerable: boolean,
  response?: Response,
): Pause | undefined {
  if (record.status !== 'requires_action') return undefined;
  const action = response?.required_action;
  if (action?.kind === 'oauth')
    return { kind: 'sign_in', url: action.review_url, expiresAt: action.expires_at * 1000 };
  if (!answerable) return undefined;
  const payload = readPendingAction(record)?.payload;
  if (payload?.type === 'ask_user_question')
    return { kind: 'question', questions: payload.questions ?? [payload.question] };
  if (payload?.type !== 'tool_approval' && payload?.type !== 'tool_input') return undefined;
  const kind = payload.type === 'tool_input' ? 'tool_question' : 'approval';
  return { kind, url: action?.review_url, expiresAt: record.review?.expiresAt };
}

const textPart = (value: string): Part => ({
  content: { $case: 'text', value },
  metadata: undefined,
  mediaType: 'text/plain',
  filename: '',
});

const dataPart = (value: object): Part => ({
  content: { $case: 'data', value },
  metadata: undefined,
  mediaType: 'application/json',
  filename: '',
});

function writeQuestion({ question, description, options }: Agents.AskUserQuestionRequest): string {
  return [question, description, ...(options ?? []).map(({ label }) => `- ${label}`)]
    .filter(Boolean)
    .join('\n');
}

const PAUSED = {
  approval: "This needs the approval of the account's owner, in the browser.",
  sign_in: "This needs a sign-in by the account's owner, in the browser.",
  tool_question: "This needs an answer from the account's owner, in the browser.",
} as const;

/** What a caller may read of a pause. A tool's name, arguments and questions are the owner's. */
function describePause(pause: Pause): Part[] {
  if (pause.kind === 'question') {
    const questions = pause.questions.map(({ question, description, options, multiSelect }) => ({
      question,
      ...(description && { description }),
      ...(options?.length && {
        options: options.map(({ label, value }) => ({ label, value })),
        multiSelect: multiSelect === true,
      }),
    }));
    return [
      textPart(pause.questions.map(writeQuestion).join('\n\n')),
      dataPart({ kind: pause.kind, questions }),
    ];
  }
  const { kind, url, expiresAt } = pause;
  const until = expiresAt == null ? undefined : new Date(expiresAt).toISOString();
  return [
    textPart([PAUSED[kind], url, until && `Until ${until}.`].filter(Boolean).join('\n')),
    dataPart({ kind, ...(url && { url }), ...(until && { expiresAt: until }) }),
  ];
}

/** The end of a task in our own words. A cause's text can name the model, a tool or an address. */
function describeEnd(record: StoredResponseRecord, response?: Response): Part[] | undefined {
  if (record.status === 'incomplete')
    return [
      textPart('The answer was cut off by a limit and is not complete.'),
      dataPart({ code: 'answer_incomplete' }),
    ];
  if (record.status !== 'failed') return undefined;
  /** What a plugin says about a message is written for its sender. */
  if (
    response?.error?.code === ErrorTypes.PLUGIN_REFUSED ||
    response?.error?.code === ErrorTypes.PLUGIN_CHECK_FAILED
  )
    return [textPart(response.error.message), dataPart({ code: response.error.code })];
  return response?.error?.code === 'review_expired'
    ? [textPart('Nobody answered or approved in time.'), dataPart({ code: response.error.code })]
    : [textPart('The agent could not finish this task.'), dataPart({ code: 'task_failed' })];
}

function readStatus(
  record: StoredResponseRecord,
  answerable: boolean,
  response?: Response,
): TaskStatus {
  const pause = readPause(record, answerable, response);
  const paused =
    pause?.kind === 'question'
      ? TaskState.TASK_STATE_INPUT_REQUIRED
      : TaskState.TASK_STATE_AUTH_REQUIRED;
  const running =
    record.status === 'queued' ? TaskState.TASK_STATE_SUBMITTED : TaskState.TASK_STATE_WORKING;
  const parts = pause ? describePause(pause) : describeEnd(record, response);
  return {
    state: ENDED[record.status] ?? (pause ? paused : running),
    timestamp: record.updatedAt.toISOString(),
    message: parts && {
      messageId: `${record.responseId}-${record.review?.actionId ?? record.status}`,
      taskId: record.responseId,
      contextId: record.conversationId,
      role: Role.ROLE_AGENT,
      parts,
      metadata: undefined,
      extensions: [],
      referenceTaskIds: [],
    },
  };
}

/** The text a task was started with. */
export function readTaskText(record: StoredResponseRecord): string {
  const { input }: ResponseRequest = JSON.parse(record.requestJSON);
  return typeof input === 'string' ? input : '';
}

function readHistory(record: StoredResponseRecord): Message[] {
  const { metadata }: ResponseRequest = JSON.parse(record.requestJSON);
  return [
    {
      messageId: String(metadata?.[MESSAGE_ID_KEY] ?? `${record.responseId}-message`),
      taskId: record.responseId,
      contextId: record.conversationId,
      role: Role.ROLE_USER,
      parts: [textPart(readTaskText(record))],
      metadata: undefined,
      extensions: [],
      referenceTaskIds: [],
    },
  ];
}

export const answerArtifact = (text: string): Artifact => ({
  artifactId: ANSWER_ARTIFACT,
  name: ANSWER_ARTIFACT,
  description: '',
  parts: [textPart(text)],
  metadata: undefined,
  extensions: [],
});

const filesArtifact = (files: readonly string[], url: string | undefined): Artifact => ({
  artifactId: FILES_ARTIFACT,
  name: FILES_ARTIFACT,
  description: "Files the agent made. The account's owner finds them in the chat.",
  parts: [dataPart({ files: files.map((name) => ({ name })), ...(url && { url }) })],
  metadata: undefined,
  extensions: [],
});

/**
 * A stored response as a task of the protocol. Every field is chosen here: nothing of the response
 * is passed on as a whole, so what it records of tools, reasoning, usage and causes stays inside.
 */
export function toTask(record: StoredResponseRecord, details: TaskDetails = {}): Task {
  const { files = [], chatURL, historyLength, artifacts = true, answerable = false } = details;
  const response = readResponse(record);
  const text = isEnded(record) && response ? responseOutputText(response) : (details.text ?? '');
  const history = historyLength === 0 ? [] : readHistory(record);
  return {
    id: record.responseId,
    contextId: record.conversationId,
    status: readStatus(record, answerable, response),
    artifacts: artifacts
      ? [
          ...(text ? [answerArtifact(text)] : []),
          ...(files.length ? [filesArtifact(files, chatURL)] : []),
        ]
      : [],
    history,
    metadata: undefined,
  };
}
