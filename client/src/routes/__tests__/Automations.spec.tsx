import { RecoilRoot } from 'recoil';
import { dataService } from 'librechat-data-provider';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import type { TStartupConfig } from 'librechat-data-provider';
import { eventConnectionsDialogAtom } from '~/components/Events/state';
import { startupConfigKey } from '~/data-provider/Endpoints/queries';
import { settingsOpenAtom } from '~/components/Nav/Settings';
import Automations, { EventsRedirect } from '../Automations';
import store from '~/store';

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    getStartupConfig: jest.fn(),
  },
}));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: jest.requireActual('~/data-provider/Endpoints/queries').useGetStartupConfig,
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  usePageTitle: jest.fn(),
}));
jest.mock('~/hooks/Nav/useDrawerViewport', () => () => false);
jest.mock('~/components/Chat/Menus/OpenSidebar', () => () => null);

jest.mock('~/components/Automations/Activity', () => ({
  __esModule: true,
  default: () => <div data-testid="activity-view" />,
}));

jest.mock('~/components/Automations/Schedule', () => ({
  __esModule: true,
  default: ({ id }: { id: string }) => <div data-testid="schedule-view">{id}</div>,
}));

jest.mock('~/components/Automations/Event', () => ({
  __esModule: true,
  default: ({ id, provider }: { id: string; provider?: string | null }) => (
    <div data-testid="event-view">{provider ? `${id}:${provider}` : id}</div>
  ),
}));

function LocationEcho() {
  const location = useLocation();
  return <div data-testid="location">{`${location.pathname}${location.search}`}</div>;
}

type Config = Pick<TStartupConfig, 'appTitle' | 'automationsUnavailable' | 'agentEventsEnabled'>;

const legacy = { appTitle: 'LibreChat' };
const clustered: Config = { ...legacy, automationsUnavailable: 'clustered' };
const configKey = startupConfigKey(true);

function renderRoute(initial: string, { config = legacy, pending = false } = {}) {
  const atoms = createStore();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
    logger: { log: console.log, warn: console.warn, error: () => {} },
  });
  // The public config must not make the authenticated route ready.
  client.setQueryData(startupConfigKey(false), legacy);
  const deferred = Promise.withResolvers<Config>();
  if (pending) {
    void client.fetchQuery(configKey, () => deferred.promise).catch(() => {});
  } else {
    client.setQueryData(configKey, config);
  }
  const result = render(
    <QueryClientProvider client={client}>
      <RecoilRoot
        initializeState={({ set }) => {
          set(store.queriesEnabled, true);
          set(store.user, {
            id: 'user',
            username: 'user',
            email: 'user@example.test',
            name: 'User',
            avatar: '',
            role: 'USER',
            provider: 'local',
            createdAt: '',
            updatedAt: '',
          });
        }}
      >
        <JotaiProvider store={atoms}>
          <MemoryRouter initialEntries={[initial]}>
            <LocationEcho />
            <Routes>
              <Route path="/workspace/automations/activity" element={<Automations />} />
              <Route path="/events" element={<EventsRedirect />} />
            </Routes>
          </MemoryRouter>
        </JotaiProvider>
      </RecoilRoot>
    </QueryClientProvider>,
  );
  return { ...result, store: atoms, client, ...deferred };
}

function expectWaiting(atoms: ReturnType<typeof createStore>, search: string) {
  expect(screen.getByTestId('location').textContent).toBe(
    `/workspace/automations/activity${search}`,
  );
  expect(screen.queryByTestId('activity-view')).not.toBeInTheDocument();
  expect(screen.queryByTestId('schedule-view')).not.toBeInTheDocument();
  expect(screen.queryByTestId('event-view')).not.toBeInTheDocument();
  expect(atoms.get(settingsOpenAtom)).toBe(false);
  expect(atoms.get(eventConnectionsDialogAtom)).toBeNull();
}

describe('Automations route and redirects', () => {
  it.each([
    '/workspace/automations/activity',
    '/workspace/automations/activity?schedule=new',
    '/workspace/automations/activity?subscription=new',
    '/events?tab=connections',
  ])(
    'shows the clustered notice without opening Activity, an editor, or Settings for %s',
    (url) => {
      const { store } = renderRoute(url, { config: clustered });
      expect(screen.getByText('com_ui_automations_unavailable_clustered')).toBeInTheDocument();
      expect(screen.queryByTestId('activity-view')).not.toBeInTheDocument();
      expect(screen.queryByTestId('schedule-view')).not.toBeInTheDocument();
      expect(screen.queryByTestId('event-view')).not.toBeInTheDocument();
      expect(store.get(settingsOpenAtom)).toBe(false);
    },
  );
  it.each(['/events', '/workspace/automations/activity'])(
    'keeps the cold %s connections link inert when clustered config arrives',
    async (path) => {
      const { store, resolve } = renderRoute(`${path}?tab=connections`, { pending: true });
      expectWaiting(store, '?tab=connections');
      expect(screen.getByRole('status')).toHaveTextContent('com_ui_loading');

      resolve(clustered);
      expect(await screen.findByText('com_ui_automations_unavailable_clustered')).toBeVisible();
      expectWaiting(store, '?tab=connections');
    },
  );

  it('honors a cold connections link after a legacy response without the capability field', async () => {
    const { store, resolve } = renderRoute('/events?tab=connections', { pending: true });
    expectWaiting(store, '?tab=connections');

    resolve(legacy);
    expect(await screen.findByTestId('activity-view')).toBeInTheDocument();
    await waitFor(() => expect(store.get(settingsOpenAtom)).toBe(true));
    expect(store.get(eventConnectionsDialogAtom)).toBeNull();
    expect(screen.getByTestId('location').textContent).toBe('/workspace/automations/activity');
  });

  it.each([
    ['?schedule=sched-42', 'schedule-view', 'sched-42'],
    ['?subscription=new&provider=github', 'event-view', 'new:github'],
  ])('waits for supported config before opening %s', async (search, view, text) => {
    const { store, resolve } = renderRoute(`/workspace/automations/activity${search}`, {
      pending: true,
    });
    expectWaiting(store, search);

    const supported = { ...legacy, agentEventsEnabled: true };
    resolve(supported);
    expect(await screen.findByTestId(view)).toHaveTextContent(text);
    expect(screen.getByTestId('location').textContent).toBe(
      `/workspace/automations/activity${search}`,
    );
  });

  it('shows a localized error without consuming a cold connections link', async () => {
    const { store, reject } = renderRoute('/workspace/automations/activity?tab=connections', {
      pending: true,
    });
    expectWaiting(store, '?tab=connections');

    reject(new Error('startup failed'));
    expect(await screen.findByText('com_ui_automations_load_error')).toBeVisible();
    expectWaiting(store, '?tab=connections');
  });

  it('surfaces a failed startup refetch over cached config instead of stalling on loading', async () => {
    const { client } = renderRoute('/workspace/automations/activity');
    expect(screen.getByTestId('activity-view')).toBeInTheDocument();

    jest
      .mocked(dataService.getStartupConfig)
      .mockRejectedValueOnce(new Error('refresh failed'))
      .mockResolvedValueOnce(legacy as never);
    await client.refetchQueries(startupConfigKey(true));

    expect(await screen.findByText('com_ui_automations_load_error')).toBeVisible();
    expect(screen.queryByText('com_ui_loading')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(await screen.findByTestId('activity-view')).toBeInTheDocument();
  });

  it('renders Activity on /automations by default', () => {
    renderRoute('/workspace/automations/activity');
    expect(screen.getByTestId('activity-view')).toBeInTheDocument();
  });

  it('renders full-page Schedule editor when ?schedule= is set', () => {
    renderRoute('/workspace/automations/activity?schedule=sched-42');
    expect(screen.getByTestId('schedule-view')).toHaveTextContent('sched-42');
  });

  it('renders full-page Event editor when ?subscription= is set', () => {
    const first = renderRoute('/workspace/automations/activity?subscription=sub-9');
    expect(screen.getByTestId('event-view')).toHaveTextContent('sub-9');
    first.unmount();

    renderRoute('/workspace/automations/activity?subscription=new&provider=github');
    expect(screen.getByTestId('event-view')).toHaveTextContent('new:github');
  });

  it('redirects ?tab=activity to /automations and ?tab=all to /automations?scope=everyone', () => {
    const first = renderRoute('/workspace/automations/activity?tab=activity');
    expect(screen.getByTestId('location')).toHaveTextContent('/workspace/automations/activity');
    expect(screen.getByTestId('activity-view')).toBeInTheDocument();
    first.unmount();

    renderRoute('/workspace/automations/activity?tab=all');
    expect(screen.getByTestId('location')).toHaveTextContent(
      '/workspace/automations/activity?scope=everyone',
    );
    expect(screen.getByTestId('activity-view')).toBeInTheDocument();
  });

  it('opens Settings > Integrations and strips ?tab=connections for legacy links', async () => {
    const first = renderRoute('/workspace/automations/activity?tab=connections&provider=github');
    await waitFor(() => expect(first.store.get(settingsOpenAtom)).toBe(true));
    expect(first.store.get(eventConnectionsDialogAtom)).toMatchObject({
      nonce: expect.any(Number),
      provider: 'github',
    });
    expect(screen.getByTestId('location')).toHaveTextContent('/workspace/automations/activity');
    expect(screen.getByTestId('activity-view')).toBeInTheDocument();
    first.unmount();

    const second = renderRoute('/events?tab=connections');
    await waitFor(() => expect(second.store.get(settingsOpenAtom)).toBe(true));
    expect(second.store.get(eventConnectionsDialogAtom)).toBeNull();
    expect(screen.getByTestId('location')).toHaveTextContent('/workspace/automations/activity');
    expect(screen.getByTestId('activity-view')).toBeInTheDocument();
  });

  it('redirects legacy /events URLs to their matching /automations equivalents', () => {
    const a = renderRoute('/events?tab=activity');
    expect(screen.getByTestId('location')).toHaveTextContent('/workspace/automations/activity');
    a.unmount();

    renderRoute('/events?tab=all');
    expect(screen.getByTestId('location')).toHaveTextContent(
      '/workspace/automations/activity?scope=everyone',
    );
  });

  it('preserves subscription activity filter on legacy ?tab=activity&subscription= links', () => {
    const first = renderRoute('/workspace/automations/activity?tab=activity&subscription=sub-9');
    expect(screen.getByTestId('location')).toHaveTextContent(
      '/workspace/automations/activity?automation=event%3Asub-9',
    );
    expect(screen.getByTestId('activity-view')).toBeInTheDocument();
    first.unmount();

    const second = renderRoute('/events?tab=activity&subscription=sub-9');
    expect(screen.getByTestId('location')).toHaveTextContent(
      '/workspace/automations/activity?automation=event%3Asub-9',
    );
    expect(screen.getByTestId('activity-view')).toBeInTheDocument();
    second.unmount();

    renderRoute('/workspace/automations/activity?tab=all&subscription=sub-9');
    expect(screen.getByTestId('location')).toHaveTextContent(
      '/workspace/automations/activity?scope=everyone',
    );
    expect(screen.getByTestId('activity-view')).toBeInTheDocument();
  });
});
