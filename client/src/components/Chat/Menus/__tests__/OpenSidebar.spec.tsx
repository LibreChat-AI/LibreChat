import React from 'react';
import { QueryKeys } from 'librechat-data-provider';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import OpenSidebar, { CLOSE_SIDEBAR_ID, OPEN_SIDEBAR_ID } from '../OpenSidebar';
import useSidebarToggle from '~/hooks/Nav/useSidebarToggle';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, params?: Record<string, number>) =>
    params?.count != null ? `${key}:${params.count}` : key,
}));
jest.mock('~/hooks/useKeyboardShortcuts', () => ({
  useShortcutHint: () => '',
  useShortcutAriaKey: () => '',
}));
jest.mock('~/hooks/Nav/useSidebarToggle', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  Button: ({
    children,
    size: _size,
    variant: _variant,
    ...props
  }: React.ComponentProps<'button'> & {
    size?: string;
    variant?: string;
  }) => <button {...props}>{children}</button>,
  TooltipAnchor: ({ render: trigger }: { render: React.ReactNode }) => trigger,
  Sidebar: () => null,
}));

const setSidebarOpen = jest.fn();

function renderOpener({
  route = '/c/open-chat',
  waitingJobIds,
}: { route?: string; waitingJobIds?: string[] } = {}) {
  const queryClient = new QueryClient();
  if (waitingJobIds !== undefined) {
    queryClient.setQueryData([QueryKeys.activeJobs], {
      activeJobIds: waitingJobIds,
      waitingJobIds,
    });
  }
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[route]}>
        <Routes>
          <Route path="/c/:conversationId" element={<OpenSidebar />} />
          <Route path="*" element={<OpenSidebar />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function setup() {
  renderOpener();
  const opener = screen.getByTestId(OPEN_SIDEBAR_ID);
  const close = document.createElement('button');
  close.id = CLOSE_SIDEBAR_ID;
  const search = document.createElement('input');
  document.body.append(close, search);
  opener.focus();
  fireEvent.click(opener);
  return { opener, close, search };
}

function finishDelay() {
  act(() => jest.advanceTimersByTime(250));
}

describe('desktop sidebar focus fallback', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    setSidebarOpen.mockReturnValue('none');
    jest.mocked(useSidebarToggle).mockReturnValue({ setSidebarOpen, toggleSidebar: jest.fn() });
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
    document.body.replaceChildren();
  });

  it('preserves deliberate focus during the delay', () => {
    const { search } = setup();
    search.focus();
    finishDelay();
    expect(search).toHaveFocus();
  });

  it('hands focus to the close button when the opener retains focus', () => {
    const { close } = setup();
    finishDelay();
    expect(close).toHaveFocus();
    expect(setSidebarOpen).toHaveBeenCalledWith(true);
  });

  it('hands focus to the close button when focus falls back to body', () => {
    const { opener, close } = setup();
    opener.blur();
    expect(document.body).toHaveFocus();
    finishDelay();
    expect(close).toHaveFocus();
  });

  it('does nothing when the close button no longer exists', () => {
    const { opener, close } = setup();
    close.remove();
    finishDelay();
    expect(opener).toHaveFocus();
  });

  it.each(['slide', 'snap'])('leaves mobile %s focus to the drawer', (mode) => {
    setSidebarOpen.mockReturnValue(mode);
    const { opener } = setup();
    finishDelay();
    expect(opener).toHaveFocus();
  });

  it('announces waiting chats only when a chat other than the open one needs attention', () => {
    renderOpener({ route: '/c/open-chat', waitingJobIds: ['open-chat'] });
    expect(screen.getByTestId(OPEN_SIDEBAR_ID)).toHaveAccessibleName('com_nav_open_sidebar');
  });

  it('announces the count of other waiting chats on the sidebar opener', () => {
    renderOpener({ route: '/c/open-chat', waitingJobIds: ['open-chat', 'other-chat'] });
    expect(screen.getByTestId(OPEN_SIDEBAR_ID)).toHaveAccessibleName(
      'com_nav_open_sidebar, com_a11y_chats_waiting_section:1',
    );
  });
});
