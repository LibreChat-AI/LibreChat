import React from 'react';
import '@testing-library/jest-dom';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SystemRoles, dataService, roleDefaults } from 'librechat-data-provider';
import type { TListingSummary } from 'librechat-data-provider';
import en from '~/locales/en/translation.json';
import InstallDialog from '../InstallDialog';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      installListing: jest.fn(),
      uninstallListing: jest.fn(),
      getListingInstall: jest.fn(),
      getRole: jest.fn(),
    },
  };
});

jest.mock('~/hooks', () => ({
  useAuthContext: () => ({ user: { id: 'me', role: 'USER' }, isAuthenticated: true }),
  useLocalize: () => {
    const english: Record<string, string> = jest.requireActual('~/locales/en/translation.json');
    return (key: string, params: Record<string, string> = {}) =>
      Object.entries(params).reduce(
        (text, [name, value]) => text.replace(`{{${name}}}`, value),
        english[key] ?? key,
      );
  },
}));
jest.mock('../Connect', () => ({ __esModule: true, default: () => null }));

const service = dataService as unknown as Record<
  'installListing' | 'uninstallListing' | 'getListingInstall' | 'getRole',
  jest.Mock
>;

const listing: TListingSummary = {
  id: 'l1',
  kind: 'prompt',
  slug: 'l1',
  state: 'published',
  visibility: 'tenant',
  card: { name: 'Listing l1', summary: 'A summary', category: 'code', tags: [] },
  author: { name: 'Ada' },
  installs: 1,
  version: 2,
  promoted: false,
  mine: false,
};

describe('InstallDialog recovery', () => {
  beforeEach(() => {
    service.installListing.mockReset();
    service.uninstallListing.mockReset();
    service.getListingInstall.mockReset();
    service.getRole.mockReset();
    service.getRole.mockResolvedValue(roleDefaults[SystemRoles.USER]);
  });

  it('waits for the reviewed dependency version after a failed preview', async () => {
    const agent = { ...listing, kind: 'agent' as const };
    const dep = { listingId: 'skill', minVersion: 1 };
    service.getListingInstall.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({
      installed: false,
      updateAvailable: false,
      requirements: [{ ...dep, state: 'installable', versionId: 'skill-v1', capabilities: [] }],
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <InstallDialog
            listing={agent}
            detail={{
              listing: agent,
              version: { id: 'v2id', version: 2, payload: {}, capabilities: [], requires: [dep] },
              versions: [{ version: 2 }],
            }}
            intent="install"
            open
            onOpenChange={jest.fn()}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const confirm = screen.getByRole('button', { name: 'Install' });
    expect(confirm).toBeDisabled();
    const retry = await screen.findByRole('button', { name: en.com_marketplace_check_status });
    expect(confirm).toBeDisabled();
    await userEvent.click(retry);
    await waitFor(() => expect(confirm).toBeEnabled());
  });

  it('offers Check status, not a second install, when a pending install cannot be read', async () => {
    service.installListing.mockResolvedValue({
      installed: false,
      state: 'pending',
      updateAvailable: false,
    });
    service.getListingInstall.mockResolvedValueOnce({ installed: false, updateAvailable: false });
    service.getListingInstall.mockRejectedValue(new Error('offline'));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <InstallDialog
            listing={listing}
            detail={{
              listing,
              version: { id: 'v2id', version: 2, payload: {}, capabilities: [], requires: [] },
              versions: [{ version: 2 }],
            }}
            intent="install"
            open
            onOpenChange={jest.fn()}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Install' }));

    const check = await screen.findByRole('button', { name: en.com_marketplace_check_status });
    expect(screen.queryByRole('button', { name: en.com_ui_loading })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Install' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: en.com_marketplace_retry_install })).toBeNull();

    const reads = service.getListingInstall.mock.calls.length;
    await userEvent.click(check);
    await waitFor(() => expect(service.getListingInstall.mock.calls.length).toBeGreaterThan(reads));
    expect(service.installListing).toHaveBeenCalledTimes(1);
  });

  it('follows an install already pending when the dialog opens instead of offering another', async () => {
    service.getListingInstall.mockResolvedValue({
      installed: false,
      state: 'pending',
      updateAvailable: false,
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <InstallDialog
            listing={listing}
            detail={{
              listing,
              version: { id: 'v2id', version: 2, payload: {}, capabilities: [], requires: [] },
              versions: [{ version: 2 }],
            }}
            intent="install"
            open
            onOpenChange={jest.fn()}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByText(en.com_marketplace_installing)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Install' })).not.toBeInTheDocument();
    expect(service.installListing).not.toHaveBeenCalled();
  });

  it('drops the result of an install that finishes after the dialog was reopened to uninstall', async () => {
    let finish: (value: unknown) => void = () => undefined;
    service.installListing.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    service.getListingInstall.mockResolvedValue({ installed: true, updateAvailable: false });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const detail = {
      listing,
      version: { id: 'v2id', version: 2, payload: {}, capabilities: [], requires: [] },
      versions: [{ version: 2 }],
    };
    const dialog = (intent: 'install' | 'uninstall', open: boolean) => (
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <InstallDialog
            listing={listing}
            detail={detail}
            intent={intent}
            open={open}
            onOpenChange={jest.fn()}
          />
        </MemoryRouter>
      </QueryClientProvider>
    );
    const view = render(dialog('install', true));
    await userEvent.click(await screen.findByRole('button', { name: 'Install' }));

    view.rerender(dialog('install', false));
    view.rerender(dialog('uninstall', true));
    await act(async () => {
      finish({ installed: true, state: 'installed', updateAvailable: false });
    });

    expect(screen.queryByText(en.com_marketplace_done)).not.toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: en.com_marketplace_uninstall_keep })).toBeEnabled(),
    );
    expect(screen.queryByText(en.com_marketplace_done)).not.toBeInTheDocument();
  });

  it('omits Check status on 403/404 and shows refresh hint after a failed manual status check', async () => {
    const agent = { ...listing, kind: 'agent' as const };
    const dep = { listingId: 'skill', minVersion: 1 };
    for (const status of [403, 404]) {
      service.getListingInstall.mockRejectedValueOnce(
        Object.assign(new Error(`HTTP ${status}`), { isAxiosError: true, response: { status } }),
      );
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const view = render(
        <QueryClientProvider client={client}>
          <MemoryRouter>
            <InstallDialog
              listing={agent}
              detail={{
                listing: agent,
                version: { id: 'v2id', version: 2, payload: {}, capabilities: [], requires: [dep] },
                versions: [{ version: 2 }],
              }}
              intent="install"
              open
              onOpenChange={jest.fn()}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );
      expect(await screen.findByText(en.com_marketplace_error_install_status)).toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: en.com_marketplace_check_status }),
      ).not.toBeInTheDocument();
      view.unmount();
    }

    service.getListingInstall
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('still offline'))
      .mockResolvedValueOnce({
        installed: false,
        updateAvailable: false,
        requirements: [{ ...dep, state: 'installable', versionId: 'skill-v1', capabilities: [] }],
      });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <InstallDialog
            listing={agent}
            detail={{
              listing: agent,
              version: { id: 'v2id', version: 2, payload: {}, capabilities: [], requires: [dep] },
              versions: [{ version: 2 }],
            }}
            intent="install"
            open
            onOpenChange={jest.fn()}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const check = await screen.findByRole('button', { name: en.com_marketplace_check_status });
    await userEvent.click(check);
    expect(await screen.findByText(en.com_ui_retry_refresh_hint)).toBeInTheDocument();
    await waitFor(() => expect(check).toHaveAttribute('aria-busy', 'false'), { timeout: 2500 });
    await userEvent.click(check);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Install' })).toBeEnabled());
  });

  it('keeps the uninstall choice and dialog open when the uninstall action fails', async () => {
    service.getListingInstall.mockResolvedValue({
      installed: true,
      state: 'active',
      updateAvailable: false,
    });
    service.uninstallListing.mockRejectedValueOnce(new Error('server error'));
    const onOpenChange = jest.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <InstallDialog
            listing={listing}
            detail={{
              listing,
              version: { id: 'v2id', version: 2, payload: {}, capabilities: [], requires: [] },
              versions: [{ version: 2 }],
            }}
            intent="uninstall"
            open
            onOpenChange={onOpenChange}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const box = await screen.findByRole('checkbox', { name: en.com_marketplace_delete_copy });
    await userEvent.click(box);
    expect(box).toBeChecked();
    await userEvent.click(
      screen.getByRole('button', { name: en.com_marketplace_uninstall_delete }),
    );

    expect(await screen.findByText(en.com_marketplace_error_generic)).toBeInTheDocument();
    expect(box).toBeChecked();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(
      screen.getByRole('button', { name: en.com_marketplace_retry_uninstall }),
    ).toBeInTheDocument();
  });
});
