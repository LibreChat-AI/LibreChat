import React from 'react';
import '@testing-library/jest-dom';
import { RecoilRoot } from 'recoil';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { act, render, screen, waitFor } from '@testing-library/react';
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { QueryKeys, dataService, Permissions, PermissionTypes } from 'librechat-data-provider';
import type { ListingKind, TListingInstall } from 'librechat-data-provider';
import en from '~/locales/en/translation.json';
import Detail from '../Detail';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getRole: jest.fn(),
      getListing: jest.fn(),
      getListingInstall: jest.fn(),
      installListing: jest.fn(),
      uninstallListing: jest.fn(),
    },
  };
});

/** The role comes from the same query the signed-in app reads it from. */
jest.mock('~/hooks', () => ({
  useAuthContext: () => {
    const { useGetRole } = jest.requireActual('~/data-provider/roles');
    const { data } = useGetRole('MEMBER');
    return { user: { id: 'me', role: 'MEMBER' }, roles: { MEMBER: data }, isAuthenticated: true };
  },
  useResourcePermissions: () => ({ hasPermission: () => false }),
  useLocalize: () => {
    const english: Record<string, string> = jest.requireActual('~/locales/en/translation.json');
    return (key: string, params: Record<string, string> = {}) =>
      Object.entries(params).reduce(
        (text, [name, value]) => text.replace(`{{${name}}}`, value),
        english[key] ?? key,
      );
  },
}));
jest.mock('../Publish', () => ({ usePublishAccess: () => ({ canShareEveryone: false }) }));
jest.mock('~/data-provider', () => ({
  ...jest.requireActual('~/data-provider'),
  useGetStartupConfig: () => ({ data: {} }),
}));

const service = dataService as unknown as Record<
  'getRole' | 'getListing' | 'getListingInstall' | 'installListing' | 'uninstallListing',
  jest.Mock
>;

const role = (denied: PermissionTypes[] = []) => ({
  name: 'MEMBER',
  permissions: Object.fromEntries(
    [
      PermissionTypes.AGENTS,
      PermissionTypes.SKILLS,
      PermissionTypes.PROMPTS,
      PermissionTypes.MCP_SERVERS,
    ].map((type) => [
      type,
      { [Permissions.USE]: true, [Permissions.CREATE]: !denied.includes(type) },
    ]),
  ),
});

const open = (kind: ListingKind, install: Partial<TListingInstall> = {}) => {
  service.getListing.mockResolvedValue({
    listing: {
      id: 'l1',
      kind,
      slug: 'l1',
      state: 'published',
      visibility: 'tenant',
      card: { name: 'Listing l1', summary: 'A summary', category: 'code', tags: [] },
      installs: 1,
      version: 2,
      promoted: false,
      mine: false,
    },
    version: { id: 'v2id', version: 2, payload: {}, capabilities: [], requires: [] },
    versions: [{ version: 2 }],
  });
  service.getListingInstall.mockResolvedValue({
    installed: false,
    updateAvailable: false,
    ...install,
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <RecoilRoot>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/l/l1']}>
          <Routes>
            <Route path="/l/:slug" element={<Detail />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </RecoilRoot>,
  );
  return client;
};

const returnToTab = () => {
  act(() => focusManager.setFocused(false));
  act(() => focusManager.setFocused(true));
};

const pressIn = async (name: string) => {
  const [, confirm] = await screen.findAllByRole('button', { name, hidden: true });
  await userEvent.click(confirm);
};

describe('Marketplace without the right to create a kind', () => {
  afterEach(() => focusManager.setFocused(undefined));

  beforeEach(() => {
    Object.values(service).forEach((mock) => mock.mockReset?.());
    service.getRole.mockResolvedValue(role());
  });

  it.each([
    ['agent', PermissionTypes.AGENTS, en.com_marketplace_no_create_agent],
    ['skill', PermissionTypes.SKILLS, en.com_marketplace_no_create_skill],
    ['prompt', PermissionTypes.PROMPTS, en.com_marketplace_no_create_prompt],
    ['mcpServer', PermissionTypes.MCP_SERVERS, en.com_marketplace_no_create_mcp],
  ] as const)('says so on a %s page before any click', async (kind, type, text) => {
    service.getRole.mockResolvedValue(role([type]));
    open(kind);

    expect(await screen.findByText(text)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Install' })).toBeDisabled();
  });

  it.each(['skill', 'agent'] as const)(
    'names the refused skill with no Retry in the open %s dialog',
    async (kind) => {
      service.installListing.mockRejectedValue({
        response: {
          status: 403,
          data: { code: 'LISTING_KIND_FORBIDDEN', ...(kind === 'agent' && { kind: 'skill' }) },
        },
      });
      const skill = { listingId: 'dep', kind: 'skill', minVersion: 1, versionId: 'v1' };
      open(kind, { requirements: kind === 'agent' ? [{ ...skill, state: 'installable' }] : [] });
      const install = await screen.findByRole('button', { name: 'Install' });
      await waitFor(() => expect(install).toBeEnabled());
      await userEvent.click(install);
      service.getRole.mockResolvedValue(role([PermissionTypes.SKILLS]));
      await pressIn('Install');

      expect(await screen.findByRole('alert')).toHaveTextContent(
        en.com_marketplace_no_create_skill,
      );
      expect(screen.queryByText(en.com_marketplace_error_forbidden)).not.toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: en.com_marketplace_retry_install }),
      ).not.toBeInTheDocument();
      /* The page reads the role again, so its own button goes off too. */
      await waitFor(() => {
        for (const button of screen.getAllByRole('button', { name: 'Install', hidden: true })) {
          expect(button).toBeDisabled();
        }
      });

      /* Given back with the dialog still open, the install is offered again. */
      service.getRole.mockResolvedValue(role());
      returnToTab();
      await waitFor(() => {
        for (const button of screen.getAllByRole('button', { name: 'Install', hidden: true })) {
          expect(button).toBeEnabled();
        }
      });
      expect(screen.queryByText(en.com_marketplace_no_create_skill)).not.toBeInTheDocument();
    },
  );

  it('leaves the action usable when the right is back before the role is read again', async () => {
    service.installListing.mockRejectedValue({
      response: { status: 403, data: { code: 'LISTING_KIND_FORBIDDEN' } },
    });
    open('skill');
    const install = await screen.findByRole('button', { name: 'Install' });
    await waitFor(() => expect(install).toBeEnabled());
    await userEvent.click(install);
    await pressIn('Install');

    expect(await screen.findByRole('alert')).toHaveTextContent(en.com_marketplace_no_create_skill);
    const [, confirm] = screen.getAllByRole('button', { name: 'Install', hidden: true });
    await waitFor(() => expect(confirm).toBeEnabled());
  });

  it('stays off after a refusal until the role is read again', async () => {
    service.installListing.mockRejectedValue({
      response: { status: 403, data: { code: 'LISTING_KIND_FORBIDDEN' } },
    });
    open('skill');
    const install = await screen.findByRole('button', { name: 'Install' });
    await waitFor(() => expect(install).toBeEnabled());
    await userEvent.click(install);
    service.getRole.mockReturnValue(new Promise(() => undefined));
    await pressIn('Install');

    expect(await screen.findByRole('alert')).toHaveTextContent(en.com_marketplace_no_create_skill);
    const [, confirm] = screen.getAllByRole('button', { name: 'Install', hidden: true });
    await waitFor(() => expect(confirm).toBeDisabled());
  });

  it('turns the delete box off on a refusal, before the role is read again', async () => {
    service.uninstallListing.mockRejectedValue({
      response: { status: 403, data: { code: 'LISTING_KIND_FORBIDDEN' } },
    });
    open('skill', { installed: true, state: 'active', version: 2, targetId: 'copy' });
    await userEvent.click(await screen.findByRole('button', { name: 'Uninstall' }));
    const box = screen.getByRole('checkbox', { name: en.com_marketplace_delete_copy });
    await userEvent.click(box);
    service.getRole.mockReturnValue(new Promise(() => undefined));
    await userEvent.click(
      screen.getByRole('button', { name: en.com_marketplace_uninstall_delete }),
    );

    await waitFor(() => expect(box).toBeDisabled());
    expect(box).not.toBeChecked();
    expect(screen.getByRole('button', { name: en.com_marketplace_uninstall_keep })).toBeEnabled();
  });

  it('offers no delete choice or refusal when cancelling an unfinished install', async () => {
    service.getRole.mockResolvedValue(role([PermissionTypes.SKILLS]));
    open('skill', { installed: true, state: 'pending', version: 2, targetId: 'copy' });
    await userEvent.click(await screen.findByRole('button', { name: 'Uninstall' }));

    expect(
      await screen.findByRole('button', { name: en.com_marketplace_cancel_install }),
    ).toBeEnabled();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.queryByText(en.com_marketplace_no_delete_copy)).not.toBeInTheDocument();
  });

  it('offers the install once the right is given and the tab is returned to', async () => {
    service.getRole.mockResolvedValue(role([PermissionTypes.SKILLS]));
    open('skill');
    expect(await screen.findByText(en.com_marketplace_no_create_skill)).toBeVisible();

    service.getRole.mockResolvedValue(role());
    returnToTab();

    await waitFor(() => expect(screen.getByRole('button', { name: 'Install' })).toBeEnabled());
    expect(screen.queryByText(en.com_marketplace_no_create_skill)).not.toBeInTheDocument();
  });

  it('never ticks the delete box again by itself once the right comes back', async () => {
    open('skill', { installed: true, state: 'active', version: 2, targetId: 'copy' });
    await userEvent.click(await screen.findByRole('button', { name: 'Uninstall' }));
    const box = screen.getByRole('checkbox', { name: en.com_marketplace_delete_copy });
    await userEvent.click(box);

    service.getRole.mockResolvedValue(role([PermissionTypes.SKILLS]));
    returnToTab();
    await waitFor(() => expect(box).toBeDisabled());
    service.getRole.mockResolvedValue(role());
    returnToTab();
    await waitFor(() => expect(box).toBeEnabled());

    expect(box).not.toBeChecked();
    expect(
      screen.getByRole('button', { name: en.com_marketplace_uninstall_keep }),
    ).toBeInTheDocument();
  });

  it('keeps the copy instead of retrying when the right to delete it goes', async () => {
    service.uninstallListing.mockRejectedValue({
      response: { status: 403, data: { code: 'LISTING_KIND_FORBIDDEN' } },
    });
    open('skill', { installed: true, state: 'active', version: 2, targetId: 'copy' });
    await userEvent.click(await screen.findByRole('button', { name: 'Uninstall' }));
    await userEvent.click(screen.getByRole('checkbox', { name: en.com_marketplace_delete_copy }));
    service.getRole.mockResolvedValue(role([PermissionTypes.SKILLS]));
    await userEvent.click(
      screen.getByRole('button', { name: en.com_marketplace_uninstall_delete }),
    );

    expect(await screen.findByRole('alert')).toHaveTextContent(en.com_marketplace_no_delete_copy);
    expect(
      screen.queryByRole('button', { name: en.com_marketplace_retry_uninstall }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: en.com_marketplace_uninstall_keep })).toBeEnabled();
  });

  it('blocks the update but still uninstalls, keeping the copy', async () => {
    service.getRole.mockResolvedValue(role([PermissionTypes.SKILLS]));
    service.uninstallListing.mockResolvedValue({ ok: true, copy: 'kept' });
    open('skill', {
      installed: true,
      state: 'active',
      version: 1,
      targetId: 'copy',
      updateAvailable: true,
    });

    expect(await screen.findByText(en.com_marketplace_no_create_skill)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Update' })).toBeDisabled();

    await userEvent.click(screen.getByRole('button', { name: 'Uninstall' }));
    expect(screen.getByRole('checkbox', { name: en.com_marketplace_delete_copy })).toBeDisabled();
    expect(screen.getByText(en.com_marketplace_no_delete_copy)).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: en.com_marketplace_uninstall_keep }));

    expect(await screen.findByText(en.com_marketplace_uninstalled)).toBeInTheDocument();
    expect(service.uninstallListing).toHaveBeenCalledWith(
      'l1',
      expect.objectContaining({ deleteCopy: false }),
    );
  });

  /* `installable` is a status read before the right went. */
  it.each(['unavailable', 'installable'] as const)(
    'names the right an %s dependency needs',
    async (state) => {
      service.getRole.mockResolvedValue(role([PermissionTypes.SKILLS]));
      open('agent', { requirements: [{ listingId: 'dep', kind: 'skill', minVersion: 1, state }] });

      expect(await screen.findByText(en.com_marketplace_no_create_skill)).toBeVisible();
      expect(screen.getByRole('button', { name: 'Install' })).toBeDisabled();
    },
  );

  it('reads the dependencies again when their right is given', async () => {
    const dep = { listingId: 'dep', kind: 'skill', minVersion: 1 };
    service.getRole.mockResolvedValue(role([PermissionTypes.SKILLS]));
    open('agent', { requirements: [{ ...dep, state: 'unavailable' }] });
    expect(await screen.findByText(en.com_marketplace_no_create_skill)).toBeVisible();

    service.getRole.mockResolvedValue(role());
    service.getListingInstall.mockResolvedValue({
      installed: false,
      updateAvailable: false,
      requirements: [{ ...dep, state: 'installable', versionId: 'dep-v1' }],
    });
    const reads = service.getListingInstall.mock.calls.length;
    returnToTab();

    await waitFor(() => expect(service.getListingInstall.mock.calls.length).toBeGreaterThan(reads));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Install' })).toBeEnabled());
  });

  it('does not let a status read from before the right answer for it', async () => {
    const dep = { listingId: 'dep', kind: 'skill', minVersion: 1 };
    service.getRole.mockResolvedValue(role([PermissionTypes.SKILLS]));
    const client = open('agent', { requirements: [{ ...dep, state: 'unavailable' }] });
    expect(await screen.findByText(en.com_marketplace_no_create_skill)).toBeVisible();

    /* A read still on its way when the right is given. */
    service.getListingInstall.mockReturnValueOnce(new Promise(() => undefined));
    act(() => {
      void client.refetchQueries([QueryKeys.listingInstall]);
    });
    service.getListingInstall.mockResolvedValue({
      installed: false,
      updateAvailable: false,
      requirements: [{ ...dep, state: 'installable', versionId: 'dep-v1' }],
    });
    service.getRole.mockResolvedValue(role());
    returnToTab();

    const install = await screen.findByRole('button', { name: 'Install' });
    await waitFor(() => expect(install).toBeEnabled());
    await userEvent.click(install);
    await waitFor(() => {
      const [, confirm] = screen.getAllByRole('button', { name: 'Install', hidden: true });
      expect(confirm).toBeEnabled();
    });
  });
});
