import {
  Constants,
  ErrorTypes,
  StepEvents,
  ContentTypes,
  ViolationTypes,
  endedWithoutSummary,
} from 'librechat-data-provider';
import type { ChatEvent, StoredContentPart, TMessage } from 'librechat-data-provider';
import type { ChatAbortResult, ChatStream } from '../../core/types';
import type { ChatTurnEnding, ChatTurnReason } from './events';
import type { ChatFinishResult } from '../../core/chat';
import type { ChatLink } from './controller';
import { classifyErrorText } from '../../core/errors/classify';
import { causeOf } from '../../core/errors/cause';
import { toParts } from '../../core/steps/text';

/** What a reply came to. */
type Ending = Pick<ChatTurnEnding, 'phase' | 'reason' | 'responseId' | 'tools' | 'code' | 'cause'>;

let codes: ReadonlySet<string> | undefined;

/** Built on first use: a module must not read `librechat-data-provider` while loading. */
const isKnown = (code: string): boolean => {
  codes ??= new Set<string>([...Object.values(ErrorTypes), ...Object.values(ViolationTypes)]);
  return codes.has(code);
};

/**
 * The code LibreChat names a failure by, wherever the failure carries it. Nothing else of it is
 * returned: a provider's own words can repeat what the reader wrote.
 */
export function failureCode(failure: unknown): string | undefined {
  if (typeof failure === 'string') {
    const found = classifyErrorText(failure);
    const code = found.kind === 'payload' ? found.code : undefined;
    return code !== undefined && isKnown(code) ? code : undefined;
  }
  if (failure === null || typeof failure !== 'object') {
    return undefined;
  }
  const own = failureCode(JSON.stringify(failure));
  if (own !== undefined) {
    return own;
  }
  for (const value of Object.values(failure)) {
    const code = typeof value === 'string' ? failureCode(value) : undefined;
    if (code !== undefined) {
      return code;
    }
  }
  return undefined;
}

/** The name of each tool call in a reply, in order. */
export function toolNames(
  content: readonly (StoredContentPart | null | undefined)[] | undefined,
): string[] {
  const names: string[] = [];
  for (const part of content ?? []) {
    if (part?.type !== ContentTypes.TOOL_CALL || !part.tool_call) {
      continue;
    }
    const call = part.tool_call;
    const name = 'name' in call ? call.name : undefined;
    if (name) {
      names.push(name);
    }
  }
  return names;
}

/** Whether a saved reply says that the model reached its output limit, with or without an answer. */
function reachedLimit({ finish_reason, content }: TMessage): boolean {
  return (
    finish_reason === 'length' ||
    (content ?? []).some((part) => {
      if (part?.type !== ContentTypes.ERROR) {
        return false;
      }
      const code = failureCode(part[ContentTypes.ERROR]);
      return code === ErrorTypes.OUTPUT_BUDGET_EXHAUSTED || code === ErrorTypes.TOOL_CALL_TRUNCATED;
    })
  );
}

/** Why a reply was cut short, as far as it is known. `own`: a stop asked for here did it. */
function cutBy(message: TMessage | undefined, own: boolean): ChatTurnReason {
  if (message?.finish_reason === Constants.TOOL_CALL_LIMIT_FINISH_REASON) {
    return 'tool_call_limit';
  }
  return own ? 'user' : 'unknown';
}

/** What says whether a part of a reply is text: a string, or an object that holds one. */
type Words = { type?: string; text?: string | { value?: string } };

const isText = (text: Words['text']): boolean =>
  Boolean((typeof text === 'string' ? text : text?.value)?.trim());

/** Whether any part holds words of an answer. Reasoning, tool calls and errors do not. */
const hasText = (parts: readonly (Words | null | undefined)[] | undefined): boolean =>
  (parts ?? []).some((part) => part?.type === ContentTypes.TEXT && isText(part.text));

/**
 * Whether a frame brings words of the answer. `whole` when the reply starts empty, so that any text
 * in a frame that carries all of it is new: a continued reply starts with what it continues.
 */
export function bringsText(event: ChatEvent, whole: boolean): boolean {
  if (event.type === 'step') {
    const { data } = event;
    return (
      data.event === StepEvents.ON_MESSAGE_DELTA && hasText(toParts(data.data.delta.content ?? []))
    );
  }
  if (!whole) {
    return false;
  }
  if (event.type === 'text') {
    return isText(event.data.text ?? event.data.response);
  }
  if (event.type === 'sync') {
    return hasText(event.data.resumeState?.aggregatedContent);
  }
  if (event.type === 'final') {
    const { responseMessage: reply } = event.data;
    return reply?.error !== true && (isText(reply?.text) || hasText(reply?.content));
  }
  return false;
}

/**
 * Reads how a reply ended, the way the server does when it is asked later. `code` is what the
 * stream named a failure by, and `own` whether a stop asked for here ended it.
 */
export function endingOf(
  {
    message,
    isAbort,
    isError,
    reconcileReason,
  }: Partial<Pick<ChatFinishResult, 'message' | 'isAbort' | 'isError' | 'reconcileReason'>>,
  own: boolean,
  code?: string,
): Ending {
  const read = message && {
    responseId: message.messageId,
    tools: toolNames(message.content),
  };
  if (reconcileReason === 'generation_replaced') {
    return { phase: 'stopped', reason: 'replaced', code: 'replaced' };
  }
  if (isAbort || message?.unfinished === true || endedWithoutSummary(message?.content)) {
    return { phase: 'stopped', reason: cutBy(message, own), ...read };
  }
  if (isError || message?.error === true) {
    const named = code ?? failureCode(message?.text);
    const cause = causeOf({ code: named });
    return { phase: 'failed', ...read, code: named, ...(cause && { cause }) };
  }
  const limited = message !== undefined && reachedLimit(message);
  return { phase: 'finished', ...(limited && { reason: 'output_limit' }), ...read };
}

/** The reply a transcript follows, from the moment it is known until its ending has been told. */
export type Reply = {
  turnId(): string | undefined;
  /** Follows a reply: the one sent at `sentAt`, or one found running. */
  join(stream: ChatStream, sentAt?: number): void;
  /** The server named the message it saves the reply under. */
  name(responseId: string | undefined): void;
  /** Words of the answer arrived. */
  text(): void;
  /** The reader asked the server to stop it, which is what it answers. */
  stop(answer: Promise<ChatAbortResult>): void;
  /** Leaves its ending to be asked of the server; `over` when the server said nothing runs. */
  leave(over?: boolean): void;
  /** The stream ended. `terminal` when its last frame said how; otherwise the server is asked. */
  end(result: ChatFinishResult, terminal: boolean, code?: string): void;
  /** Nothing is followed any more. */
  clear(): void;
};

/** The stops the reader asked for of one reply. */
type Stop = {
  /** The server took one: not refused, and not too late for a reply that had ended. */
  own: boolean;
  /** Settles once the last one is answered. */
  answered?: Promise<void>;
};

type Run = {
  turnId?: string;
  createdAt?: number;
  sentAt?: number;
  firstTextMs?: number;
  responseId?: string;
  live: boolean;
  stop: Stop;
};

export function followReply(
  watcher: () => Pick<ChatLink, 'follow' | 'lose' | 'end'> | undefined,
  conversation: () => string,
): Reply {
  let run: Run | undefined;
  const leave = (over = false) => {
    if (!run) {
      return;
    }
    const { turnId, createdAt, sentAt, stop, firstTextMs, responseId } = run;
    const conversationId = conversation();
    run.live = false;
    if (turnId && createdAt !== undefined && conversationId !== Constants.NEW_CONVO) {
      const resumed = sentAt === undefined;
      watcher()?.lose(
        { turnId, createdAt, conversationId, resumed, stop, firstTextMs, responseId },
        over,
      );
    }
  };
  return {
    leave,
    turnId: () => run?.turnId,
    clear() {
      run = undefined;
    },
    name(responseId) {
      if (run && responseId) {
        run.responseId = responseId;
      }
    },
    text() {
      if (run?.sentAt !== undefined) {
        run.firstTextMs ??= Date.now() - run.sentAt;
      }
    },
    stop(answer) {
      const stop = run?.stop;
      if (!stop) {
        return;
      }
      const answered = answer
        .then(
          ({ success }) => {
            stop.own ||= success;
          },
          () => undefined,
        )
        .then(() => {
          if (stop.answered === answered) {
            stop.answered = undefined;
          }
        });
      stop.answered = answered;
    },
    join({ streamId, generationCreatedAt: createdAt }, sentAt) {
      const turnId = streamId && createdAt != null ? `${streamId}:${createdAt}` : undefined;
      if (run && turnId !== undefined && turnId === run.turnId) {
        run.live = true;
      } else {
        leave();
        run = { turnId, createdAt, sentAt, live: true, stop: { own: false } };
      }
      if (turnId !== undefined) {
        watcher()?.follow(turnId);
      }
    },
    end(result, terminal, code) {
      if (!run?.live) {
        return;
      }
      if (!terminal && (result.isDisconnect || result.isSettled || result.isError)) {
        leave(result.isSettled);
        return;
      }
      const { turnId, sentAt, stop, firstTextMs } = run;
      run = undefined;
      const link = watcher();
      const conversationId = conversation();
      const durationMs = sentAt === undefined ? undefined : Date.now() - sentAt;
      const tell = () =>
        link?.end({
          type: 'turn',
          conversationId,
          turnId,
          resumed: sentAt === undefined,
          left: false,
          ...endingOf(result, stop.own, code),
          durationMs,
          firstTextMs,
        });
      /* The last frame of a stopped reply can come before the answer to the stop, and only the
         answer says whose stop it was. */
      if (stop.answered) {
        void stop.answered.then(tell);
      } else {
        tell();
      }
    },
  };
}
