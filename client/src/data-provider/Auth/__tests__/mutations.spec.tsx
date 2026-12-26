import React from 'react';
import { RecoilRoot } from 'recoil';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { queuedMessagesByConvoId } from '@librechat/chat/react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  Constants,
  LocalStorageKeys,
  QueryKeys,
  dataService,
  request,
} from 'librechat-data-provider';
import { readPendingApproval, recordSavedApproval } from '~/utils/draftApproval';
import { useLogoutUserMutation } from '../mutations';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      logout: jest.fn(),
    },
  };
});

describe('useLogoutUserMutation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    request.clearAuthSessionIdentity();
  });

  afterEach(() => {
    request.clearAuthSessionIdentity();
  });

  it.each([
    ['succeeds', () => jest.mocked(dataService.logout).mockResolvedValueOnce({ message: 'ok' })],
    [
      'fails on the server',
      () => jest.mocked(dataService.logout).mockRejectedValueOnce(new Error('500')),
    ],
  ])('clears queries, queued messages, and drafts when logout %s', async (_label, setupMock) => {
    setupMock();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const jotaiStore = createStore();
    queryClient.setQueryData([QueryKeys.messages, Constants.NEW_CONVO], [{ text: 'unsent turn' }]);
    jotaiStore.set(queuedMessagesByConvoId(Constants.NEW_CONVO), [
      { id: 'q-1', text: 'queued', createdAt: 1 },
    ]);
    localStorage.setItem(`${LocalStorageKeys.TEXT_DRAFT}new`, JSON.stringify('draft text'));
    recordSavedApproval(queryClient, 'convo-1', 'fullAccess');

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <JotaiProvider store={jotaiStore}>
          <RecoilRoot>{children}</RecoilRoot>
        </JotaiProvider>
      </QueryClientProvider>
    );

    const { result } = renderHook(() => useLogoutUserMutation(), { wrapper });

    act(() => {
      result.current.mutate(undefined);
    });

    await waitFor(() => expect(result.current.isIdle || result.current.isLoading).toBe(false));

    expect(queryClient.getQueryData([QueryKeys.messages, Constants.NEW_CONVO])).toBeUndefined();
    expect(jotaiStore.get(queuedMessagesByConvoId(Constants.NEW_CONVO))).toEqual([]);
    expect(localStorage.getItem(`${LocalStorageKeys.TEXT_DRAFT}new`)).toBeNull();
    expect(readPendingApproval(queryClient, 'convo-1')).toBeUndefined();
  });

  it('preserves another account storage when signing out from a departing tab', async () => {
    jest.mocked(dataService.logout).mockRejectedValueOnce(new Error('500'));
    request.setAuthSessionIdentity({ id: 'alice-id' });
    localStorage.setItem('librechat-storage-owner', 'bob-id');
    localStorage.setItem(`${LocalStorageKeys.TEXT_DRAFT}new`, JSON.stringify('bob draft'));
    localStorage.setItem(LocalStorageKeys.LAST_MODEL, JSON.stringify({ openAI: 'gpt-bob' }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const jotaiStore = createStore();
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <JotaiProvider store={jotaiStore}>
          <RecoilRoot>{children}</RecoilRoot>
        </JotaiProvider>
      </QueryClientProvider>
    );

    const { result } = renderHook(() => useLogoutUserMutation(), { wrapper });
    act(() => {
      result.current.mutate(undefined);
    });
    await waitFor(() => expect(result.current.isIdle || result.current.isLoading).toBe(false));

    expect(localStorage.getItem(`${LocalStorageKeys.TEXT_DRAFT}new`)).toBe(
      JSON.stringify('bob draft'),
    );
    expect(localStorage.getItem(LocalStorageKeys.LAST_MODEL)).toBe(
      JSON.stringify({ openAI: 'gpt-bob' }),
    );
  });
});
