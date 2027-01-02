import { Provider, createStore } from 'jotai';
import userEvent from '@testing-library/user-event';
import { RecoilRoot, useSetRecoilState } from 'recoil';
import { UpdateLine, UpdateButton, UpdateSignIn } from '..';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Time, QueryKeys, dataService, reportAppRevision } from 'librechat-data-provider';
import type { TUser, TStartupConfig } from 'librechat-data-provider';
import { laterAtom, applyUpdate, reportedLossesAtom } from '../state';
import { startupConfigKey } from '~/data-provider';
import UpdateHost from '~/Providers/UpdateHost';
import store from '~/store';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService } };
});
jest.mock('../state', () => ({ ...jest.requireActual('../state'), applyUpdate: jest.fn() }));

const user = { id: 'user-1', role: 'USER' } as TUser;
const config = { appTitle: 'Northwind', interface: {} } as TStartupConfig;
const session = { set: (_user: TUser | undefined) => {} };

function Session() {
  session.set = useSetRecoilState(store.user);
  return null;
}

function setup({
  signedIn = true,
  loaded = config,
}: { signedIn?: boolean; loaded?: TStartupConfig } = {}) {
  const client = new QueryClient();
  client.setQueryData(startupConfigKey(true), loaded);
  client.setQueryData(startupConfigKey(false), loaded);
  const atoms = createStore();
  const view = render(
    <QueryClientProvider client={client}>
      <RecoilRoot initializeState={({ set }) => set(store.user, signedIn ? user : undefined)}>
        <Provider store={atoms}>
          <Session />
          <UpdateHost>
            <UpdateLine />
            <UpdateButton />
            <UpdateSignIn />
          </UpdateHost>
        </Provider>
      </RecoilRoot>
    </QueryClientProvider>,
  );
  return { atoms, client, view };
}

const answer = (value: string, applied?: boolean) => act(() => reportAppRevision(value, applied));
const wait = (ms: number) => act(async () => void (await jest.advanceTimersByTimeAsync(ms)));
const line = () => screen.queryByTestId('update-line');

describe('the update notice', () => {
  let tag: HTMLMetaElement;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    localStorage.clear();
    tag = document.createElement('meta');
    tag.name = 'app-revision';
    tag.content = 'own';
    document.head.append(tag);
  });

  afterEach(() => {
    tag.remove();
    jest.useRealTimers();
  });

  it('shows after a minute of newer app files, with the name of the deployment', async () => {
    setup();
    answer('new');
    await wait(Time.ONE_MINUTE - 1);
    expect(line()).toBeNull();
    await wait(1);
    expect(line()).toHaveTextContent('Northwind was updated');
    await wait(200);
    expect(screen.getByRole('status')).toHaveTextContent('Northwind was updated');
    fireEvent.click(screen.getAllByRole('button', { name: 'Update' })[0]);
    expect(applyUpdate).toHaveBeenCalledTimes(1);
  });

  it('goes away after a rollback to the files this tab has', async () => {
    setup();
    answer('new');
    await wait(Time.ONE_MINUTE);
    answer('own');
    await wait(Time.ONE_MINUTE);
    expect(line()).toBeNull();
  });

  it('stays away for a day after Later, in every place, and then returns', async () => {
    const { atoms } = setup();
    answer('new');
    await wait(Time.ONE_MINUTE);
    fireEvent.click(screen.getByRole('button', { name: 'Later' }));
    expect(line()).toBeNull();
    expect(screen.queryByTestId('update-button')).toBeNull();
    expect(atoms.get(laterAtom)).toBe(Date.now() + Time.ONE_DAY);
    await wait(Time.ONE_DAY - 1);
    expect(line()).toBeNull();
    await wait(1);
    expect(line()).not.toBeNull();
  });

  it('opens the two choices from the icon by keyboard', async () => {
    jest.useRealTimers();
    jest.useFakeTimers({ advanceTimers: true });
    setup();
    answer('new');
    await wait(Time.ONE_MINUTE);
    const keyboard = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
    act(() => screen.getByTestId('update-button').focus());
    await keyboard.keyboard('{Enter}');
    const dialog = await screen.findByRole('dialog', { name: 'Northwind was updated' });
    expect(dialog).toHaveTextContent('Reload to get the changes. Your draft stays.');
    await keyboard.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('says beside Update what a reload would take', async () => {
    const { atoms } = setup();
    answer('new');
    await wait(Time.ONE_MINUTE);
    expect(line()).not.toHaveTextContent('lost');
    act(() => atoms.set(reportedLossesAtom, new Map([['main', { text: true }]])));
    const warning = 'Your unsent message will be lost. Copy it first.';
    expect(line()).toHaveTextContent(warning);
    const button = screen.getAllByRole('button', { name: 'Update' })[0];
    expect(button).toHaveAccessibleDescription(warning);
    fireEvent.click(screen.getByTestId('update-button'));
    expect(screen.getByRole('dialog')).toHaveTextContent(`Reload to get the changes. ${warning}`);
    expect(screen.getByRole('dialog')).not.toHaveTextContent('Your draft stays');
    act(() => atoms.set(reportedLossesAtom, new Map([['side', { files: true, quotes: true }]])));
    expect(line()).toHaveTextContent('Attached files will be lost. Added quotes will be lost.');
  });

  it('promises nothing about drafts to somebody who does not save them', async () => {
    localStorage.setItem('saveDrafts', 'false');
    setup();
    answer('new');
    await wait(Time.ONE_MINUTE);
    fireEvent.click(screen.getByTestId('update-button'));
    expect(screen.getByRole('dialog')).toHaveTextContent('Reload to get the changes.');
    expect(screen.getByRole('dialog')).not.toHaveTextContent('draft');
  });

  it('is off where the settings turn it off', async () => {
    setup({ loaded: { ...config, interface: { updateNotice: false } } as TStartupConfig });
    answer('new');
    await wait(Time.ONE_MINUTE);
    expect(line()).toBeNull();
  });

  it('is off on a page no server put a code in', async () => {
    tag.remove();
    setup();
    answer('new');
    await wait(Time.ONE_MINUTE);
    expect(line()).toBeNull();
  });

  it('shows for settings that differ, and not for ones that only have another code', async () => {
    const peek = jest.spyOn(dataService, 'peekStartupConfig');
    peek.mockResolvedValueOnce({ data: config, settings: 'two' });
    setup();
    answer('own.one', true);
    answer('own.two');
    await wait(Time.ONE_MINUTE * 3);
    expect(peek).toHaveBeenCalledTimes(1);
    expect(line()).toBeNull();
    peek.mockResolvedValueOnce({ data: { ...config, appTitle: 'New' }, settings: 'three' });
    answer('own.three');
    await wait(Time.ONE_MINUTE * 7);
    expect(line()).not.toBeNull();
  });

  it('goes away when the app loads the model list that made the difference', async () => {
    const { client } = setup();
    const key = [QueryKeys.models, 'openAI'];
    act(() => void client.setQueryData(key, { openAI: ['a'] }));
    jest
      .spyOn(dataService, 'peekStartupConfig')
      .mockResolvedValue({ data: config, settings: 'two' });
    jest
      .spyOn(dataService, 'peekModels')
      .mockResolvedValue({ data: { openAI: ['a', 'b'] }, settings: 'two' });
    answer('own.one', true);
    answer('own.two');
    await wait(Time.ONE_MINUTE * 2);
    expect(line()).not.toBeNull();
    act(() => void client.setQueryData(key, { openAI: ['a', 'b'] }));
    answer('own.two');
    await wait(Time.ONE_MINUTE * 7);
    expect(line()).toBeNull();
  });

  it('compares with the settings that arrived before the user was known, until sign-out', async () => {
    const peek = jest.spyOn(dataService, 'peekStartupConfig');
    peek.mockResolvedValue({ data: { ...config, appTitle: 'New' }, settings: 'two' });
    setup({ signedIn: false });
    answer('own.one', true);
    act(() => session.set(user));
    answer('own.two');
    await wait(Time.ONE_MINUTE * 2);
    expect(line()).not.toBeNull();
    act(() => session.set(undefined));
    expect(line()).toBeNull();
    answer('own.three');
    await wait(Time.TEN_MINUTES);
    expect(peek).toHaveBeenCalledTimes(1);
  });

  it('asks once when somebody returns to the sign-in page, and shows it after signing in', async () => {
    const health = jest.spyOn(dataService, 'healthCheck').mockImplementation(async () => {
      reportAppRevision('new');
      return 'OK';
    });
    setup({ signedIn: false });
    await wait(Time.ONE_MINUTE);
    act(() => void window.dispatchEvent(new Event('focus')));
    expect(health).not.toHaveBeenCalled();
    await wait(Time.TEN_MINUTES);
    act(() => void window.dispatchEvent(new Event('focus')));
    act(() => void window.dispatchEvent(new Event('focus')));
    expect(health).toHaveBeenCalledTimes(1);
    await wait(0);
    expect(screen.getByTestId('update-sign-in')).toHaveTextContent(
      'Northwind was updated.Reload this page',
    );
    act(() => session.set(user));
    expect(line()).not.toBeNull();
  });
});

describe('an update that brings the same page again', () => {
  it('stays quiet for ten minutes', () => {
    const load = (content: string) => {
      const tag = document.createElement('meta');
      tag.name = 'app-revision';
      tag.content = content;
      document.head.append(tag);
      let until = 0;
      jest.isolateModules(() => {
        const state = jest.requireActual<typeof import('../state')>('../state');
        until = createStore().get(state.quietAtom);
        state.rememberUpdate();
      });
      tag.remove();
      return until;
    };
    sessionStorage.clear();
    const now = Date.now();
    expect(load('own')).toBe(0);
    expect(load('own')).toBeGreaterThanOrEqual(now + Time.TEN_MINUTES);
    expect(load('new')).toBe(0);
  });
});
