import React from 'react';
import { createStore, Provider } from 'jotai';
import userEvent from '@testing-library/user-event';
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { playgroundSession } from './state';
import Bar from './Bar';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));
jest.mock('~/Providers', () => ({
  useLiveAnnouncer: () => ({ announcePolite: jest.fn() }),
}));
jest.mock('react-router-dom', () => ({
  useBeforeUnload: jest.fn(),
}));
jest.mock('~/components/Workspace/Page/guard', () => ({
  LeaveHistoryGuard: () => null,
  useRegisterRouterBlocker: jest.fn(),
}));

let fetchState: (id: string) => Promise<{ reason?: string }>;
jest.mock('./usePlayground', () => ({
  playgroundReason: (reason: string) => `reason:${reason}`,
  usePlaygroundState: (conversationId: string | null | undefined, open: boolean) =>
    useQuery({
      queryKey: ['playground-state', conversationId],
      queryFn: () => fetchState(conversationId ?? ''),
      enabled: open && Boolean(conversationId),
      retry: false,
    }),
}));

function renderBar(conversationId: string) {
  const jotaiStore = createStore();
  jotaiStore.set(playgroundSession, {
    conversationId,
    saving: false,
  });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
    logger: { log: () => undefined, warn: () => undefined, error: () => undefined },
  });
  const view = render(
    <Provider store={jotaiStore}>
      <QueryClientProvider client={queryClient}>
        <Bar conversationId={conversationId} />
      </QueryClientProvider>
    </Provider>,
  );
  return { ...view, jotaiStore, queryClient };
}

describe('Playground Bar', () => {
  it('shows inline ErrorCard on load error, shows refresh hint after failed retry, recovers, and omits Retry on 403', async () => {
    let calls = 0;
    fetchState = async (id) => {
      if (id === 'convo-403') {
        throw Object.assign(new Error('forbidden'), { status: 403 });
      }
      calls += 1;
      if (calls <= 2) {
        throw new Error('500');
      }
      return { reason: 'conversation_busy' };
    };

    const { rerender, jotaiStore, queryClient } = renderBar('convo-1');
    const retry = await screen.findByRole('button', { name: 'com_ui_retry' });
    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_playground_load_error');

    retry.focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('Try refreshing the page'),
    );
    const retryAgain = await screen.findByRole('button', { name: 'com_ui_retry' });
    expect(retryAgain).toHaveFocus();

    await userEvent.keyboard('{Enter}');
    expect(await screen.findByText('reason:conversation_busy')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    act(() => {
      jotaiStore.set(playgroundSession, {
        conversationId: 'convo-403',
        saving: false,
      });
    });
    rerender(
      <Provider store={jotaiStore}>
        <QueryClientProvider client={queryClient}>
          <Bar conversationId="convo-403" />
        </QueryClientProvider>
      </Provider>,
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_playground_load_error');
    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
  });
});
