import { dataService, QueryKeys } from 'librechat-data-provider';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TMessage } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import { useColumnBranch } from '../branch';

/** The request itself is the server's; everything from the hook down to it is real. */
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService, branchMessage: jest.fn() } };
});

const TARGET = { messageId: 'message-1', agentId: 'agent_reviewer____1' };

const branched = {
  messageId: 'message-2',
  conversationId: 'convo-1',
  text: 'second reply',
} as TMessage;

const setup = () => {
  const quiet = () => undefined;
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
    logger: { log: quiet, warn: quiet, error: quiet },
  });
  const outcome = { onSuccess: jest.fn(), onError: jest.fn() };
  const view = renderHook(() => useColumnBranch('convo-1', outcome), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });
  return { queryClient, outcome, view };
};

describe('useColumnBranch', () => {
  afterEach(() => {
    jest.mocked(dataService.branchMessage).mockReset();
  });

  it("asks the server for a branch of the agent's column and reports success", async () => {
    let settle: (message: TMessage) => void = () => undefined;
    const request = jest.mocked(dataService.branchMessage).mockImplementation(
      () =>
        new Promise<TMessage>((resolve) => {
          settle = resolve;
        }),
    );
    const { queryClient, outcome, view } = setup();
    expect(view.result.current.pending).toBe(false);

    act(() => view.result.current.branch(TARGET));

    await waitFor(() => expect(view.result.current.pending).toBe(true));
    expect(request).toHaveBeenCalledWith(TARGET);
    expect(outcome.onSuccess).not.toHaveBeenCalled();

    await act(async () => settle(branched));

    await waitFor(() => expect(outcome.onSuccess).toHaveBeenCalledTimes(1));
    expect(outcome.onError).not.toHaveBeenCalled();
    expect(view.result.current.pending).toBe(false);
    expect(queryClient.getQueryData([QueryKeys.messages, 'convo-1'])).toEqual([branched]);
  });

  it('reports a branch the server refused', async () => {
    jest.mocked(dataService.branchMessage).mockRejectedValue(new Error('refused'));
    const { outcome, view } = setup();

    act(() => view.result.current.branch(TARGET));

    await waitFor(() => expect(outcome.onError).toHaveBeenCalledTimes(1));
    expect(outcome.onSuccess).not.toHaveBeenCalled();
    expect(view.result.current.pending).toBe(false);
  });
});
