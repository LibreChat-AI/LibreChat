import { useEffect, useLayoutEffect, useMemo } from 'react';
import { useLocalize } from '@librechat/client';
import { Constants } from 'librechat-data-provider';
import { useQueryClient } from '@tanstack/react-query';
import type { ReactElement, ReactNode } from 'react';
import type { ChatTranscriptState, Route, Watcher } from '../pane/Transcript';
import type { RowsValue, ThreadValue } from './context';
import type { ChatView } from '../pane/controller';
import type { ThreadRow } from '../../core/thread';
import type { ChatTarget } from '../pane/target';
import { RowsContext, ThreadContext, usePanel } from './context';
import { readSpecPreset, useSpecLabel } from '../pane/config';
import useThreadRows from '../../react/messages/rows';
import { RoutedTranscript } from '../pane/Transcript';
import { AgentsProvider } from '../pane/Agents';
import { landed, reported } from '../pane/send';
import { getChatPaneView } from '../pane/view';
import { PaneFrame } from '../pane/ChatPane';

/** Where the transcript sends turns. A choice that is gone sends nothing. Any other target that
 *  cannot be used yet leaves a rerun to the agent that wrote the reply, and the server to answer. */
function routed({ snapshot, picked }: ChatView): ChatTarget | null | undefined {
  if (snapshot.targetStatus === 'ready') {
    return snapshot.target;
  }
  return picked && snapshot.targetStatus === 'unavailable' ? null : undefined;
}

/**
 * The open chat: its saved messages, the reply that is running, the branch the reader is on, and
 * every turn sent in it. `children` are its messages and its composer.
 */
export function ChatPanelThread({ children }: { children: ReactNode }): ReactElement {
  const { backend, sessionKey, link, view, recheck } = usePanel('ChatPanelThread');
  const client = useQueryClient();
  const { key } = view.seat;
  const id = view.seat.id ?? Constants.NEW_CONVO;
  const spec = view.snapshot.target?.spec;
  const name = useSpecLabel(backend, spec);
  /* A chat started here is known to its transcript alone until the server has it. */
  useLayoutEffect(() => link.leave, [link]);
  const route = useMemo(
    (): Route => ({
      target: routed(view),
      picked: view.picked,
      stored: view.stored,
      name: name ?? undefined,
      preset: (wanted) => readSpecPreset(client, backend, wanted),
    }),
    [client, backend, view, name],
  );
  const watcher = useMemo(
    (): Watcher => ({
      report: (phase) => link.report(phase, key),
      start: link.start,
      send: (turn) => link.send(turn, key),
      settle: (result, named) => link.settle(result, key, named),
      follow: link.follow,
      lose: link.lose,
      end: link.end,
      fail: recheck,
    }),
    [link, key, recheck],
  );
  return (
    /* The rest of the panel's height, so the pane's full-height column ends at the bottom. */
    <div className="relative flex min-h-0 flex-1 flex-col">
      <AgentsProvider backend={backend} sessionKey={sessionKey}>
        <RoutedTranscript
          key={key}
          backend={backend}
          sessionKey={sessionKey}
          conversationId={id}
          route={route}
          watcher={watcher}
        >
          {(state) => (
            <Conversation state={state} id={id}>
              {children}
            </Conversation>
          )}
        </RoutedTranscript>
      </AgentsProvider>
    </div>
  );
}

const noRows: ThreadRow[] = [];

/** One conversation and the branch the reader is on, for the parts inside it. */
function Conversation({
  state,
  id,
  children,
}: {
  state: ChatTranscriptState;
  id: string;
  children: ReactNode;
}): ReactElement {
  const localize = useLocalize();
  const { link, view, refresh } = usePanel('ChatPanelThread');
  const { messages, recovering, running, send, submit, regenerate, update, stop } = state;
  const proceed = state.continue;
  const rows = useThreadRows(messages, id) ?? noRows;
  const tail = rows[rows.length - 1]?.message.messageId;
  const owner = messages[0]?.conversationId ?? id;
  const { isLanding: landing } = getChatPaneView({
    conversationId: id,
    isLoading: false,
    hasMessages: rows.length > 0,
  });
  const thread = useMemo(
    (): ThreadValue => ({
      landing,
      owner,
      tail,
      recovering,
      running,
      send,
      submit,
      regenerate,
      continue: proceed,
      update,
      stop,
      focus: link.focus,
    }),
    [
      landing,
      owner,
      tail,
      recovering,
      running,
      send,
      submit,
      regenerate,
      proceed,
      update,
      stop,
      link,
    ],
  );
  const { key } = view.seat;
  const { target } = view.snapshot;
  /** Takes the turns the host sends, at the end of the visible branch as the composer does. */
  useEffect(() => {
    if (!submit) {
      return;
    }
    return link.serve({
      seat: key,
      target,
      async run(text) {
        const result = await submit(text, tail ?? Constants.NO_PARENT);
        if (landed(result)) refresh();
        return reported(result);
      },
    });
  }, [link, submit, key, target, tail, refresh]);
  const shown = useMemo((): RowsValue => ({ messages, rows }), [messages, rows]);
  return (
    <ThreadContext.Provider value={thread}>
      <RowsContext.Provider value={shown}>
        <PaneFrame shrinks isLanding={landing} heading={localize('com_ui_new_chat')}>
          {children}
        </PaneFrame>
      </RowsContext.Provider>
    </ThreadContext.Provider>
  );
}
