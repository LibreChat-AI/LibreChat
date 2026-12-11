import { useEffect } from 'react';
import { RecoilRoot } from 'recoil';
import { DndProvider } from 'react-dnd';
import { RouterProvider } from 'react-router-dom';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { LazyImportProvider, ProtectedImageContext } from '@librechat/chat/react';
import { createChatBackend } from '@librechat/chat';
import { apiBaseUrl, getTokenHeader } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider, QueryCache, MutationCache } from '@tanstack/react-query';
import {
  IconMotion,
  Toast,
  ToastViewport,
  ToastProvider,
  useInputModality,
} from '@librechat/client';
import { FilesHostProvider, appFilesHost } from '~/Providers/FilesHostContext';
import Direction, { ToastSwipeProvider } from '~/Providers/Direction';
import { ScreenshotProvider, useApiErrorBoundary } from './hooks';
import WakeLockManager from '~/components/System/WakeLockManager';
import QueryDevtoolsGate from '~/components/QueryDevtoolsGate';
import LanguageSync from '~/components/System/LanguageSync';
import DeploymentTheme from '~/Providers/DeploymentTheme';
import UiScaleSync from '~/components/System/UiScaleSync';
import { importWithRecovery } from '~/lib/assets/lazy';
import { initializeFontSize } from '~/store/fontSize';
import { reopenTermsOnRefusal } from '~/utils/terms';
import { LiveAnnouncer } from '~/a11y';
import { router } from './routes';
import '~/Providers/MessagePartsHostContext';
import '~/Providers/SubagentsHostContext';

const backend = createChatBackend({
  baseUrl: apiBaseUrl(),
  headers: () => {
    const token = getTokenHeader();
    return token ? { Authorization: token } : {};
  },
});

const App = () => {
  const { setError } = useApiErrorBoundary();
  useInputModality();

  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        // Always attempt network requests, even when navigator.onLine is false
        // This is needed because localhost is reachable without WiFi
        networkMode: 'always',
      },
      mutations: {
        networkMode: 'always',
      },
    },
    queryCache: new QueryCache({
      onError: (error) => {
        if (error?.response?.status === 401) {
          setError(error);
        }
      },
    }),
    mutationCache: new MutationCache({
      onError: (error) => {
        reopenTermsOnRefusal(queryClient, error?.response?.data);
      },
    }),
  });

  useEffect(() => {
    initializeFontSize();
  }, []);

  return (
    <QueryClientProvider client={queryClient}>
      <RecoilRoot>
        <IconMotion />
        <LanguageSync>
          <UiScaleSync />
          <Direction>
            <LiveAnnouncer>
              <DeploymentTheme>
                <ToastSwipeProvider>
                  <ToastProvider>
                    <DndProvider backend={HTML5Backend}>
                      {/* Location updates commit in the caller's own task instead
                      of React's transition lane. A transition keeps the
                      OUTGOING route painted until the incoming one finishes
                      rendering, so switching conversations left the previous
                      transcript on screen under the new URL for as long as the
                      next thread took to render.

                      Set here rather than per navigation because the property
                      is route-shaped, not caller-shaped: fourteen call sites
                      across components, chat hooks and SSE handlers navigate
                      into `/c/*`, and an opt-out passed at each one is a list
                      that silently rots as call sites are added. Nothing in the
                      app reads route data through router loaders or renders
                      pending UI from `useNavigation`, so the transition buys no
                      interstitial on any route — it only defers the commit. And
                      conversation state still lives in Recoil, whose
                      transition-safe reads are gated behind
                      `_TRANSITION_SUPPORT_UNSTABLE` hooks this app does not use.
                      Worth revisiting once that state has moved to Jotai. */}
                      <LazyImportProvider value={importWithRecovery}>
                        <ProtectedImageContext.Provider value={backend.downloadImage ?? null}>
                          <FilesHostProvider host={appFilesHost}>
                            <RouterProvider router={router} useTransitions={false} />
                          </FilesHostProvider>
                        </ProtectedImageContext.Provider>
                      </LazyImportProvider>
                      <WakeLockManager />
                      <QueryDevtoolsGate />
                      <Toast />
                      <ToastViewport />
                    </DndProvider>
                  </ToastProvider>
                </ToastSwipeProvider>
              </DeploymentTheme>
            </LiveAnnouncer>
          </Direction>
        </LanguageSync>
      </RecoilRoot>
    </QueryClientProvider>
  );
};

export default () => (
  <ScreenshotProvider>
    <App />
  </ScreenshotProvider>
);
