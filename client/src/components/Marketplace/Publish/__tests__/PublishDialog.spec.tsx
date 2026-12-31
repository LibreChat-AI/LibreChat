import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { render, screen, waitFor } from '@testing-library/react';
import { dataService, Permissions } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import PublishDialog from '../PublishDialog';

const mockShareEveryone = { current: true };
const mockGrant = jest.fn();
const mockPeoplePicker = { current: true };

jest.mock('~/hooks', () => ({
  useAuthContext: () => ({ user: undefined }),
  useLocalize: () => (key: string) => key,
  useShareScopes: () => ({ types: mockPeoplePicker.current ? ['user'] : [] }),
  useHasAccess: ({ permission }: { permission: string }) =>
    permission === 'SHARE_PUBLIC' ? mockShareEveryone.current : true,
}));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { marketplaceV2: true } }),
}));
jest.mock('librechat-data-provider/react-query', () => ({
  useUpdateResourcePermissionsMutation: () => ({ mutateAsync: mockGrant, isLoading: false }),
}));
jest.mock('~/components/Sharing', () => ({ GenericGrantAccessDialog: () => null }));
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      publishListing: jest.fn(),
      publishListingVersion: jest.fn(),
      previewListing: jest.fn(),
      previewListingVersion: jest.fn(),
    },
  };
});

const publishListing = dataService.publishListing as jest.Mock;
const publishVersion = dataService.publishListingVersion as jest.Mock;
const previewListing = dataService.previewListing as jest.Mock;
const previewVersion = dataService.previewListingVersion as jest.Mock;

const preview = (warnings: Array<{ path: string; rule: string }> = [], published = false) => ({
  dryRun: true,
  published,
  digest: 'digest-1',
  payload: { name: 'Helper' },
  capabilities: ['modelInvocation'],
  files: [{ path: 'notes/guide.md', size: 2048 }],
  warnings,
});

function renderDialog() {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  return render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <PublishDialog
          kind="skill"
          sourceId="skill-1"
          name="Helper"
          open
          onOpenChange={jest.fn()}
        />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

async function toVisibility() {
  await userEvent.click(await screen.findByRole('button', { name: 'com_ui_continue' }));
  const next = await screen.findByRole('button', { name: 'com_ui_continue' });
  await waitFor(() => expect(next).toBeEnabled());
  await userEvent.click(next);
}

describe('PublishDialog', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockShareEveryone.current = true;
    previewListing.mockResolvedValue(preview());
  });

  it('shows the dry run before anything is stored and holds the submit until its warnings are acknowledged', async () => {
    previewListing.mockResolvedValue(preview([{ path: 'body', rule: 'high-entropy' }]));
    publishListing.mockResolvedValue({
      listingId: 'l1',
      slug: 'helper',
      versionId: 'v1',
      version: 1,
      reviewState: 'pending',
      listingState: 'pending',
      capabilities: [],
      warnings: [],
    });
    renderDialog();
    await userEvent.click(await screen.findByRole('button', { name: 'com_ui_continue' }));

    expect(await screen.findByText('body (high-entropy)')).toBeInTheDocument();
    expect(publishListing).not.toHaveBeenCalled();
    const next = screen.getByRole('button', { name: 'com_ui_continue' });
    expect(next).toBeDisabled();

    await userEvent.click(screen.getByRole('checkbox'));
    expect(next).toBeEnabled();
    await userEvent.click(next);
    await userEvent.click(screen.getByRole('button', { name: 'com_marketplace_submit_listing' }));

    await waitFor(() => expect(publishListing).toHaveBeenCalledTimes(1));
    expect(publishListing.mock.calls[0][0].acknowledgeWarnings).toBe(true);
    expect(publishListing.mock.calls[0][0].previewDigest).toBe('digest-1');
    expect(await screen.findByText('com_marketplace_result_pending')).toBeInTheDocument();
  });

  it('returns to the review with a notice when the source changed after the preview', async () => {
    publishListing.mockRejectedValue({
      response: { data: { code: 'LISTING_PREVIEW_CHANGED' } },
    });
    renderDialog();
    await toVisibility();
    await userEvent.click(screen.getByRole('button', { name: 'com_marketplace_submit_listing' }));

    expect(await screen.findByText('com_marketplace_error_preview_changed')).toBeInTheDocument();
    await waitFor(() => expect(previewListing).toHaveBeenCalledTimes(2));
  });

  describe('changelog edits on the version review', () => {
    const listed = () => {
      previewListing.mockRejectedValue({
        response: { data: { code: 'LISTING_ALREADY_LISTED', listingId: 'l9' } },
      });
      previewVersion.mockResolvedValue(preview([], true));
    };
    const toVersionReview = async () => {
      renderDialog();
      await userEvent.click(await screen.findByRole('button', { name: 'com_ui_continue' }));
      await waitFor(() => expect(previewVersion).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect(
          screen.getByRole('button', { name: 'com_marketplace_submit_version' }),
        ).toBeEnabled(),
      );
      return screen.getByLabelText('com_marketplace_changelog_optional');
    };

    it('previews the version again with the edited changelog', async () => {
      listed();
      const field = await toVersionReview();
      await userEvent.type(field, 'Fixed');

      await waitFor(() => expect(previewVersion).toHaveBeenCalledTimes(2), { timeout: 3000 });
      expect(previewVersion.mock.calls[1][1].changelog).toBe('Fixed');
    });

    it('previews again when an edit is reverted before the debounce fires', async () => {
      listed();
      const field = await toVersionReview();
      await userEvent.type(field, 'a');
      await userEvent.clear(field);

      await waitFor(() => expect(previewVersion.mock.calls.length).toBeGreaterThan(1), {
        timeout: 3000,
      });
      expect(previewVersion.mock.calls.at(-1)?.[1].changelog).toBeUndefined();
      await waitFor(() =>
        expect(
          screen.getByRole('button', { name: 'com_marketplace_submit_version' }),
        ).toBeEnabled(),
      );
    });
  });

  it('previews an already listed source as a new version, leaving the prefilled card out', async () => {
    previewListing.mockRejectedValue({
      response: { data: { code: 'LISTING_ALREADY_LISTED', listingId: 'l9' } },
    });
    renderDialog();
    await userEvent.click(await screen.findByRole('button', { name: 'com_ui_continue' }));

    await waitFor(() => expect(previewVersion).toHaveBeenCalledTimes(1));
    expect(previewVersion.mock.calls[0][0]).toBe('l9');
    expect(previewVersion.mock.calls[0][1].card.name).toBeUndefined();
  });

  it('submits a category typed before the source turned out to be listed, as previewed', async () => {
    previewListing.mockRejectedValue({
      response: { data: { code: 'LISTING_ALREADY_LISTED', listingId: 'l9' } },
    });
    previewVersion.mockResolvedValue({
      ...preview([], true),
      card: { name: 'Helper', summary: '', category: 'research', tags: [] },
    });
    publishVersion.mockResolvedValue({
      listingId: 'l9',
      slug: 'helper',
      versionId: 'v2',
      version: 2,
      reviewState: 'pending',
      listingState: 'published',
      capabilities: [],
      warnings: [],
    });
    renderDialog();
    await userEvent.type(await screen.findByLabelText('com_ui_category'), 'research');
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_continue' }));
    const submit = await screen.findByRole('button', { name: 'com_marketplace_submit_version' });
    await waitFor(() => expect(submit).toBeEnabled());
    await userEvent.click(submit);

    await waitFor(() => expect(publishVersion).toHaveBeenCalledTimes(1));
    expect(previewVersion.mock.calls[0][1].card.category).toBe('research');
    expect(publishVersion.mock.calls[0][1].card.category).toBe('research');
    expect(publishVersion.mock.calls[0][1].audience).toBeUndefined();
  });

  it('clears a category emptied after the source turned out to be listed', async () => {
    previewListing.mockRejectedValue({
      response: { data: { code: 'LISTING_ALREADY_LISTED', listingId: 'l9' } },
    });
    previewVersion.mockResolvedValue({
      ...preview([], true),
      card: { name: 'Helper', summary: '', category: 'research', tags: [] },
    });
    renderDialog();
    const field = await screen.findByLabelText('com_ui_category');
    await userEvent.type(field, 'research');
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_continue' }));
    await waitFor(() => expect(previewVersion).toHaveBeenCalledTimes(1));
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_back' }));
    await userEvent.clear(await screen.findByLabelText('com_ui_category'));
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_continue' }));

    await waitFor(() => expect(previewVersion).toHaveBeenCalledTimes(2));
    expect(previewVersion.mock.calls[1][1].card.category).toBe('');
  });

  it('shows the card the server will store, not the source-derived draft', async () => {
    previewListing.mockRejectedValue({
      response: { data: { code: 'LISTING_ALREADY_LISTED', listingId: 'l9' } },
    });
    previewVersion.mockResolvedValue({
      ...preview([], true),
      card: { name: 'Stored name', summary: '', category: 'code', tags: ['kept-tag'] },
    });
    renderDialog();
    await userEvent.click(await screen.findByRole('button', { name: 'com_ui_continue' }));

    expect(await screen.findByText('Stored name')).toBeInTheDocument();
    expect(screen.getByText('kept-tag')).toBeInTheDocument();
  });

  it('offers everyone in the tenant only to a role that may share with everyone', async () => {
    mockShareEveryone.current = false;
    const first = renderDialog();
    await toVisibility();
    expect(screen.getByRole('radio', { name: /visibility_shared$/ })).toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: /visibility_tenant$/ })).not.toBeInTheDocument();
    first.unmount();

    mockShareEveryone.current = true;
    renderDialog();
    await toVisibility();
    expect(screen.getByRole('radio', { name: /visibility_tenant$/ })).toBeInTheDocument();
    expect(Permissions.SHARE_PUBLIC).toBe('SHARE_PUBLIC');
  });

  it('keeps the dialog open on the failure and a retry when sharing with everyone fails', async () => {
    mockGrant.mockRejectedValue(new Error('grant failed'));
    publishListing.mockResolvedValue({
      listingId: 'l1',
      slug: 'helper',
      reviewState: 'approved',
      listingState: 'published',
      shared: false,
      capabilities: [],
    });
    renderDialog();
    await toVisibility();
    await userEvent.click(screen.getByRole('radio', { name: /visibility_tenant$/ }));
    await userEvent.click(screen.getByRole('button', { name: 'com_marketplace_submit_listing' }));

    expect(await screen.findByText('com_marketplace_share_failed')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_done' })).not.toBeInTheDocument();
    mockGrant.mockResolvedValue(undefined);
    await userEvent.click(screen.getByRole('button', { name: 'com_marketplace_share_retry' }));
    expect(await screen.findByRole('button', { name: 'com_ui_done' })).toBeEnabled();
  });

  it('asks for the audience again when a listing never approved is resubmitted', async () => {
    previewListing.mockRejectedValue({
      response: { data: { code: 'LISTING_ALREADY_LISTED', listingId: 'l9' } },
    });
    previewVersion.mockResolvedValue(preview());
    publishVersion.mockResolvedValue({
      listingId: 'l9',
      slug: 'helper',
      reviewState: 'pending',
      listingState: 'pending',
      capabilities: [],
    });
    renderDialog();
    await toVisibility();
    await userEvent.click(screen.getByRole('radio', { name: /visibility_tenant$/ }));
    await userEvent.click(screen.getByRole('button', { name: 'com_marketplace_submit_version' }));

    expect(await screen.findByText('com_marketplace_result_version_pending')).toBeInTheDocument();
    expect(publishVersion.mock.calls[0][1].audience).toBe('tenant');
  });

  it('offers a shared audience only to a role with people-picker access', async () => {
    mockPeoplePicker.current = false;
    const first = renderDialog();
    await toVisibility();
    expect(screen.queryByRole('radio', { name: /visibility_shared$/ })).not.toBeInTheDocument();
    first.unmount();

    mockPeoplePicker.current = true;
    renderDialog();
    await toVisibility();
    expect(screen.getByRole('radio', { name: /visibility_shared$/ })).toBeInTheDocument();
  });

  it('retries a transient preview failure with the current draft', async () => {
    previewListing.mockRejectedValueOnce({ response: { data: {} } });
    renderDialog();
    await userEvent.click(await screen.findByRole('button', { name: 'com_ui_continue' }));

    await userEvent.click(
      await screen.findByRole('button', { name: 'com_marketplace_retry_preview' }),
    );

    expect(await screen.findByText('notes/guide.md')).toBeInTheDocument();
    expect(previewListing).toHaveBeenCalledTimes(2);
  });

  it('shows the only allowed audience as text instead of a choice', async () => {
    mockShareEveryone.current = false;
    mockPeoplePicker.current = false;
    renderDialog();
    await toVisibility();

    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    expect(screen.getAllByText('com_marketplace_visibility_private').length).toBeGreaterThan(0);
    mockPeoplePicker.current = true;
  });

  it('starts from the details step when the dialog is reopened', async () => {
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const ui = (open: boolean) => (
      <QueryClientProvider client={client}>
        <PublishDialog
          kind="skill"
          sourceId="skill-1"
          name="Helper"
          open={open}
          onOpenChange={jest.fn()}
        />
      </QueryClientProvider>
    );
    const view = render(ui(true));
    await userEvent.click(await screen.findByRole('button', { name: 'com_ui_continue' }));
    expect(await screen.findByText('notes/guide.md')).toBeInTheDocument();

    view.rerender(ui(false));
    view.rerender(ui(true));
    expect(await screen.findByRole('textbox', { name: /name/i })).toBeInTheDocument();
    expect(screen.queryByText('notes/guide.md')).not.toBeInTheDocument();
  });

  it('omits Retry preview on 403/404, shows refresh hint after a failed retry, and clears error on Back', async () => {
    for (const status of [403, 404]) {
      previewListing.mockRejectedValueOnce(
        Object.assign(new Error(`HTTP ${status}`), { isAxiosError: true, response: { status } }),
      );
      const view = renderDialog();
      await userEvent.click(await screen.findByRole('button', { name: 'com_ui_continue' }));
      expect(await screen.findByText('com_marketplace_preview_error')).toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: 'com_marketplace_retry_preview' }),
      ).not.toBeInTheDocument();
      view.unmount();
    }

    previewListing
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('still offline'))
      .mockResolvedValueOnce(preview());
    renderDialog();
    await userEvent.click(await screen.findByRole('button', { name: 'com_ui_continue' }));
    const retry = await screen.findByRole('button', { name: 'com_marketplace_retry_preview' });
    expect(screen.queryByText('Try refreshing the page')).not.toBeInTheDocument();

    await userEvent.click(retry);
    expect(await screen.findByText('Try refreshing the page')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'com_marketplace_retry_preview' }),
    ).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'com_ui_back' }));
    expect(screen.queryByText('com_marketplace_preview_error')).not.toBeInTheDocument();
  });

  it('keeps the dialog open and draft intact when publishing fails', async () => {
    publishListing.mockRejectedValueOnce(new Error('server error'));
    const onOpenChange = jest.fn();
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    render(
      <MemoryRouter>
        <QueryClientProvider client={client}>
          <PublishDialog
            kind="skill"
            sourceId="skill-1"
            name="Helper"
            open
            onOpenChange={onOpenChange}
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );
    await userEvent.type(await screen.findByLabelText('com_ui_category'), 'ops');
    await toVisibility();
    await userEvent.click(screen.getByRole('button', { name: 'com_marketplace_submit_listing' }));

    expect(await screen.findByText('com_marketplace_result_failed')).toBeInTheDocument();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(screen.getByRole('button', { name: 'com_marketplace_submit_listing' })).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_back' }));
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_back' }));
    expect(screen.getByLabelText('com_ui_category')).toHaveValue('ops');
  });
});
