import type { SubagentTriggerProjection, ConversationMethods } from '@librechat/data-schemas';
import type { TMessageTrigger } from 'librechat-data-provider';
import type { ConversationCodeEnvironmentDecision } from '~/code/decision';

type WriteContext = NonNullable<Parameters<ConversationMethods['saveConvo']>[0]>;

/** The project an event's turn may file its new chat in, checked again at the first write. */
export type EventProjectFence = NonNullable<WriteContext['initialProject']> & {
  revision: number;
};

/**
 * What a chat run works out as it goes, which later steps of the same run read. Unlike
 * `ChatTurnOrigin` (`agents/chat/origin.ts`) it is decided after the request was admitted, may
 * hold live functions, and is never serialized.
 */
export interface ChatTurnState {
  /** How long the event actor's conversation is kept, which its files and messages follow. */
  readonly retention?: { readonly isTemporary?: boolean; readonly expiredAt?: Date };
  /** The id of the task an event actor's turn runs as. */
  readonly task?: string;
  /** What the turn's user message records of the event an actor was sent. */
  readonly projection?: SubagentTriggerProjection;
  /** What the turn's first message records of what started it. */
  readonly trigger?: TMessageTrigger;
  /** The generation stream the run publishes to. */
  readonly streamId?: string;
  readonly project?: EventProjectFence;
  /** Where the run's code executes, as agent setup decided it. */
  readonly codeEnvironment?: ConversationCodeEnvironmentDecision;
}

/** See `ORIGIN` in `agents/chat/origin.ts` for why this is a registered symbol. */
const STATE: unique symbol = Symbol.for('librechat.chat.state');

/** The request fields that held these values before `ChatTurnState` did. */
interface StateCarrier {
  readonly [STATE]?: ChatTurnState;
  readonly _agentEventBindingRetention?: ChatTurnState['retention'];
  readonly _agentEventTaskId?: string;
  readonly _agentEventTriggerProjection?: SubagentTriggerProjection;
  readonly _messageTrigger?: TMessageTrigger;
  readonly _resumableStreamId?: string;
  readonly _eventChatProject?: EventProjectFence;
  readonly _codeEnvironmentDecision?: ConversationCodeEnvironmentDecision;
}

const EMPTY: ChatTurnState = Object.freeze({});

/** What the request's run has worked out so far. Empty for a request that runs none. */
export function readChatTurnState(req: object | null | undefined): ChatTurnState {
  if (req == null) return EMPTY;
  const from: StateCarrier = req;
  return (
    from[STATE] ?? {
      retention: from._agentEventBindingRetention,
      task: from._agentEventTaskId,
      projection: from._agentEventTriggerProjection,
      trigger: from._messageTrigger,
      streamId: from._resumableStreamId,
      project: from._eventChatProject,
      codeEnvironment: from._codeEnvironmentDecision,
    }
  );
}

/**
 * Adds to what the request's run has worked out. The state is replaced, not changed in place,
 * so a copy of a request (`{ ...req }`, `Object.create(req)`) that adds to its own state leaves
 * the request it was copied from as it was.
 */
export function updateChatTurnState(req: object, patch: ChatTurnState): void {
  Object.assign(req, { [STATE]: Object.freeze({ ...readChatTurnState(req), ...patch }) });
}
