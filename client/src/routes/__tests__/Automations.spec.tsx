import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import Automations, { EventsRedirect } from '../Automations';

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

jest.mock('~/components/Automations/Page', () => ({
  __esModule: true,
  default: () => <div data-testid="legacy-page" />,
}));

function LocationEcho() {
  const location = useLocation();
  return <div data-testid="location">{`${location.pathname}${location.search}`}</div>;
}

function renderRoute(initial: string) {
  return render(
    <MemoryRouter initialEntries={[initial]}>
      <LocationEcho />
      <Routes>
        <Route path="/automations" element={<Automations />} />
        <Route path="/events" element={<EventsRedirect />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('Automations route and redirects', () => {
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

  it('redirects legacy /events URLs to their matching /automations equivalents', () => {
    const a = renderRoute('/events?tab=activity');
    expect(screen.getByTestId('location')).toHaveTextContent('/automations');
    a.unmount();

    const b = renderRoute('/events?tab=all');
    expect(screen.getByTestId('location')).toHaveTextContent('/automations?scope=everyone');
    b.unmount();

    renderRoute('/events?tab=connections');
    expect(screen.getByTestId('location')).toHaveTextContent('/automations?tab=connections');
    expect(screen.getByTestId('legacy-page')).toBeInTheDocument();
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
