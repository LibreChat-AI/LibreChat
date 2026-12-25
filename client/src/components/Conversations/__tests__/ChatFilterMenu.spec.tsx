import userEvent from '@testing-library/user-event';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { act, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { chatFilterTagsAtom } from '../chatFilters';
import ChatFilterMenu from '../ChatFilterMenu';

const mockEndpointsConfig: Record<string, unknown> = {
  openAI: { order: 0 },
  anthropic: { order: 1 },
};

const mockRefetchTags = jest.fn();
let mockBookmarkAccess = false;

jest.mock('~/data-provider', () => ({
  useGetConversationTags: () =>
    mockBookmarkAccess
      ? {
          data: undefined,
          isError: true,
          errorUpdatedAt: 1,
          isFetching: false,
          refetch: mockRefetchTags,
        }
      : { data: [] },
  useGetEndpointsQuery: () => ({
    data: mockEndpointsConfig,
    errorUpdatedAt: 0,
    isFetching: false,
    isInitialLoading: false,
    refetch: jest.fn(),
  }),
  useGetStartupConfig: () => ({
    data: {
      sharedLinksEnabled: false,
    },
    isLoading: false,
  }),
}));

jest.mock('~/hooks', () => ({
  useHasAccess: () => mockBookmarkAccess,
  useLocalize: () => (key: string) => key,
  useProjectsAccess: () => ({ loaded: true, canUse: false, canCreate: false }),
}));

jest.mock('~/hooks/Nav/useDirection', () => ({
  __esModule: true,
  default: () => 'ltr',
  inlineSide: () => 'right',
}));

jest.mock('~/components/Endpoints/MinimalIcon', () => ({
  __esModule: true,
  default: () => null,
}));

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  TooltipAnchor: ({ render: anchor }: { render: ReactNode }) => <>{anchor}</>,
}));

const flushAnimationFrames = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
};

const renderMenu = () => {
  const store = createStore();
  return {
    store,
    ...render(
      <JotaiProvider store={store}>
        <ChatFilterMenu />
      </JotaiProvider>,
    ),
  };
};

describe('ChatFilterMenu trigger at rest', () => {
  it('stays visible while a filter narrows the list, and hides again without one', () => {
    const { store } = renderMenu();
    const trigger = screen.getByTestId('chat-filter-menu');
    expect(trigger).toHaveClass('no-touch:opacity-0');

    act(() => store.set(chatFilterTagsAtom, ['work']));
    expect(trigger).not.toHaveClass('no-touch:opacity-0');

    act(() => store.set(chatFilterTagsAtom, []));
    expect(trigger).toHaveClass('no-touch:opacity-0');
  });
});

describe('ChatFilterMenu keyboard focus stability', () => {
  it('keeps the Filter submenu open and focused when enabling Reset from a keyboard-opened menu', async () => {
    const user = userEvent.setup();
    renderMenu();

    const trigger = screen.getByTestId('chat-filter-menu');
    await act(async () => {
      trigger.focus();
    });
    await user.keyboard('{Enter}');

    const filterRow = await screen.findByTestId('chat-filter-facets');
    await waitFor(() => {
      expect(screen.getByTestId('chat-filter-show')).toHaveFocus();
    });

    while (document.activeElement !== filterRow) {
      await user.keyboard('{ArrowDown}');
    }
    expect(filterRow).toHaveFocus();

    await user.keyboard('{ArrowRight}');
    const searchInput = await screen.findByPlaceholderText('com_ui_search_filters');
    await waitFor(() => {
      expect(searchInput).toHaveFocus();
    });

    const hasAttachments = screen.getByRole('menuitemcheckbox', {
      name: 'com_ui_has_attachments',
    });
    await user.click(hasAttachments);
    await flushAnimationFrames();

    expect(screen.getByTestId('chat-filter-reset-all')).not.toHaveFocus();
    expect(screen.getByTestId('chat-filter-reset-all')).not.toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(filterRow).toHaveAttribute('aria-expanded', 'true');
    expect(
      screen.getByRole('menuitemcheckbox', { name: 'com_ui_has_attachments' }),
    ).toHaveAttribute('aria-checked', 'true');
  });

  it('keeps nested Endpoint submenu open when selecting an endpoint enables Reset in the root menu', async () => {
    const user = userEvent.setup();
    renderMenu();

    const trigger = screen.getByTestId('chat-filter-menu');
    await act(async () => {
      trigger.focus();
    });
    await user.keyboard('{Enter}');

    const filterRow = await screen.findByTestId('chat-filter-facets');
    await waitFor(() => {
      expect(screen.getByTestId('chat-filter-show')).toHaveFocus();
    });

    while (document.activeElement !== filterRow) {
      await user.keyboard('{ArrowDown}');
    }
    await user.keyboard('{ArrowRight}');

    const endpointRow = await screen.findByRole('menuitem', { name: /com_ui_endpoint/ });
    await act(async () => {
      endpointRow.focus();
    });
    await user.keyboard('{ArrowRight}');

    const anthropic = await screen.findByRole('menuitemcheckbox', { name: 'Anthropic' });
    await user.click(anthropic);
    await flushAnimationFrames();

    expect(screen.getByTestId('chat-filter-reset-all')).not.toHaveFocus();
    expect(filterRow).toHaveAttribute('aria-expanded', 'true');
    expect(endpointRow).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('menuitemcheckbox', { name: 'Anthropic' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
  });

  it('still auto-focuses the first enabled item when closed and reopened from the keyboard', async () => {
    const user = userEvent.setup();
    renderMenu();

    const trigger = screen.getByTestId('chat-filter-menu');
    await act(async () => {
      trigger.focus();
    });
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(screen.getByTestId('chat-filter-show')).toHaveFocus();
    });
    await flushAnimationFrames();

    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('chat-filter-show')).not.toBeInTheDocument();

    await act(async () => {
      trigger.focus();
    });
    await user.keyboard('{Enter}');
    await flushAnimationFrames();

    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('chat-filter-show')).toHaveFocus();
  });

  it('closes the whole menu on Escape from a submenu and reopens it from the keyboard', async () => {
    const user = userEvent.setup();
    renderMenu();

    const trigger = screen.getByTestId('chat-filter-menu');
    await act(async () => {
      trigger.focus();
    });
    await user.keyboard('{Enter}');
    const showRow = screen.getByTestId('chat-filter-show');
    await waitFor(() => {
      expect(showRow).toHaveFocus();
    });

    await user.keyboard('{ArrowRight}');
    await waitFor(() => {
      expect(showRow).toHaveAttribute('aria-expanded', 'true');
    });
    const submenu = document.getElementById(showRow.getAttribute('aria-controls') ?? '');
    await waitFor(() => {
      expect(submenu).toContainElement(document.activeElement as HTMLElement);
    });
    await flushAnimationFrames();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    await act(async () => {
      trigger.focus();
    });
    await user.keyboard('{Enter}');
    await flushAnimationFrames();

    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('chat-filter-show')).toHaveFocus();
  });
});

describe('ChatFilterMenu bookmarks that could not be loaded', () => {
  afterEach(() => {
    mockBookmarkAccess = false;
  });

  it('says so instead of having none, and offers to load them again', async () => {
    mockBookmarkAccess = true;
    const user = userEvent.setup();
    renderMenu();

    await user.click(screen.getByTestId('chat-filter-menu'));
    await user.click(await screen.findByTestId('chat-filter-facets'));
    await user.click(await screen.findByTestId('chat-filter-bookmarks'));

    expect(await screen.findByText('com_ui_bookmarks_load_error')).toBeInTheDocument();
    expect(screen.queryByText('com_ui_no_bookmarks_title')).not.toBeInTheDocument();

    await user.click(screen.getByRole('menuitem', { name: 'com_ui_retry' }));
    expect(mockRefetchTags).toHaveBeenCalled();
  });
});
