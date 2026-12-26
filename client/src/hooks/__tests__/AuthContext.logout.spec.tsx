/**
 * @jest-environment @happy-dom/jest-environment
 */
import React from 'react';
import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { render, act } from '@testing-library/react';
import axios, { AxiosError, AxiosHeaders } from 'axios';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { getTokenHeader, setTokenHeader } from 'librechat-data-provider';
import type { AxiosAdapter, InternalAxiosRequestConfig } from 'axios';
import type { TUser } from 'librechat-data-provider';
import type { TAuthContext } from '~/common';
import { AuthContextProvider, useAuthContext } from '../AuthContext';

let mockLogoutOnSuccess: ((data: { message: string; redirect?: string }) => void) | undefined;

jest.mock('~/data-provider', () => ({
  useLoginUserMutation: jest.fn(() => ({ mutate: jest.fn() })),
  useLogoutUserMutation: jest.fn(
    (options: { onSuccess: (data: { message: string; redirect?: string }) => void }) => {
      mockLogoutOnSuccess = options.onSuccess;
      return { mutate: jest.fn() };
    },
  ),
  useRefreshTokenMutation: jest.fn(() => ({ mutate: jest.fn() })),
  useGetUserQuery: jest.fn(() => ({ data: undefined, isError: false, error: null })),
  useGetRole: jest.fn(() => ({ data: null })),
  endPullRequestSession: jest.fn(),
  clearTitleGenerationState: jest.fn(),
  setPullRequestSessionOwner: jest.fn(),
  useListRoles: jest.fn(() => ({ data: undefined })),
}));

let context: TAuthContext | undefined;

function Consumer() {
  context = useAuthContext();
  return null;
}

/** Answers every request 401, as the server does once the session has ended. */
const unauthorized: AxiosAdapter = (config: InternalAxiosRequestConfig) =>
  Promise.reject(
    new AxiosError('Unauthorized', AxiosError.ERR_BAD_REQUEST, config, undefined, {
      status: 401,
      statusText: 'Unauthorized',
      data: {},
      headers: new AxiosHeaders(),
      config,
    }),
  );

describe('AuthContextProvider: requests sent between an in-app logout and the sign-out', () => {
  const originalAdapter = axios.defaults.adapter;
  let adapter: jest.Mock<ReturnType<AxiosAdapter>, Parameters<AxiosAdapter>>;
  let redirects: Event[];
  const captureRedirect = (event: Event) => redirects.push(event);

  beforeEach(() => {
    jest.useFakeTimers();
    adapter = jest.fn(unauthorized);
    axios.defaults.adapter = adapter;
    redirects = [];
    window.addEventListener('authRedirectStarted', captureRedirect);
    window.history.replaceState({}, '', '/c/some-chat');
  });

  afterEach(() => {
    act(() => {
      jest.runOnlyPendingTimers();
    });
    jest.useRealTimers();
    window.removeEventListener('authRedirectStarted', captureRedirect);
    axios.defaults.adapter = originalAdapter;
    setTokenHeader(undefined);
    window.history.replaceState({}, '', '/');
  });

  it('sends them without a bearer, so a 401 neither refreshes nor reloads into login', async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <RecoilRoot>
          <MemoryRouter>
            <AuthContextProvider authConfig={{ loginRedirect: '/login', test: true }}>
              <Consumer />
            </AuthContextProvider>
          </MemoryRouter>
        </RecoilRoot>
      </QueryClientProvider>,
    );
    act(() => {
      context?.completeAuthentication('ended-session', { id: 'user-1' } as TUser);
    });
    expect(getTokenHeader()).toBe('Bearer ended-session');

    act(() => {
      mockLogoutOnSuccess?.({ message: 'Logout successful' });
    });

    expect(getTokenHeader()).toBeUndefined();
    await expect(axios.get('/api/convos')).rejects.toMatchObject({
      response: { status: 401 },
    });
    expect(adapter).toHaveBeenCalledTimes(1);
    expect(adapter.mock.calls[0][0].url).toBe('/api/convos');
    expect(redirects).toHaveLength(0);
  });
});
