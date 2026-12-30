import { createElement } from 'react';
import { dataService } from 'librechat-data-provider';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useListingsInfiniteQuery } from '../queries';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      listListings: jest.fn(),
    },
  };
});

const listListings = dataService.listListings as jest.MockedFunction<
  typeof dataService.listListings
>;

describe('useListingsInfiniteQuery', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('skips automatic retries on 409 while keeping default retries for other errors', async () => {
    const createWrapper = () => {
      const client = new QueryClient({
        defaultOptions: { queries: { retryDelay: 0 } },
        logger: { log: console.log, warn: console.warn, error: () => {} },
      });
      return function Wrapper({ children }: { children: ReactNode }) {
        return createElement(QueryClientProvider, { client }, children);
      };
    };

    listListings.mockRejectedValue(
      Object.assign(new Error('Conflict'), {
        isAxiosError: true,
        response: { status: 409, data: { code: 'cursor_ordering_mismatch' } },
      }),
    );
    const conflict = renderHook(() => useListingsInfiniteQuery({ sort: 'newest' }), {
      wrapper: createWrapper(),
    });
    await waitFor(() => expect(conflict.result.current.isError).toBe(true));
    expect(listListings).toHaveBeenCalledTimes(1);

    listListings.mockClear();
    listListings.mockRejectedValue(
      Object.assign(new Error('Unavailable'), {
        isAxiosError: true,
        response: { status: 503 },
      }),
    );
    const transient = renderHook(() => useListingsInfiniteQuery({ sort: 'popular' }), {
      wrapper: createWrapper(),
    });
    await waitFor(() => expect(transient.result.current.isError).toBe(true));
    expect(listListings).toHaveBeenCalledTimes(4);
  });
});
