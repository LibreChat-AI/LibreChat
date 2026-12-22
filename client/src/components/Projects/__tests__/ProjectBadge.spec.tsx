import { MemoryRouter } from 'react-router-dom';
import { ToastContext } from '@librechat/client';
import { RecoilRoot, useRecoilValue } from 'recoil';
import { QueryKeys, request } from 'librechat-data-provider';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TConversation } from 'librechat-data-provider';
import ProjectBadge from '../ProjectBadge';
import store from '~/store';

jest.mock('~/hooks/Roles/useProjectsAccess', () => ({
  __esModule: true,
  default: () => ({ loaded: true, canUse: true, canCreate: true }),
}));
jest.mock('~/hooks/useLocalize', () => ({ __esModule: true, default: () => (key: string) => key }));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useProjectsAccess: () => ({ loaded: true, canUse: true, canCreate: true }),
}));

const chat = (chatProjectId: string): TConversation => ({
  conversationId: 'conv-1',
  title: 'Project chat',
  chatProjectId,
  endpoint: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
});

function ActiveProject() {
  const conversation = useRecoilValue(store.conversationByIndex(0));
  return <output>{conversation?.chatProjectId ?? 'none'}</output>;
}

function renderBadge(status: number, active = 'proj-1') {
  jest.spyOn(request, 'get').mockRejectedValue({ isAxiosError: true, response: { status } });
  const showToast = jest.fn();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
    logger: { log: () => undefined, warn: () => undefined, error: () => undefined },
  });
  const invalidate = jest.spyOn(client, 'invalidateQueries');
  render(
    <RecoilRoot
      initializeState={({ set }) => {
        set(store.conversationKeysAtom, [0]);
        set(store.conversationByIndex(0), chat(active));
      }}
    >
      <QueryClientProvider client={client}>
        <ToastContext.Provider value={{ showToast }}>
          <MemoryRouter>
            <ActiveProject />
            <ProjectBadge projectId="proj-1" />
          </MemoryRouter>
        </ToastContext.Provider>
      </QueryClientProvider>
    </RecoilRoot>,
  );
  const settled = () =>
    waitFor(() =>
      expect(client.getQueryState([QueryKeys.project, 'proj-1'])?.status).toBe('error'),
    );
  return { showToast, invalidate, settled };
}

describe('a chat in a project the person can no longer open', () => {
  afterEach(() => jest.restoreAllMocks());

  it('leaves the project, says so once and loads the lists again', async () => {
    const { showToast, invalidate } = renderBadge(404);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('none'));
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith({
      message: 'com_ui_project_access_lost',
      status: 'info',
    });
    expect(invalidate).toHaveBeenCalledWith([QueryKeys.projects]);
    expect(invalidate).toHaveBeenCalledWith([QueryKeys.pinnedConversations]);
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('stays where it is while the server fails', async () => {
    const { showToast, settled } = renderBadge(500);
    await settled();
    expect(screen.getByRole('link')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('proj-1');
    expect(showToast).not.toHaveBeenCalled();
  });

  it('is left alone when it has moved on in the meantime', async () => {
    const { showToast, settled } = renderBadge(404, 'proj-2');
    await settled();
    await waitFor(() => expect(screen.queryByRole('link')).not.toBeInTheDocument());
    expect(screen.getByRole('status')).toHaveTextContent('proj-2');
    expect(showToast).not.toHaveBeenCalled();
  });
});
