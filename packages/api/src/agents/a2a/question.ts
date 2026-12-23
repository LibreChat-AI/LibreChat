import { A2AQuestions, ErrorTypes } from 'librechat-data-provider';
import type { Part } from '@a2a-js/sdk';
import type { AskUserQuestionToolInput } from '../hitl/askUserQuestionTool';
import type { A2ASeenArtifact, A2ASeenThoughts } from './artifacts';
import type { A2AStep } from './parts';
import { ADK_CONFIRMATION, ADK_CREDENTIAL, createResult, isRecord, textPart } from './parts';
import { A2ARunError } from './errors';

type Card = AskUserQuestionToolInput['questions'][number];

/** How much of each limit an answer has used. A pause does not end the answer. */
export interface A2AUsed {
  steps: number;
  /** Bytes of text, with the words of its questions. */
  text: number;
  thinking: number;
}

/** Where a task stands when it waits for the user. Plain data, since it outlives the process. */
export interface A2APause {
  runtimeId: string;
  taskId: string;
  contextId: string;
  /** The remote agent waits for a sign-in that happens elsewhere, not for an answer. */
  auth: boolean;
  seen: A2ASeenArtifact[];
  thoughts?: A2ASeenThoughts[];
  /** The hashes of the steps that were shown. */
  steps?: string[];
  /** The hashes of the calls among them that have no result yet. */
  open?: string[];
  used?: A2AUsed;
  /** The remote agent's own call that the answer is the result of. */
  call?: Pick<A2AStep, 'id' | 'name'>;
}

export interface A2AQuestion {
  text: string;
  /** The call that the remote agent waits for, when the question came as one. */
  call?: A2AStep;
  pause: A2APause;
}

/** The limits of the question card. A longer question is shown in full above it. */
export const MAX_QUESTION_CHARS = 2000;
const MAX_DESCRIPTION_CHARS = 4000;
const MAX_NAME_CHARS = 200;
const MAX_HEADER_CHARS = 80;
export const DONE = 'done';
export const CANCEL = 'cancel';
const APPROVE = 'approve';
const REJECT = 'reject';

/** ADK's own hint for a confirmation is written for the program that answers it. */
const PROGRAM_HINT = 'responding with a FunctionResponse';

const clip = (value: string, limit: number): string =>
  value.length > limit ? `${value.slice(0, limit - 1)}…` : value;

const readText = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const show = (value: unknown): string =>
  isRecord(value) && Object.keys(value).length > 0 ? JSON.stringify(value, null, 2) : '';

const describe = (...lines: string[]): { description?: string } => {
  const description = clip(lines.filter(Boolean).join('\n\n'), MAX_DESCRIPTION_CHARS);
  return description ? { description } : {};
};

/**
 * The words of ours are for a client that knows nothing of `A2AQuestions`. Ours shows its own, in
 * the language of the user, so `question` holds none.
 */
function askToConfirm(text: string, { data }: A2AStep, host: string): Card {
  const args = isRecord(data.args) ? data.args : {};
  const tool = isRecord(args.originalFunctionCall) ? args.originalFunctionCall : {};
  const wish = isRecord(args.toolConfirmation) ? args.toolConfirmation : {};
  const hint = readText(wish.hint);
  const name = clip(readText(tool.name), MAX_NAME_CHARS);
  return {
    id: A2AQuestions.APPROVAL,
    header: 'The agent needs approval to run a tool',
    question: name ? `${name} (${host})` : host,
    ...describe(text, hint.includes(PROGRAM_HINT) ? '' : hint, show(tool.args)),
    options: [
      { label: 'Approve', value: APPROVE },
      { label: 'Reject', value: REJECT },
    ],
  };
}

/**
 * The card for a question of the remote agent. Its words are content, and are cut to size. `asker`
 * names a subagent, on the one card that does not say where the question comes from.
 */
export function createCard(
  { text: said, call, pause }: A2AQuestion,
  host: string,
  asker?: string,
): Card {
  const text = said.trim();
  /** ADK wants the credential itself, which stays with the user. */
  if (call?.name === ADK_CREDENTIAL) throw new A2ARunError(ErrorTypes.A2A_QUESTION_UNSUPPORTED);
  if (call?.name === ADK_CONFIRMATION) return askToConfirm(text, call, host);
  if (pause.auth) {
    return {
      id: A2AQuestions.SIGN_IN,
      header: 'The agent needs you to sign in somewhere else',
      question: host,
      ...describe(clip(text, MAX_QUESTION_CHARS)),
      options: [
        { label: "I've done it", value: DONE },
        { label: 'Cancel', value: CANCEL },
      ],
    };
  }
  const args = isRecord(call?.data.args) ? call.data.args : {};
  const { message, question, ...rest } = args;
  const asked = text || readText(message) || readText(question);
  const details = text ? args : rest;
  if (!asked) {
    return {
      id: A2AQuestions.DETAILS,
      header: 'The agent needs more information',
      question: host,
      ...describe(show(details)),
    };
  }
  return {
    id: A2AQuestions.REPLY,
    ...(asker && { header: clip(`${asker} (${host})`, MAX_HEADER_CHARS) }),
    question: clip(asked, MAX_QUESTION_CHARS),
    ...describe(show(details)),
  };
}

/**
 * The user's answer in the form the remote agent waits for. Only the button approves a tool. Words
 * that were typed instead go as words, which approve nothing, whatever they say.
 */
export function createReply({ call }: A2APause, answer: string): Part[] {
  if (call?.name === ADK_CONFIRMATION && (answer === APPROVE || answer === REJECT)) {
    return [createResult(call, { confirmed: answer === APPROVE })];
  }
  if (!call || call.name === ADK_CONFIRMATION) return [textPart(answer)];
  return [createResult(call, { result: answer })];
}
