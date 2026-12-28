import { useEffect, useMemo, useRef, useState } from 'react';
import { DndProvider } from 'react-dnd';
import { createInstance } from 'i18next';
import { createStore, Provider } from 'jotai';
import { I18nextProvider } from 'react-i18next';
import { createDragDropManager } from 'dnd-core';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { PortalProvider, ThemeProvider, resolveDeploymentTheme } from '@librechat/client';
import type { ThemeDefinition } from 'librechat-data-provider';
import type { ReactElement, ReactNode } from 'react';
import type { ChatBackend } from '../../core/transport/backend';
import { ReplyMemoriesProvider } from '../../react/parts/memory';
import { FilePreviews } from './FilePreviews';
import { useChatInterface } from './config';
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
  useRelease(resources.query);
  return (
    /* Its width is its own: a flex or grid host need not stretch it, and the panel below is a size
       container, which gives a box that fits its content no width at all. */
    <div ref={setRoot} className="librechat bg-surface-primary h-full w-full min-w-0 font-sans">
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

/** Lets go of what the chat read once it is gone. The cache would hold it for five more minutes, on a
 *  timer for each query. It waits for the parts below to stop reading, and for Strict Mode, which
 *  mounts the chat again at once. */
function useRelease(query: QueryClient): void {
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      queueMicrotask(() => {
        if (!mounted.current) query.clear();
      });
    };
  }, [query]);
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
        <ReplyMemoriesProvider>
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
        </ReplyMemoriesProvider>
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
  const ui = useChatInterface(backend, override == null);
  const deployment = useMemo(() => resolveDeploymentTheme(ui?.theme), [ui]);
  const definition = override ?? deployment ?? undefined;
  return (
    <ThemeProvider target={root} themeDefinition={definition} initialTheme={mode}>
      {children}
    </ThemeProvider>
  );
}
