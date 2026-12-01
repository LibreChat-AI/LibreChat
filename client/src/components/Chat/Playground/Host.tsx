import { useMemo, useEffect } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { isAgentsEndpoint } from 'librechat-data-provider';
import { PlaygroundGapProvider, PlaygroundEditingContext } from '@librechat/chat/react';
import type { TMessage } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import { activePlayground, playgroundSession, playgroundEditing } from './state';
import { useChatContext } from '~/Providers';
import { useAuthContext } from '~/hooks/AuthContext';
import { usePlaygroundState } from './usePlayground';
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
  const { conversation } = useChatContext();
  const selection = useMemo(() => {
    if (!active || !conversation?.endpoint) return undefined;
    const model = isAgentsEndpoint(conversation.endpoint)
      ? conversation.agent_id
      : conversation.model;
    return model
      ? { endpoint: conversation.endpoint, model, spec: conversation.spec ?? undefined }
      : undefined;
  }, [active, conversation]);
  const render = useMemo(() => {
    if (!active || active !== conversationId) return undefined;
    return (message: TMessage) =>
      data && message.conversationId === active ? (
        <Gap message={message} conversationId={active} state={data} selection={selection} />
      ) : null;
  }, [active, conversationId, data, selection]);
  return (
    <PlaygroundEditingContext.Provider value={editing && active === conversationId}>
      <PlaygroundGapProvider value={render}>{children}</PlaygroundGapProvider>
    </PlaygroundEditingContext.Provider>
  );
}
