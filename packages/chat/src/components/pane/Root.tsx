import { useEffect, useMemo, useState } from 'react';
import { DndProvider } from 'react-dnd';
import { createInstance } from 'i18next';
import { createStore, Provider } from 'jotai';
import { I18nextProvider } from 'react-i18next';
import { createDragDropManager } from 'dnd-core';
import { HTML5Backend } from 'react-dnd-html5-backend';
import en from '@librechat/chat/locales/en.json' with { type: 'json' };
import fr from '@librechat/chat/locales/fr.json' with { type: 'json' };
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { PortalProvider, ThemeProvider, resolveDeploymentTheme } from '@librechat/client';
import type { ThemeDefinition } from 'librechat-data-provider';
import type { ReactElement, ReactNode } from 'react';
import type { ChatBackend } from '../../core/transport/backend';

export type ChatRootProps = {
  children: ReactNode;
  backend?: Pick<ChatBackend, 'getStartupConfig'>;
  theme?: ThemeDefinition;
};

/** Owns the state, translations, drag surface and portals of one embedded chat. */
export function ChatRoot({ children, theme, backend }: ChatRootProps): ReactElement {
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
        <Scope root={root} resources={resources} theme={theme} backend={backend}>
          {children}
        </Scope>
      )}
    </div>
  );
}

function Scope({
  root,
  resources,
  theme,
  backend,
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
  return (
    <Provider store={resources.store}>
      <QueryClientProvider client={resources.query}>
        <DndProvider manager={manager}>
          <I18nextProvider i18n={resources.i18n}>
            <DeploymentTheme root={root} theme={theme} backend={backend}>
              <PortalProvider container={root}>{children}</PortalProvider>
            </DeploymentTheme>
          </I18nextProvider>
        </DndProvider>
      </QueryClientProvider>
    </Provider>
  );
}

function DeploymentTheme({
  root,
  theme,
  backend,
  children,
}: ChatRootProps & { root: HTMLElement }): ReactElement {
  const override = useMemo(() => resolveDeploymentTheme(theme), [theme]);
  const [loaded, setLoaded] = useState<{ backend: typeof backend; definition?: ThemeDefinition }>();
  useEffect(() => {
    if (!backend || override) return;
    const controller = new AbortController();
    void backend.getStartupConfig(controller.signal).then(
      (config) => {
        if (!controller.signal.aborted) {
          setLoaded({ backend, definition: resolveDeploymentTheme(config?.interface?.theme) });
        }
      },
      () => {
        if (!controller.signal.aborted) setLoaded({ backend });
      },
    );
    return () => controller.abort();
  }, [backend, override]);
  const definition = override ?? (loaded?.backend === backend ? loaded?.definition : undefined);
  return (
    <ThemeProvider target={root} themeDefinition={definition}>
      {children}
    </ThemeProvider>
  );
}
