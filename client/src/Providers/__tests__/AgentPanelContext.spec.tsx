import React from 'react';
import axios from 'axios';
import { Provider } from 'jotai';
import { MemoryRouter } from 'react-router-dom';
import { RecoilRoot, useSetRecoilState } from 'recoil';
import { act, render, waitFor } from '@testing-library/react';
import { SystemRoles, roleDefaults } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TAuthContext } from '~/common';
import { AgentPanelProvider, useAgentPanelContext } from '~/Providers/AgentPanelContext';
import { AuthContext } from '~/hooks/AuthContext';
import store from '~/store';

const session: TAuthContext = {
  user: { id: 'user-1', role: SystemRoles.USER } as TAuthContext['user'],
  token: 'token',
  isAuthenticated: true,
  isAuthReady: true,
  error: undefined,
  login: jest.fn(),
  logout: jest.fn(),
  completeAuthentication: jest.fn(),
  setError: jest.fn(),
  roles: { [SystemRoles.USER]: roleDefaults[SystemRoles.USER] },
};

/* The server, answered at the HTTP client: every hook above it is the app's own. */
const answers: [RegExp, unknown][] = [
  [/\/api\/mcp\/servers$/, { search: { type: 'streamable-http', title: 'Search' } }],
  [/\/api\/mcp\/tools$/, { servers: { search: { name: 'search', icon: '', tools: [] } } }],
  [
    /\/api\/mcp\/connection\/status$/,
    { success: true, connectionStatus: { search: { connectionState: 'connected' } } },
  ],
  [/\/api\/agents\/(tools|actions)$/, []],
];

const serve = async (url: string) => ({
  data: answers.find(([pattern]) => pattern.test(url.split('?')[0]))?.[1] ?? {},
});

afterEach(() => jest.restoreAllMocks());

it('gives the form nothing new to draw when the sidebar folds or opens', async () => {
  jest.spyOn(axios, 'get').mockImplementation(serve);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const drawn = jest.fn();
  let setExpanded: (expanded: boolean) => void = () => undefined;
  let servers = 0;
  const Sidebar = () => {
    setExpanded = useSetRecoilState(store.sidebarExpanded);
    return null;
  };
  const Form = () => {
    servers = useAgentPanelContext().mcpServersMap.size;
    drawn();
    return null;
  };
  render(
    <QueryClientProvider client={client}>
      <AuthContext.Provider value={session}>
        <RecoilRoot initializeState={({ set }) => set(store.sidebarExpanded, true)}>
          <Provider>
            <MemoryRouter>
              <Sidebar />
              <AgentPanelProvider>
                <Form />
              </AgentPanelProvider>
            </MemoryRouter>
          </Provider>
        </RecoilRoot>
      </AuthContext.Provider>
    </QueryClientProvider>,
  );
  await waitFor(() => {
    expect(servers).toBe(1);
    expect(client.isFetching()).toBe(0);
  });
  await act(async () => undefined);
  const before = drawn.mock.calls.length;

  await act(async () => setExpanded(false));
  await act(async () => setExpanded(true));

  expect(drawn).toHaveBeenCalledTimes(before);
});
