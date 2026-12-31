import { MemoryRouter } from 'react-router-dom';
import { dataService, QueryKeys } from 'librechat-data-provider';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { followFixedPause, followFixedRun } from '../stream';
import { abortStream } from '~/data-provider/SSE/mutations';
import { FIXED_RUN_PARAM } from '../route';
import FixedRunReview from '../Review';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getFixedSchedulePause: jest.fn(),
      getFixedScheduleStop: jest.fn(),
      stopFixedSchedule: jest.fn(),
    },
  };
});
jest.mock('~/hooks', () => ({
  useAuthContext: () => ({ isAuthenticated: true, token: 'token', user: { id: 'owner' } }),
  useHasAccess: () => true,
  useLocalize: () => (key: string) => key,
  useClockFormat: () => false,
}));
jest.mock('~/data-provider/Endpoints', () => ({
  useGetStartupConfig: () => ({ data: { interface: { schedules: { fixed: true } } } }),
}));
jest.mock('~/data-provider/SSE/mutations', () => ({ abortStream: jest.fn() }));
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
jest.mock('../stream', () => ({
  ...jest.requireActual('../stream'),
  followFixedPause: jest.fn(),
  followFixedRun: jest.fn(),
}));
jest.mock('@librechat/chat/components', () => {
  const React = jest.requireActual('react');
  const context = React.createContext(null);
  return {
    ...jest.requireActual('@librechat/chat/components'),
    ResumeSubmitContext: context,
    ApprovalProvider: ({ children }: { children: React.ReactNode }) => children,
    PausedQuestion: ({ actionId }: { actionId: string }) => {
      const transport = React.useContext(context);
      const label = 'Answer';
      return <button onClick={() => transport.submitAskAnswer(actionId, 'answer')}>{label}</button>;
    },
  };
});

it('refreshes the mounted chat only when the private continuation ends', async () => {
  const id = 'target-conversation';
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const message = jest.fn().mockResolvedValueOnce('before').mockResolvedValueOnce('after');
  const conversation = jest.fn().mockResolvedValueOnce('old title').mockResolvedValueOnce('title');
  jest.mocked(dataService.getFixedSchedulePause).mockResolvedValue({
    conversationId: id,
    scheduledFor: '2026-12-01T00:00:00.000Z',
    agentId: 'agent',
    generationCreatedAt: 1,
    actionId: 'action',
    expiresAt: Date.now() + 60_000,
    payload: { type: 'ask_user_question', question: { question: 'Question' } },
    approvalRef: 'approval',
    streamRef: 'stream',
  });
  jest.mocked(dataService.getFixedScheduleStop).mockResolvedValue({
    conversationId: id,
    expiresAt: Date.now() + 60_000,
    paused: true,
    stopRef: 'stop',
  });
  const follow = jest.mocked(followFixedPause).mockResolvedValue(undefined);
  function Chat() {
    const history = useQuery([QueryKeys.messages, id], message);
    const title = useQuery([QueryKeys.conversation, id], conversation);
    return (
      <>
        {history.data} {title.data}
      </>
    );
  }
  const view = render(
    <QueryClientProvider client={query}>
      <MemoryRouter initialEntries={[`/?${FIXED_RUN_PARAM}=run`]}>
        <Chat />
        <FixedRunReview conversationId={id} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  try {
    fireEvent.click(await screen.findByRole('button', { name: 'Answer' }));
    await waitFor(() => expect(follow).toHaveBeenCalledTimes(1));
    expect(message).toHaveBeenCalledTimes(1);
    expect(conversation).toHaveBeenCalledTimes(1);
    act(() => follow.mock.calls[0][0].onEnd('complete'));
    expect(await screen.findByText('after title')).toBeInTheDocument();
  } finally {
    view.unmount();
    query.clear();
  }
});

it.each([true, false])(
  'refetches only the Stop destination on confirmation (confirmed=%s)',
  async (confirmed) => {
    const id = 'target-conversation';
    const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const message = jest.fn().mockResolvedValueOnce('before').mockResolvedValueOnce('after');
    const conversation = jest
      .fn()
      .mockResolvedValueOnce('old title')
      .mockResolvedValueOnce('title');
    const other = jest.fn().mockResolvedValue('unchanged');
    const response = deferred();
    const stop = jest.mocked(dataService.stopFixedSchedule).mockReturnValue(response.promise);
    jest.mocked(dataService.getFixedSchedulePause).mockRejectedValue({ response: { status: 404 } });
    jest.mocked(dataService.getFixedScheduleStop).mockResolvedValue({
      conversationId: id,
      expiresAt: Date.now() + 60_000,
      paused: false,
      stopRef: 'exact-stop',
    });
    function Chat() {
      const history = useQuery([QueryKeys.messages, id], message);
      const title = useQuery([QueryKeys.conversation, id], conversation);
      useQuery([QueryKeys.messages, 'unrelated-conversation'], other);
      return (
        <>
          {history.data} {title.data}
        </>
      );
    }
    const view = render(
      <QueryClientProvider client={query}>
        <MemoryRouter initialEntries={[`/?${FIXED_RUN_PARAM}=run`]}>
          <Chat />
          <FixedRunReview conversationId={id} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    try {
      expect(await screen.findByText('before old title')).toBeInTheDocument();
      fireEvent.click(await screen.findByRole('button', { name: 'com_ui_stop' }));
      await waitFor(() => expect(stop).toHaveBeenCalledWith('run', id, 'exact-stop'));
      expect(message).toHaveBeenCalledTimes(1);
      expect(conversation).toHaveBeenCalledTimes(1);
      if (confirmed) {
        response.resolve();
        expect(await screen.findByText('com_ui_fixed_run_stop_done')).toBeInTheDocument();
        expect(await screen.findByText('after title')).toBeInTheDocument();
      } else {
        response.reject(new Error('Stop not confirmed'));
        expect(await screen.findByText('com_ui_fixed_run_stop_error')).toBeInTheDocument();
      }
      expect(message).toHaveBeenCalledTimes(confirmed ? 2 : 1);
      expect(conversation).toHaveBeenCalledTimes(confirmed ? 2 : 1);
      expect(other).toHaveBeenCalledTimes(1);
      expect(abortStream).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      query.clear();
    }
  },
);

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

it('reattaches a running occurrence on reload and reconnects without submitting approval', async () => {
  const conversationId = 'target-conversation';
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  jest.mocked(dataService.getFixedSchedulePause).mockRejectedValue({ response: { status: 404 } });
  jest.mocked(dataService.getFixedScheduleStop).mockResolvedValue({
    conversationId,
    paused: false,
    stopRef: 'stop-only',
    expiresAt: Date.now() + 60_000,
  });
  const follow = jest.mocked(followFixedRun);
  follow.mockClear();
  jest.mocked(followFixedPause).mockClear();
  const view = render(
    <QueryClientProvider client={query}>
      <MemoryRouter initialEntries={[`/?${FIXED_RUN_PARAM}=exact-run`]}>
        <FixedRunReview conversationId={conversationId} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  try {
    await waitFor(() => expect(follow).toHaveBeenCalledTimes(1));
    const first = follow.mock.calls[0][0];
    expect(first).toMatchObject({ run: 'exact-run', conversationId });
    act(() => {
      first.onText('Recovered output');
      first.onEnd('interrupted');
    });
    expect(screen.getByText('Recovered output')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_fixed_run_reconnect' }));
    await waitFor(() => expect(follow).toHaveBeenCalledTimes(2));
    expect(first.controller.signal.aborted).toBe(true);
    const second = follow.mock.calls[1][0];
    act(() => {
      second.onText('Final private reply');
      second.onEnd('complete');
    });
    expect(screen.getByText('Final private reply')).toBeInTheDocument();
    expect(followFixedPause).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    query.clear();
  }
});

it('clears the running status and Stop after an attached private run finishes', async () => {
  const conversationId = 'target-conversation';
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  jest.mocked(dataService.getFixedSchedulePause).mockRejectedValue({ response: { status: 404 } });
  const target = jest.mocked(dataService.getFixedScheduleStop).mockResolvedValue({
    conversationId,
    paused: false,
    stopRef: 'stop-only',
    expiresAt: Date.now() + 60_000,
  });
  const follow = jest.mocked(followFixedRun);
  const view = render(
    <QueryClientProvider client={query}>
      <MemoryRouter initialEntries={[`/?${FIXED_RUN_PARAM}=exact-run`]}>
        <FixedRunReview conversationId={conversationId} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  try {
    expect(await screen.findByRole('button', { name: 'com_ui_stop' })).toBeInTheDocument();
    expect(screen.getByText('com_ui_fixed_run_running')).toBeInTheDocument();
    await waitFor(() => expect(follow).toHaveBeenCalledTimes(1));
    target.mockRejectedValue({ response: { status: 404 } });
    act(() => {
      const { onText, onEnd } = follow.mock.calls[0][0];
      onText('Final private reply');
      onEnd('complete');
    });
    await waitFor(() => {
      expect(screen.queryByText('com_ui_fixed_run_running')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'com_ui_stop' })).not.toBeInTheDocument();
    });
    expect(screen.getByText('com_ui_fixed_run_finished')).toBeInTheDocument();
    expect(screen.getByText('Final private reply')).toBeInTheDocument();
    expect(target).toHaveBeenCalledTimes(2);
  } finally {
    view.unmount();
    query.clear();
  }
});

it('reattaches after a consumed pause refetch returns 404 with cached approval data', async () => {
  const conversationId = 'target-conversation';
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const pause = {
    conversationId,
    scheduledFor: '2026-12-01T00:00:00.000Z',
    agentId: 'agent',
    generationCreatedAt: 1,
    actionId: 'action',
    expiresAt: Date.now() + 60_000,
    payload: { type: 'ask_user_question' as const, question: { question: 'Question' } },
    approvalRef: 'approval',
    streamRef: 'stream',
  };
  jest
    .mocked(dataService.getFixedSchedulePause)
    .mockResolvedValueOnce(pause)
    .mockRejectedValue({ response: { status: 404 } });
  jest.mocked(dataService.getFixedScheduleStop).mockResolvedValue({
    conversationId,
    paused: false,
    stopRef: 'stop-only',
    expiresAt: Date.now() + 60_000,
  });
  const approve = jest.mocked(followFixedPause).mockResolvedValue(undefined);
  const follow = jest.mocked(followFixedRun);
  const view = render(
    <QueryClientProvider client={query}>
      <MemoryRouter initialEntries={[`/?${FIXED_RUN_PARAM}=exact-run`]}>
        <FixedRunReview conversationId={conversationId} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  try {
    fireEvent.click(await screen.findByRole('button', { name: 'Answer' }));
    await waitFor(() => expect(approve).toHaveBeenCalledTimes(1));
    follow.mockClear();
    act(() => approve.mock.calls[0][0].onEnd('interrupted'));
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_fixed_run_check' }));
    await waitFor(() => expect(follow).toHaveBeenCalledTimes(1));
    expect(
      query.getQueryData([
        QueryKeys.fixedSchedulePause,
        JSON.stringify(['owner', undefined]),
        conversationId,
        'exact-run',
      ]),
    ).toEqual(pause);
    expect(follow.mock.calls[0][0]).toMatchObject({ run: 'exact-run', conversationId });
    act(() => follow.mock.calls[0][0].onText('Recovered after approval'));
    expect(screen.getByText('Recovered after approval')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Answer' })).not.toBeInTheDocument();
    expect(approve).toHaveBeenCalledTimes(1);
  } finally {
    view.unmount();
    query.clear();
  }
});

it('shows retry with refresh hint on transient review load errors and omits retry on 403/404', async () => {
  const conversationId = 'target-conversation';
  const pause = {
    conversationId,
    scheduledFor: '2026-12-01T00:00:00.000Z',
    agentId: 'agent',
    generationCreatedAt: 1,
    actionId: 'action',
    expiresAt: Date.now() + 60_000,
    payload: { type: 'ask_user_question' as const, question: { question: 'Question' } },
    approvalRef: 'approval',
    streamRef: 'stream',
  };
  jest.mocked(dataService.getFixedScheduleStop).mockRejectedValue({ response: { status: 404 } });
  jest
    .mocked(dataService.getFixedSchedulePause)
    .mockRejectedValueOnce({ response: { status: 500 } })
    .mockRejectedValueOnce({ response: { status: 500 } })
    .mockResolvedValueOnce(pause);
  const query = new QueryClient({
    defaultOptions: { queries: { retry: false } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  const view = render(
    <QueryClientProvider client={query}>
      <MemoryRouter initialEntries={[`/?${FIXED_RUN_PARAM}=exact-run`]}>
        <FixedRunReview conversationId={conversationId} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  try {
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('com_ui_fixed_run_error');
    expect(alert).not.toHaveTextContent('com_ui_retry_refresh_hint');

    const retry = screen.getByRole('button', { name: 'com_ui_retry' });
    fireEvent.click(retry);
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('com_ui_retry_refresh_hint'),
    );
    await waitFor(() => expect(retry).toHaveAttribute('aria-busy', 'false'), { timeout: 2500 });

    fireEvent.click(retry);
    expect(await screen.findByRole('button', { name: 'Answer' })).toBeInTheDocument();
  } finally {
    view.unmount();
    query.clear();
  }

  for (const status of [403, 404]) {
    jest.mocked(dataService.getFixedSchedulePause).mockRejectedValueOnce({ response: { status } });
    const denied = new QueryClient({
      defaultOptions: { queries: { retry: false } },
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    const next = render(
      <QueryClientProvider client={denied}>
        <MemoryRouter initialEntries={[`/?${FIXED_RUN_PARAM}=run-${status}`]}>
          <FixedRunReview conversationId={conversationId} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    try {
      expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_fixed_run_unavailable');
      expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
    } finally {
      next.unmount();
      denied.clear();
    }
  }
});
