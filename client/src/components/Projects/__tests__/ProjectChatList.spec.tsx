import { render, screen, within } from '@testing-library/react';
import type { TConversation } from 'librechat-data-provider';
import ProjectChatList from '../ProjectChatList';

let mockJobsData: { activeJobIds: string[]; waitingJobIds?: string[] } | undefined = undefined;

jest.mock('~/hooks', () => ({
  ...jest.requireActual('~/hooks'),
  useLocalize: () => (key: string) => key,
  useNavigateToConvo: () => ({ navigateToConvo: jest.fn() }),
}));

jest.mock('~/data-provider', () => ({
  ...jest.requireActual('~/data-provider'),
  useActiveJobs: () => ({ data: mockJobsData }),
}));

jest.mock('../ProjectChatOptions', () => ({
  __esModule: true,
  default: () => null,
}));

jest.mock('react-virtualized', () => {
  const actual = jest.requireActual('react-virtualized');
  return {
    ...actual,
    AutoSizer: ({
      children,
    }: {
      children: (size: { width: number; height: number }) => React.ReactNode;
    }) => children({ width: 400, height: 300 }),
  };
});

const list = (
  state: { isLoading: boolean; isError: boolean; isRetrying: boolean },
  conversations: TConversation[] = [],
) => (
  <ProjectChatList
    {...state}
    conversations={conversations}
    error={state.isError ? new Error('Network Error') : null}
    isFetchingNextPage={false}
    hasNextPage={false}
    sortBy="updatedAt"
    emptyLabel="com_ui_no_project_chats"
    loadMore={jest.fn()}
    onRetry={jest.fn()}
  />
);

describe('project chat list', () => {
  beforeEach(() => {
    mockJobsData = undefined;
  });

  it('keeps the failed state while a first load is asked for again, so its retries are counted', () => {
    const view = render(list({ isLoading: false, isError: true, isRetrying: false }));
    const card = screen.getByRole('alert');

    view.rerender(list({ isLoading: true, isError: false, isRetrying: true }));

    expect(card).toBeInTheDocument();
  });

  it('announces Needs you without a spinner for a waiting project chat', () => {
    mockJobsData = { activeJobIds: ['run-1', 'wait-1'], waitingJobIds: ['wait-1'] };
    const conversations = [
      {
        conversationId: 'wait-1',
        title: 'Waiting chat',
        updatedAt: '2026-12-30T10:00:00.000Z',
      } as TConversation,
      {
        conversationId: 'run-1',
        title: 'Running chat',
        updatedAt: '2026-12-30T09:00:00.000Z',
      } as TConversation,
    ];
    render(list({ isLoading: false, isError: false, isRetrying: false }, conversations));

    const waitingButton = screen.getByRole('button', {
      name: /Waiting chat.*com_ui_work_needs_you/,
    });
    const runningButton = screen.getByRole('button', { name: /Running chat/ });
    expect(within(waitingButton).queryByRole('status')).toBeNull();
    expect(within(runningButton).getByRole('status')).toBeInTheDocument();
  });
});
