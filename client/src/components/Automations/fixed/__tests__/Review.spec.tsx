import { MemoryRouter } from 'react-router-dom';
import { dataService, QueryKeys } from 'librechat-data-provider';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { followFixedPause } from '../stream';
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
jest.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' } }) }));
jest.mock('../stream', () => ({ ...jest.requireActual('../stream'), followFixedPause: jest.fn() }));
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
