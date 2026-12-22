import React from 'react';
import { renderHook, act, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TInsightsParams, TInsightsResponse } from 'librechat-data-provider';
import { useInsightsQuery } from '../queries';

const mockGetInsights = jest.fn();

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: { getInsights: (params: unknown) => mockGetInsights(params) },
}));

const answer = (range: string) =>
  ({ scope: 'all', range: { from: range } }) as unknown as TInsightsResponse;

describe('useInsightsQuery', () => {
  it('shows the latest selection even when an earlier one answers last', async () => {
    const pending = new Map<string, (value: TInsightsResponse) => void>();
    mockGetInsights.mockImplementation(
      (params?: TInsightsParams) =>
        new Promise((resolve) => pending.set(params?.range ?? '', resolve)),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const { result, rerender } = renderHook(
      ({ range }: { range: TInsightsParams['range'] }) => useInsightsQuery({ range }),
      { wrapper, initialProps: { range: '24h' } },
    );

    rerender({ range: '30d' });
    await waitFor(() => expect(pending.has('30d')).toBe(true));
    await act(async () => pending.get('30d')?.(answer('30d')));
    await act(async () => pending.get('24h')?.(answer('24h')));

    await waitFor(() => expect(result.current.data?.range.from).toBe('30d'));
    expect(result.current.isPreviousData).toBe(false);
  });
});
