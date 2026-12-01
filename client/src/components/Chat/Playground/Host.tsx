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
