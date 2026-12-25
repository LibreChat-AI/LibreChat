import { render, screen } from '@testing-library/react';
import ProjectChatList from '../ProjectChatList';

jest.mock('~/hooks', () => ({
  ...jest.requireActual('~/hooks'),
  useLocalize: () => (key: string) => key,
}));

jest.mock('~/data-provider', () => ({
  ...jest.requireActual('~/data-provider'),
  useActiveJobs: () => ({ data: undefined }),
}));

const list = (state: { isLoading: boolean; isError: boolean; isRetrying: boolean }) => (
  <ProjectChatList
    {...state}
    conversations={[]}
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
  it('keeps the failed state while a first load is asked for again, so its retries are counted', () => {
    const view = render(list({ isLoading: false, isError: true, isRetrying: false }));
    const card = screen.getByRole('alert');

    view.rerender(list({ isLoading: true, isError: false, isRetrying: true }));

    expect(card).toBeInTheDocument();
  });
});
