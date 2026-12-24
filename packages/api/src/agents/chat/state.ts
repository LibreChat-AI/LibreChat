import type { SubagentTriggerProjection, ConversationMethods } from '@librechat/data-schemas';
import type { TMessageTrigger } from 'librechat-data-provider';
import type { ConversationCodeEnvironmentDecision } from '~/code/decision';

type WriteContext = NonNullable<Parameters<ConversationMethods['saveConvo']>[0]>;

/** The project an event's turn may file its new chat in, checked again at the first write. */
export type EventProjectFence = NonNullable<WriteContext['initialProject']> & {
  revision: number;
};

/** Who a run answers: the person whose memories it could read, or whoever holds their API key. */
export type MemoryReader = 'person' | 'key';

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
  /** Who the answer is for. An event that an API key sent answers whoever holds the key. */
  readonly reader?: MemoryReader;
  /** The generation stream the run publishes to. */
  readonly streamId?: string;
  readonly project?: EventProjectFence;
  /** Where the run's code executes, as agent setup decided it. */
  readonly codeEnvironment?: ConversationCodeEnvironmentDecision;
  /** Credits the turn holds against its owner's balance, which a pause records. */
  readonly heldCredits?: number;
}

/** See `ORIGIN` in `agents/chat/origin.ts` for why this is a registered symbol. */
const STATE: unique symbol = Symbol.for('librechat.chat.state');

interface StateCarrier {
  readonly [STATE]?: ChatTurnState;
}

const EMPTY: ChatTurnState = Object.freeze({});

/** What the request's run has worked out so far. Empty for a request that runs none. */
export function readChatTurnState(req: StateCarrier | object | null | undefined): ChatTurnState {
  return (req != null && STATE in req ? req[STATE] : undefined) ?? EMPTY;
}

/** Who a run of the chat route answers: the person, unless an API key started it. */
export function readMemoryReader(req: StateCarrier | object | null | undefined): MemoryReader {
  return readChatTurnState(req).reader ?? 'person';
}

/**
 * Adds to what the request's run has worked out. The state is replaced, not changed in place,
 * so a copy of a request (`{ ...req }`, `Object.create(req)`) that adds to its own state leaves
 * the request it was copied from as it was.
 */
export function updateChatTurnState(req: object, patch: ChatTurnState): void {
  Object.assign(req, { [STATE]: Object.freeze({ ...readChatTurnState(req), ...patch }) });
}
