import React from 'react';
import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { ToastProvider } from '@librechat/client';
import userEvent from '@testing-library/user-event';
import { dataService } from 'librechat-data-provider';
import { render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { SharedLinkItem } from 'librechat-data-provider';
import SharedLinks from '../SharedLinks';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      listSharedLinks: jest.fn(),
      deleteSharedLink: jest.fn(),
    },
  };
});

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
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return {
    queryClient,
    ...render(
      <RecoilRoot>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <ToastProvider>
              <SharedLinks />
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>
      </RecoilRoot>,
    ),
  };
}

const SAMPLE_LINKS: SharedLinkItem[] = [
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

describe('SharedLinks table presentation and delete confirmation', () => {
  const listSharedLinks = dataService.listSharedLinks as jest.Mock;
  const deleteSharedLink = dataService.deleteSharedLink as jest.Mock;

  beforeEach(() => {
    listSharedLinks.mockReset();
    deleteSharedLink.mockReset();
    listSharedLinks.mockResolvedValue({
      links: SAMPLE_LINKS,
      hasNextPage: false,
      nextCursor: undefined,
    });
  });

  afterEach(() => {
    document.querySelector('base')?.remove();
  });

  /** A new tab follows the href, not the router, so a bare `/c/<id>` leaves a sub-path deployment. */
  it('opens the source chat inside the deployment base path', async () => {
    const base = document.createElement('base');
    base.setAttribute('href', '/chat/');
    document.head.appendChild(base);
    const user = userEvent.setup();
    renderSharedLinks();

    await user.click(screen.getByRole('button', { name: 'com_nav_shared_links' }));
    const dialog = await screen.findByRole('dialog', { name: 'com_nav_shared_links' });

    const link = await within(dialog).findByRole('link', {
      name: /com_ui_open_source_chat_new_tab_title.*very-long-unbreakable-token/,
    });
    expect(link).toHaveAttribute('href', '/chat/c/convo-long');
  });

  it('constrains long titles inside w-0 min-w-full and normalizes blank/whitespace titles to Untitled', async () => {
    const user = userEvent.setup();
    renderSharedLinks();

    await user.click(screen.getByRole('button', { name: 'com_nav_shared_links' }));
    const dialog = await screen.findByRole('dialog', { name: 'com_nav_shared_links' });

    const longLink = await within(dialog).findByRole('link', {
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

  it('transitions through real React Query pending and completion states on delete while preserving Delete label', async () => {
    const user = userEvent.setup();
    let resolveDelete!: (value: { success: boolean; shareId: string }) => void;
    deleteSharedLink.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDelete = resolve;
        }),
    );

    renderSharedLinks();

    await user.click(screen.getByRole('button', { name: 'com_nav_shared_links' }));
    const listDialog = await screen.findByRole('dialog', { name: 'com_nav_shared_links' });
    await within(listDialog).findByRole('link', {
      name: 'bartholomew.fitzgerald@northwind-industries-holdings.example.com/very-long-unbreakable-token',
    });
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

    listSharedLinks.mockResolvedValue({
      links: SAMPLE_LINKS.filter((item) => item.shareId !== 'share-empty'),
      hasNextPage: false,
      nextCursor: undefined,
    });

    await user.click(confirmButton);

    await waitFor(() => {
      const pendingButton = within(confirmDialog).getByRole('button', { name: 'com_ui_delete' });
      expect(pendingButton).toBeDisabled();
      expect(pendingButton).toHaveAttribute('aria-busy', 'true');
      expect(within(pendingButton).getByText('com_ui_delete')).toHaveClass('opacity-0');
      expect(pendingButton.querySelector('svg[aria-hidden="true"]')).toBeInTheDocument();
    });
    expect(deleteSharedLink).toHaveBeenCalledWith('share-empty');

    resolveDelete({ success: true, shareId: 'share-empty' });

    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: 'com_ui_delete_shared_link_heading' }),
      ).not.toBeInTheDocument();
    });
    await waitFor(() => {
      expect(within(listDialog).getAllByRole('link', { name: 'com_ui_untitled' })).toHaveLength(1);
    });
  });

  it('keeps the delete confirmation open and re-enables Delete when deletion fails', async () => {
    const user = userEvent.setup();
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    deleteSharedLink.mockRejectedValueOnce(new Error('network error'));

    try {
      renderSharedLinks();

      await user.click(screen.getByRole('button', { name: 'com_nav_shared_links' }));
      const listDialog = await screen.findByRole('dialog', { name: 'com_nav_shared_links' });
      await within(listDialog).findByRole('link', {
        name: 'bartholomew.fitzgerald@northwind-industries-holdings.example.com/very-long-unbreakable-token',
      });
      const deleteTriggers = within(listDialog).getAllByRole('button', {
        name: /com_ui_delete_shared_link/,
      });

      await user.click(deleteTriggers[1]);
      const confirmDialog = await screen.findByRole('dialog', {
        name: 'com_ui_delete_shared_link_heading',
      });

      await user.click(within(confirmDialog).getByRole('button', { name: 'com_ui_delete' }));

      await waitFor(() => {
        const retryButton = within(confirmDialog).getByRole('button', { name: 'com_ui_delete' });
        expect(retryButton).not.toBeDisabled();
        expect(retryButton).not.toHaveAttribute('aria-busy');
      });
      expect(confirmDialog).toBeInTheDocument();
    } finally {
      consoleError.mockRestore();
    }
  });
});
