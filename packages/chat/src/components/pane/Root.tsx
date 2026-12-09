import { useMemo, useState } from 'react';
import { DndProvider } from 'react-dnd';
import { createInstance } from 'i18next';
import { createStore, Provider } from 'jotai';
import { I18nextProvider } from 'react-i18next';
import { createDragDropManager } from 'dnd-core';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { PortalProvider, ThemeProvider } from '@librechat/client';
import en from '@librechat/chat/locales/en.json' with { type: 'json' };
import fr from '@librechat/chat/locales/fr.json' with { type: 'json' };
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ThemeDefinition } from 'librechat-data-provider';
import type { ReactElement, ReactNode } from 'react';
import type { ChatLifecycle } from '../../core/lifecycle';
import type { ChatRenderers } from './renderers';
import { ChatLifecycleProvider } from '../../react/lifecycle';
import { MessagePartsHostProvider } from '../../react/host';
import { createRendererHost } from './renderers';

export type ChatRootProps = {
  children: ReactNode;
  lifecycle?: ChatLifecycle;
  /** An optional React Query v4 client. Otherwise this root owns a private cache. */
  queryClient?: QueryClient;
  /** Cards rendered for server tool results and recognized UI resources. */
  renderers?: ChatRenderers;
  theme?: { mode?: 'light' | 'dark' | 'system'; definition?: ThemeDefinition };
};

/** Owns the state, translations, drag surface and portals of one embedded chat. */
export function ChatRoot({
  children,
  theme,
  queryClient,
  renderers,
  lifecycle,
}: ChatRootProps): ReactElement {
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const [resources] = useState(() => {
    const i18n = createInstance();
    void i18n.init({
      initAsync: false,
      lng: typeof navigator === 'undefined' ? 'en' : navigator.language,
      fallbackLng: 'en',
      resources: { en: { translation: en }, fr: { translation: fr } },
    });
    return { i18n, store: createStore(), query: new QueryClient() };
  });
  return (
    <div ref={setRoot} className="librechat bg-surface-primary font-sans">
      {root && (
        <Scope
          root={root}
          resources={resources}
          theme={theme}
          queryClient={queryClient}
          lifecycle={lifecycle}
          renderers={renderers}
        >
          {children}
        </Scope>
      )}
    </div>
  );
}

function Scope({
  root,
  resources,
  queryClient,
  lifecycle,
  renderers,
  theme,
  children,
}: ChatRootProps & {
  root: HTMLElement;
  resources: {
    i18n: ReturnType<typeof createInstance>;
    store: ReturnType<typeof createStore>;
    query: QueryClient;
  };
}): ReactElement {
  const [manager] = useState(() =>
    createDragDropManager(HTML5Backend, root.ownerDocument.defaultView ?? undefined, {
      rootElement: root,
    }),
  );
  const host = useMemo(() => renderers && createRendererHost(renderers), [renderers]);
  return (
    <Provider store={resources.store}>
      <QueryClientProvider client={queryClient ?? resources.query}>
        <DndProvider manager={manager}>
          <I18nextProvider i18n={resources.i18n}>
            <ThemeProvider
              target={root}
              initialTheme={theme?.mode}
              themeDefinition={theme?.definition}
            >
              <PortalProvider container={root}>
                <ChatLifecycleProvider value={lifecycle}>
                  {host ? (
                    <MessagePartsHostProvider host={host}>{children}</MessagePartsHostProvider>
                  ) : (
                    children
                  )}
                </ChatLifecycleProvider>
              </PortalProvider>
            </ThemeProvider>
          </I18nextProvider>
        </DndProvider>
      </QueryClientProvider>
    </Provider>
  );
}
