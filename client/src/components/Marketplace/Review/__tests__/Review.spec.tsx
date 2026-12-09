import userEvent from '@testing-library/user-event';
import { dataService } from 'librechat-data-provider';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TReviewQueueItem } from 'librechat-data-provider';
import Review from '../index';

const mockConfig = { current: { marketplaceModerator: true } };

jest.mock('~/hooks', () => ({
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
      rejectListingVersion: jest.fn(),
    },
  };
});

const getReviewQueue = dataService.getReviewQueue as jest.Mock;
const rejectListingVersion = dataService.rejectListingVersion as jest.Mock;

const item: TReviewQueueItem = {
  versionId: 'v2',
  version: 2,
  card: { name: 'Shell helper', summary: 'Runs things', category: 'code', tags: [] },
  capabilities: ['network:example.com', 'executableFiles'],
  added: ['executableFiles'],
  scanWarnings: [],
  listing: { id: 'l1', kind: 'skill', slug: 'shell', state: 'published', reports: 0 },
  author: { id: 'u1', name: 'Ada' },
  selfReview: false,
};

function renderAt(path = '/workspace/marketplace/v2/review') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/workspace/marketplace/v2/review" element={<Review />} />
          <Route path="/workspace/marketplace/v2" element={<div data-testid="browse" />} />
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
  });

  it('sends a caller without the moderation capability back to the marketplace', () => {
    mockConfig.current = { marketplaceModerator: false };
    renderAt();
    expect(screen.getByTestId('browse')).toBeInTheDocument();
    expect(getReviewQueue).not.toHaveBeenCalled();
  });

  it('refuses a rejection until the author is told why', async () => {
    rejectListingVersion.mockResolvedValue({ ok: true });
    renderAt();
    await userEvent.click(await screen.findByRole('button', { name: 'com_ui_reject' }));

    const confirm = (await screen.findAllByRole('button', { name: 'com_ui_reject' })).at(-1)!;
    expect(confirm).toBeDisabled();

    await userEvent.type(screen.getByRole('textbox'), 'Leaks a host');
    expect(confirm).toBeEnabled();
    await userEvent.click(confirm);
    await waitFor(() =>
      expect(rejectListingVersion).toHaveBeenCalledWith('v2', { notes: 'Leaks a host' }),
    );
  });
});
