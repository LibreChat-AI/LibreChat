import React from 'react';
import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { ToastProvider } from '@librechat/client';
import userEvent from '@testing-library/user-event';
import { render, screen, within } from '@testing-library/react';
import type { SharedLinkItem } from 'librechat-data-provider';
import SharedLinks from '../SharedLinks';

const mockShowToast = jest.fn();
const mockRefetch = jest.fn();
const mockMutateAsync = jest.fn();

let mockLinks: SharedLinkItem[] = [];
let mockDeleteLoading = false;
let mockDeleteCallbacks: {
  onSuccess?: () => Promise<void> | void;
  onError?: (error: unknown) => void;
} = {};

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}));

jest.mock('react-i18next', () => {
  const actualReact = jest.requireActual('react') as typeof import('react');
  return {
    useTranslation: () => ({
      t: (key: string) => key,
      i18n: { language: 'en' },
    }),
    Trans: ({
      i18nKey,
      values,
      components,
    }: {
      i18nKey: string;
      values?: { title?: string };
      components?: { strong?: React.ReactElement };
    }) => {
      const strong = components?.strong
        ? actualReact.cloneElement(components.strong, {}, values?.title ?? '')
        : null;
      return actualReact.createElement('span', null, i18nKey, ' ', strong);
    },
  };
});

jest.mock('@librechat/client', () => {
  const actual = jest.requireActual('@librechat/client');
  return {
    ...actual,
    useToastContext: () => ({ showToast: mockShowToast }),
  };
});

jest.mock('~/data-provider', () => ({
  useSharedLinksQuery: () => ({
    data: { pages: [{ links: mockLinks }] },
    fetchNextPage: jest.fn(),
    hasNextPage: false,
    isFetchingNextPage: false,
    refetch: mockRefetch,
    isLoading: false,
    isFetching: false,
  }),
  useDeleteSharedLinkMutation: (callbacks?: {
    onSuccess?: () => Promise<void> | void;
    onError?: (error: unknown) => void;
  }) => {
    mockDeleteCallbacks = callbacks ?? {};
    return {
      isLoading: mockDeleteLoading,
      mutateAsync: mockMutateAsync,
    };
  },
}));

jest.mock('~/store', () => {
  const { atom } = jest.requireActual('recoil');
  return {
    __esModule: true,
    default: {
      search: atom({ key: 'shared-links-test-search', default: { enabled: false } }),
    },
  };
});

function renderSharedLinks() {
  return render(
    <RecoilRoot>
      <MemoryRouter>
        <ToastProvider>
          <SharedLinks />
        </ToastProvider>
      </MemoryRouter>
    </RecoilRoot>,
  );
}

describe('SharedLinks table presentation and delete confirmation', () => {
  beforeEach(() => {
    mockDeleteLoading = false;
    mockShowToast.mockReset();
    mockRefetch.mockReset();
    mockMutateAsync.mockReset();
    mockLinks = [
      {
        shareId: 'share-long',
        conversationId: 'convo-long',
        title:
          'bartholomew.fitzgerald@northwind-industries-holdings.example.com/very-long-unbreakable-token',
        createdAt: '2026-04-01T10:00:00Z',
      },
      {
        shareId: 'share-empty',
        conversationId: 'convo-empty',
        title: '',
        createdAt: '2026-04-02T10:00:00Z',
      },
      {
        shareId: 'share-spaces',
        conversationId: 'convo-spaces',
        title: '   ',
        createdAt: '2026-04-03T10:00:00Z',
      },
    ];
  });

  it('constrains long titles inside w-0 min-w-full and normalizes blank/whitespace titles to Untitled', async () => {
    const user = userEvent.setup();
    renderSharedLinks();

    await user.click(screen.getByRole('button', { name: 'com_nav_shared_links' }));
    const dialog = await screen.findByRole('dialog', { name: 'com_nav_shared_links' });

    const longLink = within(dialog).getByRole('link', {
      name: 'bartholomew.fitzgerald@northwind-industries-holdings.example.com/very-long-unbreakable-token',
    });
    expect(longLink).toHaveClass('min-w-0');
    expect(longLink.parentElement).toHaveClass('w-0', 'min-w-full');
    expect(longLink.querySelector('span[dir="auto"]')).toHaveClass('truncate');

    const untitledLinks = within(dialog).getAllByRole('link', { name: 'com_ui_untitled' });
    expect(untitledLinks).toHaveLength(2);

    const untitledSourceLinks = within(dialog).getAllByRole('link', {
      name: 'com_ui_open_source_chat_new_tab_title:{"title":"com_ui_untitled"}',
    });
    expect(untitledSourceLinks).toHaveLength(2);
  });

  it('shows Untitled in delete confirmation, wraps long titles, and preserves Delete button name while pending', async () => {
    const user = userEvent.setup();
    const { rerender } = renderSharedLinks();

    await user.click(screen.getByRole('button', { name: 'com_nav_shared_links' }));
    const listDialog = await screen.findByRole('dialog', { name: 'com_nav_shared_links' });
    const deleteTriggers = within(listDialog).getAllByRole('button', {
      name: /com_ui_delete_shared_link/,
    });

    await user.click(deleteTriggers[1]);
    const confirmDialog = await screen.findByRole('dialog', {
      name: 'com_ui_delete_shared_link_heading',
    });
    const strong = confirmDialog.querySelector('strong');
    expect(strong).toHaveTextContent('com_ui_untitled');
    expect(strong).toHaveClass('wrap-anywhere');

    const confirmButton = within(confirmDialog).getByRole('button', { name: 'com_ui_delete' });
    expect(confirmButton).not.toBeDisabled();

    mockDeleteLoading = true;
    rerender(
      <RecoilRoot>
        <MemoryRouter>
          <ToastProvider>
            <SharedLinks />
          </ToastProvider>
        </MemoryRouter>
      </RecoilRoot>,
    );

    const pendingButton = within(confirmDialog).getByRole('button', { name: 'com_ui_delete' });
    expect(pendingButton).toBeDisabled();
    expect(pendingButton).toHaveAttribute('aria-busy', 'true');
    expect(within(pendingButton).getByText('com_ui_delete')).toHaveClass('opacity-0');
    expect(pendingButton.querySelector('svg[aria-hidden="true"]')).toBeInTheDocument();

    mockMutateAsync.mockImplementationOnce(async () => {
      await mockDeleteCallbacks.onSuccess?.();
    });
    mockDeleteLoading = false;
    rerender(
      <RecoilRoot>
        <MemoryRouter>
          <ToastProvider>
            <SharedLinks />
          </ToastProvider>
        </MemoryRouter>
      </RecoilRoot>,
    );
    await user.click(within(confirmDialog).getByRole('button', { name: 'com_ui_delete' }));
    expect(mockMutateAsync).toHaveBeenCalledWith({ shareId: 'share-empty' });
  });
});
