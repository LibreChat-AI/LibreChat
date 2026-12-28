/** @jest-environment @happy-dom/jest-environment */
import React from 'react';
import axios from 'axios';
import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { request, QueryKeys, LocalStorageKeys, setTokenHeader } from 'librechat-data-provider';
import type { TUser, TLogoutResponse } from 'librechat-data-provider';
import { AuthContextProvider, useAuthContext } from '~/hooks/AuthContext';
import { claimLocalStorage } from '~/utils/localStorage';
import { useDeleteUserMutation } from '../mutations';
import { isLogoutPending } from '~/utils/logout';

const adapter = axios.defaults.adapter;
const account = (id: string): TUser => ({
  id,
  username: id,
  email: `${id}@example.com`,
  name: id,
  avatar: '',
  role: 'USER',
  provider: 'local',
  createdAt: '',
  updatedAt: '',
});

const draft = `${LocalStorageKeys.TEXT_DRAFT}new`;
const messages = [QueryKeys.messages, 'new'];

async function start(operation = 'logout', beforeRequest?: () => void) {
  document.cookie = 'session_hint=1800000000000~:alice; path=/';
  const answer = Promise.withResolvers<TLogoutResponse>();
  let user: TUser;
  axios.defaults.adapter = async (config) => {
    const ok = (data: object) => ({ data, status: 200, statusText: 'OK', headers: {}, config });
    switch (config.url) {
      case '/api/user':
        return ok(user);
      case '/api/roles/USER':
        return ok({ name: 'USER', permissions: {} });
      case '/api/auth/logout':
      case '/api/user/delete':
        return ok(await answer.promise);
      default:
        throw new Error(`Unexpected request to ${config.url}`);
    }
  };
  const client = new QueryClient();
  const { result, unmount } = renderHook(
    () => {
      const auth = useAuthContext();
      const deletion = useDeleteUserMutation({ onSuccess: () => auth.logout() });
      return { auth, deletion };
    },
    {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>
          <RecoilRoot>
            <MemoryRouter>
              <AuthContextProvider authConfig={{ test: true, loginRedirect: '/login' }}>
                {children}
              </AuthContextProvider>
            </MemoryRouter>
          </RecoilRoot>
        </QueryClientProvider>
      ),
    },
  );
  const signIn = async (id: string) => {
    user = account(id);
    await act(async () => result.current.auth.completeAuthentication(id, user));
  };
  await signIn('alice');
  beforeRequest?.();
  await act(async () => {
    if (operation.includes('delete')) {
      result.current.deletion.mutate(undefined);
    } else {
      result.current.auth.logout();
    }
  });
  const finish = (redirect?: string) =>
    act(async () => {
      if (operation.startsWith('failed')) {
        answer.reject(new Error('offline'));
      } else {
        answer.resolve({ message: 'ok', redirect });
      }
    });
  return { client, result, finish, signIn, unmount };
}

afterEach(() => {
  axios.defaults.adapter = adapter;
  setTokenHeader(undefined);
  localStorage.clear();
  request.clearAuthSessionIdentity();
  document.cookie = 'session_hint=; path=/; max-age=0';
  document.cookie = 'provider_sign_in=; path=/; max-age=0';
});

it.each([
  ['logout', 'bob'],
  ['failed logout', 'alice'],
  ['delete', 'bob'],
  ['failed delete', 'bob'],
  ['expired delete', 'bob'],
  ['provider logout', 'alice'],
])(
  'keeps the next sign-in as %s settles for the previous session (%s)',
  async (operation, next) => {
    const { client, finish, signIn } = await start(operation);
    const replace = jest.spyOn(window.location, 'replace').mockImplementation(() => {});
    if (operation === 'expired delete') {
      act(() => {
        window.dispatchEvent(
          new CustomEvent('authRedirectStarted', { detail: { inDocument: true } }),
        );
      });
    }
    await signIn(next);
    client.setQueryData(messages, ['new turn']);
    localStorage.setItem(draft, 'new draft');
    await finish(operation === 'provider logout' ? 'https://idp.example/logout' : undefined);
    expect(request.getAuthSessionIdentity()?.userId).toBe(next);
    expect(client.getQueryData([QueryKeys.user])).toMatchObject({ id: next });
    expect(client.getQueryData(messages)).toEqual(['new turn']);
    expect(localStorage.getItem(draft)).toBe('new draft');
    expect(isLogoutPending()).toBe(false);
    expect(replace).not.toHaveBeenCalled();
  },
);

it.each([
  ['delete', 'bob'],
  ['logout', 'bob'],
  ['failed logout', 'bob'],
  ['failed logout', 'alice'],
  ['logout', 'alice'],
  ['delete', 'alice'],
])('keeps another tab’s draft when %s settles for %s', async (operation, next) => {
  const { finish } = await start(operation);
  document.cookie = `session_hint=1900000000000~:${next}; path=/`;
  claimLocalStorage(next, { signIn: true });
  localStorage.setItem(draft, 'other tab');
  if (operation === 'delete') {
    /** The server removes the hint before the success callback runs. */
    document.cookie = 'session_hint=; path=/; max-age=0';
  }
  await finish();
  expect(localStorage.getItem(draft)).toBe('other tab');
  expect(isLogoutPending()).toBe(false);
});

it('leaves the tab signed out while the logout request has no answer', async () => {
  const { result, finish } = await start();
  try {
    expect(result.current.auth.isAuthenticated).toBe(false);
    expect(isLogoutPending()).toBe(true);
  } finally {
    await finish();
  }
});

it.each(['failed logout', 'logout', 'delete'])(
  'keeps a second provider sign-in by the same person when the old %s finishes',
  async (operation) => {
    const { finish } = await start(operation);
    document.cookie = 'provider_sign_in=second; path=/';
    document.cookie = 'session_hint=1900000000000~:alice; path=/';
    claimLocalStorage('alice');
    localStorage.setItem(draft, 'new draft');
    const replace = jest.spyOn(window.location, 'replace').mockImplementation(() => {});
    await finish('https://idp.example/logout');
    expect(isLogoutPending()).toBe(false);
    expect(localStorage.getItem(draft)).toBe('new draft');
    expect(replace).not.toHaveBeenCalled();
  },
);

it('stays signed out after a failed logout if another tab renewed the same session', async () => {
  const { finish } = await start('failed logout');
  document.cookie = 'session_hint=1900000000000~:alice; path=/';
  claimLocalStorage('alice');
  await finish();
  expect(isLogoutPending()).toBe(true);
});

it('keeps the provider redirect when another tab renews the same session during logout', async () => {
  const { finish } = await start();
  document.cookie = 'session_hint=1900000000000~:alice; path=/';
  claimLocalStorage('alice');
  const replace = jest.spyOn(window.location, 'replace').mockImplementation(() => {});
  await finish('https://idp.example/logout');
  expect(replace).toHaveBeenCalledWith('https://idp.example/logout');
  expect(isLogoutPending()).toBe(false);
});

it('follows the provider redirect for the session that signed out', async () => {
  const { client, finish, unmount } = await start();
  /** The channel link route and login have separate providers on the same page. */
  unmount();
  window.history.replaceState({}, '', '/login');
  renderHook(useAuthContext, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>
        <RecoilRoot>
          <MemoryRouter>
            <AuthContextProvider>{children}</AuthContextProvider>
          </MemoryRouter>
        </RecoilRoot>
      </QueryClientProvider>
    ),
  });
  const replace = jest.spyOn(window.location, 'replace').mockImplementation(() => {});
  const redirect = 'https://idp.example/logout';
  await finish(redirect);
  expect(replace).toHaveBeenCalledWith(redirect);
  expect(isLogoutPending()).toBe(false);
});

it('clears the deleted account’s own settings if the session expires before the answer', async () => {
  const { finish } = await start('delete');
  localStorage.setItem(LocalStorageKeys.LAST_MODEL, 'old choice');
  act(() => {
    window.dispatchEvent(new CustomEvent('authRedirectStarted', { detail: { inDocument: true } }));
  });
  await finish();
  expect(localStorage.getItem(LocalStorageKeys.LAST_MODEL)).toBeNull();
});

it('only signs out the local tab when another account already owns storage', async () => {
  const { finish } = await start('logout', () => {
    localStorage.setItem('librechat-storage-owner', 'bob');
    document.cookie = 'session_hint=1900000000000~:bob; path=/';
  });
  const replace = jest.spyOn(window.location, 'replace').mockImplementation(() => {});
  await finish('https://idp.example/logout');
  expect(replace).not.toHaveBeenCalled();
  expect(isLogoutPending()).toBe(false);
});
