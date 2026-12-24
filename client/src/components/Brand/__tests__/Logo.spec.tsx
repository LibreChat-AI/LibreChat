import { Provider } from 'jotai';
import { MemoryRouter } from 'react-router-dom';
import { dataService } from 'librechat-data-provider';
import { RecoilRoot, useSetRecoilState } from 'recoil';
import { act, render, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TStartupConfig, TUser } from 'librechat-data-provider';
import { useLoginUserMutation, useLogoutUserMutation } from '~/data-provider/Auth/mutations';
import store from '~/store';
import Logo from '../Logo';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      login: jest.fn(),
      logout: jest.fn(),
      getStartupConfig: jest.fn(),
    },
  };
});

/** How late React runs the work it schedules for later; a loaded machine stretches it. */
const mockReact = { lag: 0 };
jest.mock('scheduler', () => {
  const actual = jest.requireActual('scheduler');
  return {
    ...actual,
    unstable_scheduleCallback: (priority: number, task: () => void) =>
      actual.unstable_scheduleCallback(priority, task, { delay: mockReact.lag }),
  };
});

const user: TUser = {
  id: 'user-1',
  username: 'ada',
  email: 'ada@example.com',
  name: 'Ada',
  avatar: '',
  role: 'USER',
  provider: 'local',
  createdAt: '',
  updatedAt: '',
};

const branded = (url: string) =>
  ({ appTitle: 'Northwind', interface: { logo: { url } } }) as TStartupConfig;

/** The real login and logout mutations, then the state the auth context sets after each. */
const session = { login: () => {}, logout: () => {} };
function Session() {
  const setUser = useSetRecoilState(store.user);
  const setQueriesEnabled = useSetRecoilState(store.queriesEnabled);
  const enter = (next: TUser | undefined) => {
    setUser(next);
    setQueriesEnabled(true);
  };
  const login = useLoginUserMutation({ onSuccess: () => enter(user) });
  const logout = useLogoutUserMutation({ onSuccess: () => enter(undefined) });
  session.login = () => login.mutate({ email: user.email, password: 'test' });
  session.logout = () => logout.mutate(undefined);
  return null;
}

describe('Logo while the config loads again', () => {
  afterEach(() => {
    delete window.__LIBRECHAT_CONFIG__;
    mockReact.lag = 0;
  });

  it.each([0, 5, 50])(
    'keeps the resolved logo through signing in and out instead of the one the shell carries, with React %i ms late',
    async (lag) => {
      mockReact.lag = lag;
      window.__LIBRECHAT_CONFIG__ = { logoUrl: '/brand/shell.svg' };
      const answers: Array<(config: TStartupConfig) => void> = [];
      jest
        .mocked(dataService.getStartupConfig)
        .mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
      jest.mocked(dataService.login).mockResolvedValue({ token: 'token', user });
      jest.mocked(dataService.logout).mockResolvedValue({ message: 'ok' });
      const { container } = render(
        <QueryClientProvider client={new QueryClient()}>
          <RecoilRoot>
            <Provider>
              <MemoryRouter>
                <Session />
                <Logo />
              </MemoryRouter>
            </Provider>
          </RecoilRoot>
        </QueryClientProvider>,
      );
      const seen: Array<string | null | undefined> = [];
      const source = () => container.querySelector('img')?.getAttribute('src');
      const observer = new MutationObserver(() => seen.push(source()));
      expect(source()).toBe('/brand/shell.svg');

      await act(async () => answers[0](branded('/brand/tenant.svg')));
      await waitFor(() => expect(source()).toBe('/brand/tenant.svg'));
      observer.observe(container, { attributes: true, childList: true, subtree: true });

      act(() => session.login());
      await waitFor(() => expect(answers).toHaveLength(2));
      expect(source()).toBe('/brand/tenant.svg');
      await act(async () => answers[1](branded('/brand/member.svg')));
      await waitFor(() => expect(source()).toBe('/brand/member.svg'));

      act(() => session.logout());
      await waitFor(() => expect(answers).toHaveLength(3));
      expect(source()).toBe('/brand/member.svg');
      await act(async () => answers[2](branded('/brand/tenant.svg')));
      await waitFor(() => expect(source()).toBe('/brand/tenant.svg'));
      observer.disconnect();
      expect(seen).not.toContain('/brand/shell.svg');
    },
  );
});
