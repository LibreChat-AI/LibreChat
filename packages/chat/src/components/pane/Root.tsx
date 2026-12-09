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
import { locales } from './locales';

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
      resources: locales,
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

// Query keys must serialize without credentials and distinguish even two backends at the same URL.
const backendIds = new WeakMap<NonNullable<ChatRootProps['backend']>, number>();
let nextBackendId = 0;

function backendId(backend: ChatRootProps['backend']): number | undefined {
  if (!backend) return;
  const existing = backendIds.get(backend);
  if (existing !== undefined) return existing;
  const id = ++nextBackendId;
  backendIds.set(backend, id);
  return id;
}

function DeploymentTheme({
  root,
  theme,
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
    <ThemeProvider target={root} themeDefinition={definition}>
      {children}
    </ThemeProvider>
  );
}
