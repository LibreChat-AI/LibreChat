import { createContext, useContext, useEffect, useMemo, ReactNode } from 'react';
import { atom, useAtom } from 'jotai';

export const DEFAULT_PANEL = 'conversations';

/**
 * Held in memory for the life of the document rather than in Web Storage, so every entry
 * (a new visit, a reload, a tab opened from the app or duplicated) starts on chat history,
 * while the sidebar remounting its provider at the mobile breakpoint keeps the selection.
 */
export const activePanelAtom = atom<string>(DEFAULT_PANEL);

/**
 * A section holding unsaved input. The side panel keeps it mounted, hidden, while another section
 * is shown, so coming back finds the input where it was left.
 */
export const retainedPanelAtom = atom<string | null>(null);

/** Whether the sidebar panel a view sits in is on screen; a view outside a panel always is. */
export const PanelShownContext = createContext(true);

export const usePanelShown = () => useContext(PanelShownContext);

interface ActivePanelContextType {
  active: string;
  setActive: (id: string) => void;
}

const ActivePanelContext = createContext<ActivePanelContextType | undefined>(undefined);

export function ActivePanelProvider({ children }: { children: ReactNode }) {
  const [active, setActive] = useAtom(activePanelAtom);

  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        setActive(DEFAULT_PANEL);
      }
    };
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, [setActive]);

  const value = useMemo(() => ({ active, setActive }), [active, setActive]);

  return <ActivePanelContext.Provider value={value}>{children}</ActivePanelContext.Provider>;
}

export function useActivePanel() {
  const context = useContext(ActivePanelContext);
  if (context === undefined) {
    throw new Error('useActivePanel must be used within an ActivePanelProvider');
  }
  return context;
}

/** Returns `active` when it matches a known link, otherwise the first link's id. */
export function resolveActivePanel(active: string, links: { id: string }[]): string {
  if (links.length > 0 && links.some((l) => l.id === active)) {
    return active;
  }
  return links[0]?.id ?? active;
}
