import { dataService } from 'librechat-data-provider';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TArtifactReport } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import { useReportArtifactMutation } from '../mutations';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService, reportArtifact: jest.fn() } };
});
const send = jest.mocked(dataService.reportArtifact);

const reportOf = (status: 'ok' | 'timeout'): TArtifactReport => ({
  status,
  errors: [],
  violations: [],
  failedRequests: [],
  renderId: 'render-1',
});

const mount = (id: string, version: number) => {
  const client = new QueryClient({ logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(() => useReportArtifactMutation(id, version), { wrapper }).result;
};

/** Requests that end when the test says so. */
const hold = () => {
  const ends: { done: () => void; fail: () => void }[] = [];
  send.mockImplementation(
    () =>
      new Promise((resolve, reject) =>
        ends.push({ done: () => resolve(undefined), fail: () => reject(new Error('lost')) }),
      ),
  );
  return ends;
};

beforeEach(() => send.mockReset());

describe('useReportArtifactMutation', () => {
  it.each(['done', 'fail'] as const)(
    'sends a report once the one before it is over (%s), as the last one stays',
    async (end) => {
      const ends = hold();
      const first = mount('a', 1);
      act(() => first.current.mutate(reportOf('timeout')));
      await waitFor(() => expect(send).toHaveBeenCalledTimes(1));

      /** A panel that was closed and opened again. */
      const second = mount('a', 1);
      act(() => second.current.mutate(reportOf('ok')));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(send).toHaveBeenCalledTimes(1);

      act(() => ends[0][end]());
      await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
      expect(send).toHaveBeenLastCalledWith('a', 1, reportOf('ok'));
      act(() => ends[1].done());
      await waitFor(() => expect(second.current.isSuccess).toBe(true));
    },
  );

  it('does not wait for the report of another version or artifact', async () => {
    const ends = hold();
    const hooks = [mount('b', 1), mount('b', 2), mount('c', 1)];
    act(() => hooks.forEach((hook) => hook.current.mutate(reportOf('ok'))));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    await act(async () => ends.forEach(({ done }) => done()));
  });
});
