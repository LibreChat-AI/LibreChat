import type {
  IMongoFile,
  ConversationMethods,
  SubagentTriggerProjection,
} from '@librechat/data-schemas';
import type { PluginNote, TMessageTrigger } from 'librechat-data-provider';
import type { ConversationCodeEnvironmentDecision } from '~/code/decision';
import type { BalanceHold } from '~/middleware/checkBalance';

type WriteContext = NonNullable<Parameters<ConversationMethods['saveConvo']>[0]>;

/** The project an event's turn may file its new chat in, checked again at the first write. */
export type EventProjectFence = NonNullable<WriteContext['initialProject']> & {
  revision: number;
};

/** The files that the branch ending at one message carries, read once for the whole turn. */
export interface BranchFiles {
  readonly conversationId: string;
  readonly parentMessageId: string;
  readonly ids: readonly string[];
  /** The person's own among them and those sent now, without their text, newest first. */
  readonly records?: readonly IMongoFile[];
}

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
  /** Others than the person can read the answer, as in a channel or a comment on an issue. */
  readonly shared?: boolean;
  /** The generation stream the run publishes to. */
  readonly streamId?: string;
  /** What plugins tell the model along with the turn's message. */
  readonly pluginContext?: PluginNote[];
  readonly project?: EventProjectFence;
  /** Where the run's code executes, as agent setup decided it. */
  readonly codeEnvironment?: ConversationCodeEnvironmentDecision;
  /** How a chat without a saved agent searches its files (`createFileSearch`). */
  readonly fileSearch?: {
    /** A model that nobody chose for gets the tool. */
    readonly offered: boolean;
    /** The prompt gets the text of the files. */
    readonly fullContext: boolean;
    /** Searches as the tool would, for a model that refuses tools (`preparePromptSearch`). */
    readonly search?: (query: string, signal?: AbortSignal) => Promise<string>;
  };
  readonly branchFiles?: BranchFiles;
  /** Credits the turn holds against its owner's balance, which a pause records. */
  readonly heldCredits?: number;
  /** The reservation that holds them, which the turn's charges lower. */
  readonly hold?: BalanceHold;
  /** Whether a new conversation inserted by this turn should record that an automatic title is due. */
  readonly titleDue?: boolean;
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

/** What the turn has read of the files on the branch that ends at this message. */
export function readBranchFiles(
  req: object | null | undefined,
  conversationId: string | null | undefined,
  parentMessageId: string | null | undefined,
): BranchFiles | undefined {
  const { branchFiles } = readChatTurnState(req);
  return branchFiles?.conversationId === conversationId &&
    branchFiles?.parentMessageId === parentMessageId
    ? branchFiles
    : undefined;
}

/** Who a run of the chat route answers: the person, unless an API key started it. */
export function readMemoryReader(req: StateCarrier | object | null | undefined): MemoryReader {
  return readChatTurnState(req).reader ?? 'person';
}

/**
 * Whether others than the person can read the answer. An API caller says so with the field that
 * keeps memories out, as a run of a shared Slack channel does; for the chat route the turn's
 * trigger decides it (`applyTurnMemoryPolicy`).
 */
export function hasOtherReaders(
  req: { readonly body?: object | null } | null | undefined,
): boolean {
  if (readChatTurnState(req).shared === true) return true;
  const { body } = req ?? {};
  return body != null && 'memory' in body && body.memory === 'none';
}

/**
 * Adds to what the request's run has worked out. The state is replaced, not changed in place,
 * so a copy of a request (`{ ...req }`, `Object.create(req)`) that adds to its own state leaves
 * the request it was copied from as it was.
 */
export function updateChatTurnState(req: object, patch: ChatTurnState): void {
  Object.assign(req, { [STATE]: Object.freeze({ ...readChatTurnState(req), ...patch }) });
}
