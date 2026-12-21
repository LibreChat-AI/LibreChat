import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { dataService, QueryKeys, SystemRoles } from 'librechat-data-provider';
import type { TRole } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { TAuthContext } from '~/common';
import { AuthContext } from '~/hooks/AuthContext';
import { useGetRole } from '~/data-provider';
import useChatRoles from '../useChatRoles';

jest.mock('librechat-data-provider', () => {
  const actual =
    jest.requireActual<typeof import('librechat-data-provider')>('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService } };
});

const CUSTOM = 'analyst';

/** Requests the roles as the app's provider does, and hands them down through its context. */
function Provider({ own, children }: { own: string; children: ReactNode }) {
  const base = useGetRole(SystemRoles.USER).data;
  const mine = useGetRole(own).data;
  const value = {
    isAuthenticated: true,
    user: { id: 'user-1', role: own },
    roles: { [SystemRoles.USER]: base, [own]: mine },
  } as unknown as TAuthContext;
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

function setup(own: string, broken: Set<string>) {
  const getRole = jest
    .spyOn(dataService, 'getRole')
    .mockImplementation(async (name) =>
      broken.has(name)
        ? Promise.reject(new Error('unavailable'))
        : ({ name, permissions: {} } as TRole),
    );
  const client = new QueryClient();
  const hook = renderHook(() => useChatRoles(), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>
        <Provider own={own}>{children}</Provider>
      </QueryClientProvider>
    ),
  });
  return { ...hook, client, getRole };
}

beforeEach(() => {
  jest.restoreAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

it('is loaded once the default role and the own role are, with one request each', async () => {
  const { result, getRole } = setup(CUSTOM, new Set());
  expect(result.current).toMatchObject({ loaded: false, failed: false });
  await waitFor(() => expect(result.current.loaded).toBe(true));
  expect(result.current.failed).toBe(false);
  expect(getRole.mock.calls.map(([name]) => name).sort()).toEqual([SystemRoles.USER, CUSTOM]);
});

it.each([
  ['the only role', SystemRoles.USER, SystemRoles.USER],
  ['the default role', CUSTOM, SystemRoles.USER],
  ['the own role', CUSTOM, CUSTOM],
])('asks again only for %s when that failed', async (_which, own, name) => {
  const broken = new Set<string>([name]);
  const { result, client, getRole } = setup(own, broken);
  await waitFor(() => expect(result.current).toMatchObject({ loaded: false, failed: true }));
  await waitFor(() => expect(client.isFetching([QueryKeys.roles])).toBe(0));

  getRole.mockClear();
  broken.clear();
  act(() => result.current.retry());
  await waitFor(() => expect(result.current.loaded).toBe(true));
  expect(getRole.mock.calls).toEqual([[name]]);
});
