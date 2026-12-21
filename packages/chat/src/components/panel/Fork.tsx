import { createContext, useContext, useLayoutEffect, useMemo, useState } from 'react';
import { atom, useAtom } from 'jotai';
import type { Context, ReactElement, ReactNode } from 'react';
import type { ForkConversation, ForkPreferences } from '../../react/messages/host';
import { SpotContext, usePanel, useWithin } from './context';

/** Offers forking for as long as the caller is mounted. */
type Offer = () => () => void;

const OfferContext: Context<Offer | null> = createContext<Offer | null>(null);
const ForkContext: Context<ForkConversation | null> = createContext<ForkConversation | null>(null);

/** Lets the reader branch the chat into a new one, from the menu in any message's toolbar. */
export function ChatPanelFork(): null {
  useWithin(SpotContext, 'ChatPanelFork', 'ChatPanelMessages');
  const offer = useContext(OfferContext);
  useLayoutEffect(() => offer?.(), [offer]);
  return null;
}

/** Gives the rows below it the server's fork, while a `ChatPanelFork` among them asks for it. */
export function ForkProvider({ children }: { children: ReactNode }): ReactElement {
  const { backend, link, refresh } = usePanel('ChatPanelMessages');
  const [offered, setOffered] = useState(false);
  const [offer] = useState((): Offer => {
    let asking = 0;
    return () => {
      asking += 1;
      setOffered(true);
      return () => {
        asking -= 1;
        setOffered(asking > 0);
      };
    };
  });
  const fork = useMemo((): ForkConversation | null => {
    const run = offered ? backend.forkConversation?.bind(backend) : undefined;
    if (!run) {
      return null;
    }
    return (request, { onSuccess, onError }) =>
      void run(request).then(({ conversation }) => {
        refresh();
        if (conversation.conversationId) {
          link.fork(conversation.conversationId, request.conversationId);
        }
        onSuccess();
      }, onError);
  }, [offered, backend, link, refresh]);
  return (
    <OfferContext.Provider value={offer}>
      <ForkContext.Provider value={fork}>{children}</ForkContext.Provider>
    </OfferContext.Provider>
  );
}

export const useFork = (): ForkConversation | null => useContext(ForkContext);

/** The reader's fork choices, kept for as long as the panel is on the page. */
const optionAtom = atom('');
const splitAtom = atom(false);
const rememberAtom = atom(false);

export function useForkChoices(): ForkPreferences {
  const [option, setOption] = useAtom(optionAtom);
  const [splitAtTarget, setSplitAtTarget] = useAtom(splitAtom);
  const [rememberOption, setRememberOption] = useAtom(rememberAtom);
  return {
    option,
    setOption,
    splitAtTarget,
    setSplitAtTarget,
    rememberOption,
    setRememberOption,
  };
}
