import { createContext, useContext } from 'react';
import type { TMessage } from 'librechat-data-provider';
import type { Context } from 'react';
import type { ChatBackend } from '../../core/transport/backend';
import type { ChatTranscriptState } from '../pane/Transcript';
import type { ChatLink, ChatView } from '../pane/controller';
import type { ThreadRow } from '../../core/thread';

/** What every part of a panel reads from the root it is in. */
export type PanelValue = {
  backend: ChatBackend;
  sessionKey: string;
  link: ChatLink;
  view: ChatView;
  /** Checks again whether the reader can use an agent, as after a turn it failed. */
  recheck: (agentId: string) => void;
  /** Reads the list of chats again: a turn started one, or moved one to the top. */
  refresh: () => void;
};

/** The open chat, as far as a composer or a landing needs it. It keeps still while a reply streams,
 *  so neither renders again for a token. */
export type ThreadValue = Pick<
  ChatTranscriptState,
  'send' | 'submit' | 'regenerate' | 'continue' | 'update' | 'stop' | 'recovering' | 'running'
> & {
  /** A new chat with nothing in it. */
  landing: boolean;
  /** The chat its messages are stored under. */
  owner: string;
  /** The message the visible branch ends at. */
  tail?: string;
  /** Hands the focus to the composer. */
  focus: () => void;
};

/** The messages on screen, which change with every token. */
export type RowsValue = Pick<ChatTranscriptState, 'messages'> & { rows: ThreadRow[] };

export const PanelContext: Context<PanelValue | null> = createContext<PanelValue | null>(null);
export const ThreadContext: Context<ThreadValue | null> = createContext<ThreadValue | null>(null);
export const RowsContext: Context<RowsValue | null> = createContext<RowsValue | null>(null);
/** Where a host's own row is drawn. */
export const PlaceContext: Context<'menu' | 'history' | null> = createContext<
  'menu' | 'history' | null
>(null);

/** One message, as the host's own actions on it see it. */
export type Spot = {
  message: TMessage;
  conversationId: string;
  isLast: boolean;
  /** The reply is still being written. */
  live: boolean;
};

/** The message whose toolbar the children of `ChatPanelMessages` are drawn in. */
export const SpotContext: Context<Spot | null> = createContext<Spot | null>(null);

/** Reads what an enclosing part provides, and names that part when it is missing. */
export function useWithin<T>(context: Context<T | null>, part: string, within: string): T {
  const value = useContext(context);
  if (value === null) {
    throw new Error(`\`${part}\` must be inside \`${within}\``);
  }
  return value;
}

export const usePanel = (part: string): PanelValue =>
  useWithin(PanelContext, part, 'ChatPanelRoot');

export const useThread = (part: string): ThreadValue =>
  useWithin(ThreadContext, part, 'ChatPanelThread');
