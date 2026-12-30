import { AxiosError } from 'axios';
import { RecoilRoot } from 'recoil';
import { dataService } from 'librechat-data-provider';
import { RetrievalCall } from '@librechat/chat/components';
import { MessagesViewContext } from '@librechat/chat/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { MessagesViewContextValue } from '@librechat/chat/react';
import type { TAttachment, TUser } from 'librechat-data-provider';
import type { AxiosResponse } from 'axios';
import { MessagePartsHostProvider, appMessagePartsHost } from '~/Providers/MessagePartsHostContext';
import store from '~/store';
import '../renderers';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getFileDownload: jest.fn(),
      getProjectFile: jest.fn(),
    },
  };
});

const own = jest.mocked(dataService.getFileDownload);
const shared = jest.mocked(dataService.getProjectFile);

const attachments = [
  {
    type: 'file_search',
    file_search: {
      sources: [
        {
          fileId: 'file-1',
          fileName: 'plan.txt',
          relevance: 0.8,
          content: 'A passage',
          metadata: { fileType: 'text/plain' },
        },
      ],
    },
  },
] as unknown as TAttachment[];

const refused = new AxiosError('refused', undefined, undefined, undefined, {
  status: 403,
} as AxiosResponse);

/** jsdom's Blob has no `text()`; browsers do, and the preview reads it. */
const file = Object.assign(new Blob(['The whole file']), {
  text: () => Promise.resolve('The whole file'),
});

function open(chatProjectId: string | null) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
    logger: { log: () => undefined, warn: () => undefined, error: () => undefined },
  });
  const view = {
    conversation: { conversationId: 'chat-1', chatProjectId },
    conversationId: 'chat-1',
  } as MessagesViewContextValue;
  render(
    <RecoilRoot initializeState={({ set }) => set(store.user, { id: 'member' } as TUser)}>
      <QueryClientProvider client={client}>
        <MessagesViewContext.Provider value={view}>
          <MessagePartsHostProvider host={appMessagePartsHost}>
            <RetrievalCall
              isSubmitting={false}
              initialProgress={1}
              output=""
              attachments={attachments}
            />
          </MessagePartsHostProvider>
        </MessagesViewContext.Provider>
      </QueryClientProvider>
    </RecoilRoot>,
  );
  fireEvent.click(screen.getByRole('button', { name: /searched/i }));
  fireEvent.click(screen.getByRole('button', { name: /plan\.txt/ }));
}

describe('a source opened from the file search card', () => {
  beforeEach(() => {
    own.mockReset().mockRejectedValue(refused);
    shared.mockReset().mockResolvedValue({ data: file, headers: {} } as AxiosResponse);
  });

  it("shows a file another person added to the chat's project", async () => {
    open('project-1');
    expect(await screen.findByText('The whole file')).toBeInTheDocument();
    expect(shared).toHaveBeenCalledWith('project-1', 'file-1');
  });

  it('stays unavailable in a chat outside a project', async () => {
    open(null);
    await waitFor(() => expect(own).toHaveBeenCalled());
    expect(await screen.findByText('No longer available')).toBeInTheDocument();
    expect(shared).not.toHaveBeenCalled();
  });
});
