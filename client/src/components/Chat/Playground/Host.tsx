import { useRef, useMemo, useEffect } from 'react';
import { v4 as uuid } from 'uuid';
import { useStore, useAtomValue, useSetAtom } from 'jotai';
import { isAgentsEndpoint } from 'librechat-data-provider';
import { PlaygroundGapProvider, PlaygroundEditingContext } from '@librechat/chat/react';
import type { TMessage } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import {
  activePlayground,
  playgroundSession,
  playgroundEditing,
  playgroundSaving,
  reanchor,
} from './state';
import { siblingIdxFamily } from '~/components/Chat/Messages/Thread/state';
import { useAuthContext } from '~/hooks/AuthContext';
import { usePlaygroundState } from './usePlayground';
import { useCachedMessages } from '~/data-provider';
import { useChatContext } from '~/Providers';
import Orphan from './Orphan';
import Gap from './Gap';

export default function Host({
  conversationId,
  children,
}: {
  conversationId?: string;
  children: ReactNode;
}) {
  const { user } = useAuthContext();
  const clear = useSetAtom(playgroundSession);
  useEffect(
    () => () => {
      clear((session) => (session?.conversationId === conversationId ? null : session));
    },
    [conversationId, user?.id, clear],
  );
  const active = useAtomValue(activePlayground);
  const editing = useAtomValue(playgroundEditing);
  const { data } = usePlaygroundState(conversationId, active === conversationId);
  const { data: messages } = useCachedMessages(conversationId ?? '');
  const store = useStore();
  const seen = useRef(messages);
  const previous = useRef(messages);
  const saving = useAtomValue(playgroundSaving);
  const revision = data?.revision;
  useEffect(() => {
    if (!messages) return;
    if (seen.current !== messages) {
      previous.current = seen.current;
      seen.current = messages;
    }
    clear((session) => {
      const editor = session?.editor;
      if (!session || session.conversationId !== conversationId || !editor || session.saving) {
        return session;
      }
      const anchor = reanchor(
        editor,
        previous.current ?? [],
        messages,
        store.get(siblingIdxFamily(editor.id)),
      );
      const moved = anchor
        ? { id: anchor.messageId, parent: anchor.parentMessageId, detached: true }
        : undefined;
      /** The removal changed the history, so the draft saves against the current revision. */
      const current =
        (moved || editor.detached) && revision !== undefined && revision !== editor.revision
          ? { revision, requestId: uuid() }
          : undefined;
      return moved || current
        ? { ...session, editor: { ...editor, ...moved, ...current } }
        : session;
    });
  }, [messages, revision, saving, conversationId, clear, store]);
  const { conversation } = useChatContext();
  const { endpoint, agent_id, model, spec } = conversation ?? {};
  const selected = isAgentsEndpoint(endpoint) ? agent_id : model;
  const selection = useMemo(
    () =>
      active && endpoint && selected
        ? { endpoint, model: selected, spec: spec ?? undefined }
        : undefined,
    [active, endpoint, selected, spec],
  );
  const render = useMemo(() => {
    if (!active || active !== conversationId) return undefined;
    return (message: TMessage) =>
      data && conversation && message.conversationId === active ? (
        <Gap
          message={message}
          conversation={conversation}
          conversationId={active}
          state={data}
          selection={selection}
        />
      ) : null;
  }, [active, conversationId, conversation, data, selection]);
  return (
    <PlaygroundEditingContext.Provider value={editing && active === conversationId}>
      <PlaygroundGapProvider value={render}>
        {active === conversationId && messages?.length === 0 && (
          <Orphan conversationId={conversationId} />
        )}
        {children}
      </PlaygroundGapProvider>
    </PlaygroundEditingContext.Provider>
  );
}
