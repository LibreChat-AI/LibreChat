import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryKeys, dataService } from 'librechat-data-provider';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TReviewQueueItem } from 'librechat-data-provider';
import Review from '../index';

const mockConfig: {
  current: {
    marketplaceModerator: boolean;
    interface?: { marketplace?: { retryDelaysMs?: number[] } };
  };
} = { current: { marketplaceModerator: true } };

/** The page's frame is real; only the chat it hosts for prompt previews is left out. */
jest.mock('~/components/Workspace/Host', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => children,
}));

jest.mock('~/hooks', () => ({
  usePageTitle: jest.fn(),
  useLocalize: () => (key: string) => key,
}));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: mockConfig.current, isLoading: false }),
}));
jest.mock('~/hooks/Nav/useDrawerViewport', () => ({ __esModule: true, default: () => false }));
jest.mock('~/components/Chat/Menus/OpenSidebar', () => ({ __esModule: true, default: () => null }));
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getReviewQueue: jest.fn(),
      getReviewVersion: jest.fn(),
      getIncompleteListingJobs: jest.fn(),
      getListingJobs: jest.fn(),
      retryListingJob: jest.fn(),
      rejectListingVersion: jest.fn(),
    },
  };
});

const getReviewQueue = dataService.getReviewQueue as jest.Mock;
const getReviewVersion = dataService.getReviewVersion as jest.Mock;
const getIncompleteListingJobs = dataService.getIncompleteListingJobs as jest.Mock;
const getListingJobs = dataService.getListingJobs as jest.Mock;
const retryListingJob = dataService.retryListingJob as jest.Mock;
const rejectListingVersion = dataService.rejectListingVersion as jest.Mock;

const item: TReviewQueueItem = {
  versionId: 'v2',
  version: 2,
  card: { name: 'Shell helper', summary: 'Runs things', category: 'code', tags: [] },
  capabilities: ['network:example.com', 'executableFiles'],
  added: ['executableFiles'],
  scanWarnings: [],
  listing: { id: 'l1', kind: 'skill', slug: 'shell', state: 'published', reports: 0 },
  author: { id: 'a', name: 'Ada' },
  selfReview: false,
};

function renderAt(
  path = '/workspace/marketplace/review',
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/workspace/marketplace/review" element={<Review />} />
          <Route path="/workspace/marketplace" element={<div data-testid="browse" />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('Review queue', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockConfig.current = { marketplaceModerator: true };
    getReviewQueue.mockResolvedValue({ items: [item], nextCursor: null });
    getIncompleteListingJobs.mockResolvedValue({ items: [], nextCursor: null });
    getReviewVersion.mockResolvedValue({
      ...item,
      state: 'pending',
      payload: {},
      files: [],
      listing: { id: 'l1', kind: 'skill', slug: 'shell', state: 'published' },
    });
  });

  it('sends a caller without the moderation capability back to the marketplace', () => {
    mockConfig.current = { marketplaceModerator: false };
    renderAt();
    expect(screen.getByTestId('browse')).toBeInTheDocument();
    expect(getReviewQueue).not.toHaveBeenCalled();
  });

  it('leaves the retry of a failed queue to the person where set so', async () => {
    mockConfig.current = {
      marketplaceModerator: true,
      interface: { marketplace: { retryDelaysMs: [] } },
    };
    getReviewQueue.mockRejectedValue({ response: { status: 500 } });
    renderAt();

    expect(await screen.findByRole('alert')).toHaveTextContent('com_marketplace_review_error');
    expect(screen.queryByText('com_agents_error_retry_countdown')).not.toBeInTheDocument();
  });

  it('says before the decision that approving opens the listing to all users', async () => {
    getReviewQueue.mockResolvedValue({
      items: [{ ...item, audience: 'tenant' }],
      nextCursor: null,
    });
    renderAt();
    await userEvent.click(
      await screen.findByRole('button', { name: 'com_marketplace_review_item' }),
    );
    expect(await screen.findByText('com_marketplace_audience_tenant')).toBeInTheDocument();
  });

  it('refuses a rejection until the author is told why', async () => {
    rejectListingVersion.mockResolvedValue({ ok: true });
    renderAt();
    await userEvent.click(
      await screen.findByRole('button', { name: 'com_marketplace_review_item' }),
    );
    await userEvent.click(await screen.findByRole('button', { name: 'com_ui_reject' }));

    const confirm = await screen.findByRole('button', { name: 'com_marketplace_reject_version' });
    expect(confirm).toBeDisabled();

    await userEvent.type(screen.getByRole('textbox'), 'Leaks a host');
    expect(confirm).toBeEnabled();
    await userEvent.click(confirm);
    await waitFor(() =>
      expect(rejectListingVersion).toHaveBeenCalledWith('v2', { notes: 'Leaks a host' }),
    );
  });

  it('starts over at the content when a dismissed review is opened again', async () => {
    renderAt();
    const row = await screen.findByRole('button', { name: 'com_marketplace_review_item' });
    await userEvent.click(row);
    await userEvent.click(await screen.findByRole('button', { name: 'com_ui_reject' }));
    await userEvent.type(await screen.findByRole('textbox'), 'Leaks a host');
    await userEvent.keyboard('{Escape}');
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: 'com_marketplace_reject_version' }),
      ).not.toBeInTheDocument(),
    );

    await userEvent.click(row);
    expect(await screen.findByRole('button', { name: 'com_ui_reject' })).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'com_marketplace_reject_version' }),
    ).not.toBeInTheDocument();
  });

  it('offers Approve only once the version it approves has loaded', async () => {
    getReviewVersion.mockRejectedValueOnce(new Error('unavailable'));
    renderAt();
    await userEvent.click(
      await screen.findByRole('button', { name: 'com_marketplace_review_item' }),
    );

    expect(await screen.findByText('com_marketplace_content_error')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_approve' })).toBeDisabled();

    await userEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'com_ui_approve' })).toBeEnabled(),
    );
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_approve' }));
    expect(
      await screen.findByRole('button', { name: 'com_marketplace_approve_version' }),
    ).toBeEnabled();
  });

  it.each(['retained', 'evicted'])(
    'refreshes copies when returning after completion with the job feed %s',
    async (cache) => {
      const client = new QueryClient();
      client.setQueryData([QueryKeys.skillStates], {});
      client.setQueryData([QueryKeys.incompleteListingJobs], {
        pages: [{ items: [{ id: 'j1', state: 'running' }], nextCursor: null }],
        pageParams: [undefined],
      });
      if (cache === 'evicted') {
        client.removeQueries([QueryKeys.incompleteListingJobs]);
      }
      renderAt(undefined, client);
      await waitFor(() =>
        expect(client.getQueryState([QueryKeys.skillStates])?.isInvalidated).toBe(true),
      );
    },
  );

  it('lists a failed takedown the feeds leave out, with a retry', async () => {
    const job = { type: 'takedown', state: 'failed', disableCopies: true, attempts: 3 };
    getIncompleteListingJobs.mockResolvedValue({
      items: [
        {
          ...job,
          id: 'j1',
          listing: {
            id: 'gone',
            kind: 'skill',
            slug: 'gone',
            card: { ...item.card, name: 'Gone' },
          },
        },
      ],
      nextCursor: null,
    });
    getListingJobs.mockRejectedValue(new Error('history unavailable'));
    retryListingJob.mockResolvedValue({ ok: true });
    renderAt();

    expect(await screen.findByText('Gone')).toBeInTheDocument();
    expect(await screen.findByText('com_marketplace_job_failed')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'com_marketplace_takedown_retry' }));
    await waitFor(() => expect(retryListingJob).toHaveBeenCalledWith('gone'));
  });
});
