import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { dataService } from 'librechat-data-provider';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TReviewQueueItem } from 'librechat-data-provider';
import ModerationActions, { JobStatus } from '../Actions';
import Reported from '../Reported';
import Item from '../Item';

let mockDelays: number[] | undefined;
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));
jest.mock('~/data-provider', () => ({
  ...jest.requireActual('~/data-provider'),
  useGetAgentCategoriesQuery: () => ({ data: [] }),
  useGetStartupConfig: () => ({
    data: { interface: { marketplace: { retryDelaysMs: mockDelays } } },
  }),
}));
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getReviewVersion: jest.fn(),
      getReviewVersionFile: jest.fn(),
      getReportedListings: jest.fn(),
      getListingReports: jest.fn(),
      getListingJobs: jest.fn(),
    },
  };
});

const service = dataService as unknown as Record<string, jest.Mock>;

const item: TReviewQueueItem = {
  versionId: 'v2',
  version: 2,
  card: { name: 'Shell helper', summary: 'Runs things', category: 'code', tags: [] },
  capabilities: [],
  added: [],
  scanWarnings: [],
  listing: { id: 'l1', kind: 'skill', slug: 'shell', state: 'published', reports: 0 },
  author: null,
  selfReview: false,
};

function renderWithClient(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('Moderation screens', () => {
  beforeEach(() => jest.clearAllMocks());

  it('shows the skill body and loads a bundled file only when it is opened', async () => {
    service.getReviewVersion.mockResolvedValue({
      ...item,
      state: 'pending',
      payload: { name: 'shell', description: 'Runs things', body: 'Run rm -rf carefully' },
      files: [{ path: 'scripts/run.sh', size: 12 }],
      listing: { id: 'l1', kind: 'skill', slug: 'shell', state: 'published' },
    });
    service.getReviewVersionFile.mockResolvedValue({ path: 'scripts/run.sh', content: 'echo hi' });
    renderWithClient(
      <table>
        <tbody>
          <Item item={item} now={Date.now()} />
        </tbody>
      </table>,
    );

    await userEvent.click(screen.getByRole('button', { name: 'com_marketplace_review_item' }));
    expect(await screen.findByText('Run rm -rf carefully')).toBeInTheDocument();
    expect(service.getReviewVersionFile).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: /scripts\/run\.sh/ }));
    expect(await screen.findByText('echo hi')).toBeInTheDocument();
    expect(service.getReviewVersionFile).toHaveBeenCalledWith('v2', 'scripts/run.sh');
  });

  it("lists reported listings and reads a listing's reports on demand", async () => {
    service.getReportedListings.mockResolvedValue({
      items: [
        {
          id: 'l1',
          kind: 'skill',
          slug: 'shell',
          state: 'published',
          card: item.card,
          reports: 3,
        },
      ],
      nextCursor: null,
    });
    service.getListingReports.mockResolvedValue({
      items: [
        { reason: 'malicious', note: 'It deletes files', reportedAt: '2026-12-01T00:00:00.000Z' },
      ],
      nextCursor: null,
    });
    renderWithClient(<Reported />);

    expect(await screen.findByText('Shell helper')).toBeInTheDocument();
    expect(service.getListingReports).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'com_marketplace_review_item' }));
    expect(await screen.findByText('It deletes files')).toBeInTheDocument();
    expect(screen.getByText('com_marketplace_reason_malicious')).toBeInTheDocument();
  });

  it('leaves the retry of failed reports to the person where set so', async () => {
    mockDelays = [];
    service.getReportedListings.mockRejectedValue({ response: { status: 500 } });
    renderWithClient(<Reported />);

    expect(await screen.findByRole('alert')).toHaveTextContent('com_marketplace_reported_error');
    expect(screen.queryByText('com_agents_error_retry_countdown')).not.toBeInTheDocument();
  });

  it('offers Restore for a removed listing but not for a removed MCP server listing', () => {
    const removed = (kind: 'skill' | 'mcpServer') => (
      <ModerationActions
        id="l1"
        name="Tracker"
        slug="tracker"
        state="removed"
        kind={kind}
        part="buttons"
      />
    );
    const skill = renderWithClient(removed('skill'));
    expect(screen.getByRole('button', { name: 'com_marketplace_restore' })).toBeInTheDocument();
    skill.unmount();

    renderWithClient(removed('mcpServer'));
    expect(
      screen.queryByRole('button', { name: 'com_marketplace_restore' }),
    ).not.toBeInTheDocument();
  });

  it('offers a retry when the takedown status cannot be loaded', async () => {
    service.getListingJobs.mockRejectedValueOnce(new Error('down'));
    service.getListingJobs.mockResolvedValueOnce([{ type: 'takedown', state: 'running' }]);
    renderWithClient(<JobStatus id="l1" enabled />);

    expect(await screen.findByText('com_marketplace_error_job_status')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(await screen.findByText('com_marketplace_job_running')).toBeInTheDocument();
  });

  it('drops a file load error at once when switching files and omits Retry on 404', async () => {
    service.getReviewVersion.mockResolvedValue({
      ...item,
      state: 'pending',
      payload: { name: 'shell', description: 'Runs things', body: 'echo' },
      files: [
        { path: 'scripts/broken.sh', size: 10 },
        { path: 'scripts/ok.sh', size: 10 },
      ],
      listing: { id: 'l1', kind: 'skill', slug: 'shell', state: 'published' },
    });
    service.getReviewVersionFile
      .mockRejectedValueOnce(
        Object.assign(new Error('404'), { isAxiosError: true, response: { status: 404 } }),
      )
      .mockResolvedValueOnce({ path: 'scripts/ok.sh', content: 'echo ok' });
    renderWithClient(
      <table>
        <tbody>
          <Item item={item} now={Date.now()} />
        </tbody>
      </table>,
    );

    await userEvent.click(screen.getByRole('button', { name: 'com_marketplace_review_item' }));
    await userEvent.click(await screen.findByRole('button', { name: /scripts\/broken\.sh/ }));
    expect(await screen.findByText('com_marketplace_content_file_error')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /scripts\/ok\.sh/ }));
    expect(screen.queryByText('com_marketplace_content_file_error')).not.toBeInTheDocument();
    expect(await screen.findByText('echo ok')).toBeInTheDocument();
  });

  it('keeps loaded reports on later-page failure and retries only the failed page', async () => {
    service.getReportedListings.mockResolvedValue({
      items: [
        { id: 'l1', kind: 'skill', slug: 'shell', state: 'published', card: item.card, reports: 2 },
      ],
      nextCursor: null,
    });
    service.getListingReports
      .mockResolvedValueOnce({
        items: [{ reason: 'malicious', note: 'First report', reportedAt: '2026-12-01T00:00:00Z' }],
        nextCursor: 'r2',
      })
      .mockRejectedValueOnce(new Error('page 2 failed'))
      .mockResolvedValueOnce({
        items: [{ reason: 'broken', note: 'Second report', reportedAt: '2026-12-02T00:00:00Z' }],
        nextCursor: null,
      });
    renderWithClient(<Reported />);
    await userEvent.click(
      await screen.findByRole('button', { name: 'com_marketplace_review_item' }),
    );
    await screen.findByText('First report');

    await userEvent.click(screen.getByRole('button', { name: 'com_ui_load_more' }));
    expect(await screen.findByText('com_marketplace_reports_error')).toBeInTheDocument();
    expect(screen.getByText('First report')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(await screen.findByText('Second report')).toBeInTheDocument();
    expect(service.getListingReports).toHaveBeenLastCalledWith('l1', 'r2');
  });
});
