import { createStore, Provider as JotaiProvider } from 'jotai';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { eventConnectionsDialogAtom } from '~/components/Events/state';
import { settingsOpenAtom } from '~/components/Nav/Settings';
import Automations, { EventsRedirect } from '../Automations';

let mockClustered = false;

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({
    data: { automationsUnavailable: mockClustered ? 'clustered' : undefined },
  }),
}));
jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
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

function renderRoute(initial: string) {
  const store = createStore();
  const result = render(
    <JotaiProvider store={store}>
      <MemoryRouter initialEntries={[initial]}>
        <LocationEcho />
        <Routes>
          <Route path="/automations" element={<Automations />} />
          <Route path="/events" element={<EventsRedirect />} />
        </Routes>
      </MemoryRouter>
    </JotaiProvider>,
  );
  return { ...result, store };
}

describe('Automations route and redirects', () => {
  beforeEach(() => {
    mockClustered = false;
  });

  it.each([
    '/automations',
    '/automations?schedule=new',
    '/automations?subscription=new',
    '/events?tab=connections',
  ])(
    'shows the clustered notice without opening Activity, an editor, or Settings for %s',
    (url) => {
      mockClustered = true;
      const { store } = renderRoute(url);
      expect(screen.getByText('com_ui_automations_unavailable_clustered')).toBeInTheDocument();
      expect(screen.queryByTestId('activity-view')).not.toBeInTheDocument();
      expect(screen.queryByTestId('schedule-view')).not.toBeInTheDocument();
      expect(screen.queryByTestId('event-view')).not.toBeInTheDocument();
      expect(store.get(settingsOpenAtom)).toBe(false);
    },
  );
  it('renders Activity on /automations by default', () => {
    renderRoute('/automations');
    expect(screen.getByTestId('activity-view')).toBeInTheDocument();
  });

  it('renders full-page Schedule editor when ?schedule= is set', () => {
    renderRoute('/automations?schedule=sched-42');
    expect(screen.getByTestId('schedule-view')).toHaveTextContent('sched-42');
  });

  it('renders full-page Event editor when ?subscription= is set', () => {
    const first = renderRoute('/automations?subscription=sub-9');
    expect(screen.getByTestId('event-view')).toHaveTextContent('sub-9');
    first.unmount();

    renderRoute('/automations?subscription=new&provider=github');
    expect(screen.getByTestId('event-view')).toHaveTextContent('new:github');
  });

  it('redirects ?tab=activity to /automations and ?tab=all to /automations?scope=everyone', () => {
    const first = renderRoute('/automations?tab=activity');
    expect(screen.getByTestId('location')).toHaveTextContent('/automations');
    expect(screen.getByTestId('activity-view')).toBeInTheDocument();
    first.unmount();

    renderRoute('/automations?tab=all');
    expect(screen.getByTestId('location')).toHaveTextContent('/automations?scope=everyone');
    expect(screen.getByTestId('activity-view')).toBeInTheDocument();
  });

  it('opens Settings event connections and strips ?tab=connections for legacy links', async () => {
    const first = renderRoute('/automations?tab=connections');
    await waitFor(() => expect(first.store.get(settingsOpenAtom)).toBe(true));
    expect(first.store.get(eventConnectionsDialogAtom)).toMatchObject({
      nonce: expect.any(Number),
      provider: undefined,
    });
    expect(screen.getByTestId('location')).toHaveTextContent('/automations');
    expect(screen.getByTestId('activity-view')).toBeInTheDocument();
    first.unmount();

    const second = renderRoute('/events?tab=connections');
    await waitFor(() => expect(second.store.get(settingsOpenAtom)).toBe(true));
    expect(second.store.get(eventConnectionsDialogAtom)).toMatchObject({
      nonce: expect.any(Number),
      provider: undefined,
    });
    expect(screen.getByTestId('location')).toHaveTextContent('/automations');
    expect(screen.getByTestId('activity-view')).toBeInTheDocument();
  });

  it('redirects legacy /events URLs to their matching /automations equivalents', () => {
    const a = renderRoute('/events?tab=activity');
    expect(screen.getByTestId('location')).toHaveTextContent('/automations');
    a.unmount();

    renderRoute('/events?tab=all');
    expect(screen.getByTestId('location')).toHaveTextContent('/automations?scope=everyone');
  });

  it('preserves subscription activity filter on legacy ?tab=activity&subscription= links', () => {
    const first = renderRoute('/automations?tab=activity&subscription=sub-9');
    expect(screen.getByTestId('location')).toHaveTextContent(
      '/automations?automation=event%3Asub-9',
    );
    expect(screen.getByTestId('activity-view')).toBeInTheDocument();
    first.unmount();

    const second = renderRoute('/events?tab=activity&subscription=sub-9');
    expect(screen.getByTestId('location')).toHaveTextContent(
      '/automations?automation=event%3Asub-9',
    );
    expect(screen.getByTestId('activity-view')).toBeInTheDocument();
    second.unmount();

    renderRoute('/automations?tab=all&subscription=sub-9');
    expect(screen.getByTestId('location')).toHaveTextContent('/automations?scope=everyone');
    expect(screen.getByTestId('activity-view')).toBeInTheDocument();
  });
});
