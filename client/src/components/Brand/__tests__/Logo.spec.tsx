import { RecoilRoot, useSetRecoilState } from 'recoil';
import { act, render, waitFor } from '@testing-library/react';
import { QueryKeys, dataService } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TStartupConfig, TUser } from 'librechat-data-provider';
import type { SetterOrUpdater } from 'recoil';
import store from '~/store';
import Logo from '../Logo';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService, getStartupConfig: jest.fn() } };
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

describe('Logo while the config loads again', () => {
  afterEach(() => {
    delete window.__LIBRECHAT_CONFIG__;
    jest.restoreAllMocks();
  });

  it('keeps the resolved logo through signing in and out instead of the one the shell carries', async () => {
    window.__LIBRECHAT_CONFIG__ = { logoUrl: '/brand/shell.svg' };
    const answers: Array<(config: TStartupConfig) => void> = [];
    jest
      .spyOn(dataService, 'getStartupConfig')
      .mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    let setUser: SetterOrUpdater<TUser | undefined> = () => undefined;
    const Session = () => {
      setUser = useSetRecoilState(store.user);
      return null;
    };
    const client = new QueryClient();
    const { container } = render(
      <QueryClientProvider client={client}>
        <RecoilRoot>
          <Session />
          <Logo />
        </RecoilRoot>
      </QueryClientProvider>,
    );
    const source = () => container.querySelector('img')?.getAttribute('src');
    expect(source()).toBe('/brand/shell.svg');

    await act(async () => answers[0](branded('/brand/tenant.svg')));
    await waitFor(() => expect(source()).toBe('/brand/tenant.svg'));

    act(() => setUser(user));
    await waitFor(() => expect(answers).toHaveLength(2));
    expect(source()).toBe('/brand/tenant.svg');

    await act(async () => answers[1](branded('/brand/member.svg')));
    await waitFor(() => expect(source()).toBe('/brand/member.svg'));

    client.removeQueries([QueryKeys.startupConfig, false]);
    act(() => setUser(undefined));
    await waitFor(() => expect(answers).toHaveLength(3));
    expect(source()).toBe('/brand/member.svg');
  });
});
