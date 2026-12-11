import { useMemo, useState } from 'react';
import { DndProvider } from 'react-dnd';
import { createInstance } from 'i18next';
import { createStore, Provider } from 'jotai';
import { I18nextProvider } from 'react-i18next';
import { createDragDropManager } from 'dnd-core';
import { QueryKeys } from 'librechat-data-provider';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { PortalProvider, ThemeProvider, resolveDeploymentTheme } from '@librechat/client';
import type { ThemeDefinition } from 'librechat-data-provider';
import type { ReactElement, ReactNode } from 'react';
import type { ChatBackend } from '../../core/transport/backend';
import { FilePreviews } from './FilePreviews';
import { backendId } from './backend';
import { Results } from './Results';
import { locales } from './locales';

export type ChatRootProps = {
  children: ReactNode;
  backend?: Pick<ChatBackend, 'getStartupConfig' | 'getToolCallPart' | 'getFilePreview'>;
  /** Non-secret account or tenant session key. Change it when identity changes. */
  sessionKey?: string;
  theme?: ThemeDefinition;
  /** The mode the chat draws in: `system` follows the OS; `light` and `dark` hold regardless. */
  mode?: ChatMode;
};

export type ChatMode = 'light' | 'dark' | 'system';

/** Owns the state, translations, drag surface and portals of one embedded chat. */
export function ChatRoot({
  children,
  theme,
  mode,
  backend,
  sessionKey,
}: ChatRootProps): ReactElement {
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const [resources] = useState(() => {
    const i18n = createInstance();
    void i18n.init({
      initAsync: false,
      lng: typeof navigator === 'undefined' ? 'en' : navigator.language,
      fallbackLng: 'en',
      resources: locales,
    });
    return { i18n, store: createStore(), query: new QueryClient() };
  });
  return (
    <div ref={setRoot} className="librechat bg-surface-primary h-full font-sans">
      {root && (
        <Scope
          root={root}
          resources={resources}
          theme={theme}
          mode={mode}
          backend={backend}
          sessionKey={sessionKey}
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
  theme,
  mode,
  backend,
  sessionKey,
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
            <DeploymentTheme root={root} theme={theme} mode={mode} backend={backend}>
              <PortalProvider container={root}>
                <Results backend={backend} sessionKey={sessionKey}>
                  <FilePreviews backend={backend} sessionKey={sessionKey}>
                    {children}
                  </FilePreviews>
                </Results>
              </PortalProvider>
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
  mode = 'system',
  backend,
  children,
}: ChatRootProps & { root: HTMLElement }): ReactElement {
  const override = useMemo(() => resolveDeploymentTheme(theme), [theme]);
  const { data: deployment } = useQuery({
    queryKey: [QueryKeys.chatDeploymentTheme, backendId(backend)],
    enabled: backend != null && override == null,
    staleTime: Infinity,
    queryFn: async ({ signal }) => {
      if (!backend) return null;
      const config = await backend.getStartupConfig(signal);
      return resolveDeploymentTheme(config?.interface?.theme) ?? null;
    },
  });
  const definition = override ?? deployment ?? undefined;
  return (
    <ThemeProvider target={root} themeDefinition={definition} initialTheme={mode}>
      {children}
    </ThemeProvider>
  );
}
