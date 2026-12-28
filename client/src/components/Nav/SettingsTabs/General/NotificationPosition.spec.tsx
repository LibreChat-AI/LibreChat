import { createStore, Provider } from 'jotai';
import { ToastProvider } from '@librechat/client';
import { render, screen } from '@testing-library/react';
import { clickDropdown, flushDropdownEffects } from 'test/dropdown';
import NotificationPosition from './NotificationPosition';
import Notifications from '~/components/Notifications';

const setup = () =>
  render(
    <Provider store={createStore()}>
      <ToastProvider>
        <NotificationPosition />
        <Notifications />
      </ToastProvider>
    </Provider>,
  );

describe('NotificationPosition', () => {
  beforeEach(() => {
    localStorage.clear();
    global.ResizeObserver = class MockedResizeObserver {
      observe = jest.fn();
      unobserve = jest.fn();
      disconnect = jest.fn();
    } as unknown as typeof ResizeObserver;
  });

  it('uses the top center for a stored value it does not know', async () => {
    localStorage.setItem('notificationPosition', JSON.stringify('middle'));
    setup();

    expect(screen.getByTestId('notification-position-selector')).toHaveTextContent('Top center');
    await flushDropdownEffects();
  });

  it('keeps the chosen position and shows a notification there', async () => {
    setup();

    await clickDropdown(screen.getByTestId('notification-position-selector'));
    await clickDropdown(screen.getByRole('option', { name: 'Bottom left' }));

    expect(screen.getByTestId('notification-position-selector')).toHaveTextContent('Bottom left');
    expect(JSON.parse(localStorage.getItem('notificationPosition') ?? '""')).toBe('bottom-left');
    expect(await screen.findByRole('listitem')).toHaveTextContent('Notifications appear here');
  });
});
