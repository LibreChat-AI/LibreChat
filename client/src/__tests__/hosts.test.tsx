import React from 'react';
import { join } from 'path';
import { readFileSync } from 'fs';
import { RecoilRoot } from 'recoil';
import { QueryKeys } from 'librechat-data-provider';
import { SubagentActivity } from '@librechat/chat/components';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { agentAuthor, useParentAuthor, TaskContentScopeContext } from '@librechat/chat/react';
import type { ChildActivity } from '@librechat/chat/react';

const mockReadControl = jest.fn();
const mockSendFeedback = jest.fn();
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getSubagentControlReceipt: (...args: unknown[]) => mockReadControl(...args),
      updateFeedback: (...args: unknown[]) => mockSendFeedback(...args),
    },
  };
});

/** The registrations the app entry performs, loaded the way `App.jsx` loads them. Nothing here
 *  imports a message component, so the hosts cannot arrive as a side effect of one. */
const ENTRY_HOSTS = ['~/Providers/MessagePartsHostContext', '~/Providers/SubagentsHostContext'];
/** The row hosts import the message renderer, so the surfaces that draw rows load them. */
const ROW_HOSTS = [
  '~/Providers/MessagesHostContext',
  '~/components/Chat/Messages/Content/register',
];
const ROW_HOSTS_MODULE = '~/components/Chat/Messages/hosts';
const ROW_SURFACES = [
  'components/Chat/Messages/load.tsx',
  'components/Chat/Presentation.tsx',
  'routes/ShareRoute.tsx',
  'routes/Search.tsx',
];
ENTRY_HOSTS.forEach((path) => jest.requireActual(path));
jest.requireActual(ROW_HOSTS_MODULE);

const readSource = (path: string) => readFileSync(join(__dirname, '..', path), 'utf8');
const withQueries =
  (queries = new QueryClient()) =>
  ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queries}>{children}</QueryClientProvider>
  );

function ParentAuthor() {
  const author = useParentAuthor('conversation', 'message', 'Parent agent');
  return (
    <>
      <span data-testid="parent-name">{author.name}</span>
      {author.icon}
    </>
  );
}

describe('app host registration', () => {
  it('registers the light default hosts from the app entry', () => {
    const entry = readSource('App.jsx');
    for (const path of ENTRY_HOSTS) {
      expect(entry).toContain(`import '${path}';`);
    }
    for (const path of ROW_HOSTS) {
      expect(entry).not.toContain(`import '${path}';`);
    }
  });

  it('keeps the flat thread flag on the messages host', () => {
    const { FLAT_THREAD } = jest.requireActual<
      typeof import('~/components/Chat/Messages/Thread/flag')
    >('~/components/Chat/Messages/Thread/flag');
    const { appMessagesHost } = jest.requireActual<
      typeof import('~/Providers/MessagesHostContext')
    >('~/Providers/MessagesHostContext');
    expect(appMessagesHost.useFlatThread()).toBe(FLAT_THREAD);
  });

  it('registers the row hosts on every surface that draws message rows', () => {
    const hosts = readSource('components/Chat/Messages/hosts.ts');
    for (const path of ROW_HOSTS) {
      expect(hosts).toContain(`import '${path}';`);
    }
    for (const surface of ROW_SURFACES) {
      expect(readSource(surface)).toMatch(/(?:'\.\/hosts'|'~\/components\/Chat\/Messages\/hosts')/);
    }
  });

  it('sends a rating and the comment after it in order, and settles only the newest', async () => {
    const { appMessagesHost } = jest.requireActual<
      typeof import('~/Providers/MessagesHostContext')
    >('~/Providers/MessagesHostContext');
    const pending: Array<() => void> = [];
    mockSendFeedback.mockImplementation(
      (conversationId: string, messageId: string) =>
        new Promise((resolve) => pending.push(() => resolve({ messageId, conversationId }))),
    );
    const { result } = renderHook(
      () => appMessagesHost.useMessageFeedback('conversation', 'message'),
      { wrapper: withQueries() },
    );
    const first = { onSuccess: jest.fn(), onError: jest.fn() };
    const second = { onSuccess: jest.fn(), onError: jest.fn() };
    const rating = { feedback: { rating: 'thumbsUp' as const, tag: 'other_feedback' as const } };
    const comment = { feedback: { ...rating.feedback, text: 'Clear answer' } };

    result.current(rating, first);
    result.current(comment, second);

    await waitFor(() => expect(mockSendFeedback).toHaveBeenCalledTimes(1));
    expect(mockSendFeedback.mock.calls[0][2]).toBe(rating);
    pending[0]?.();
    await waitFor(() => expect(mockSendFeedback).toHaveBeenCalledTimes(2));
    expect(mockSendFeedback.mock.calls[1][2]).toBe(comment);
    pending[1]?.();
    await waitFor(() => expect(second.onSuccess).toHaveBeenCalledTimes(1));
    expect(first.onSuccess).not.toHaveBeenCalled();
  });

  it('shows the feedback the server kept when the newest write fails', async () => {
    const { appMessagesHost } = jest.requireActual<
      typeof import('~/Providers/MessagesHostContext')
    >('~/Providers/MessagesHostContext');
    const rating = { feedback: { rating: 'thumbsUp' as const, tag: 'other_feedback' as const } };
    const comment = { feedback: { ...rating.feedback, text: 'Clear answer' } };
    const data = { messageId: 'message', conversationId: 'conversation', ...rating };
    const failure = new Error('unavailable');
    mockSendFeedback.mockImplementation(async (_conversationId, _messageId, payload: unknown) => {
      if (payload === comment) {
        throw failure;
      }
      return data;
    });
    const { result } = renderHook(
      () => appMessagesHost.useMessageFeedback('conversation', 'message'),
      { wrapper: withQueries() },
    );
    const first = { onSuccess: jest.fn(), onError: jest.fn() };
    const second = { onSuccess: jest.fn(), onError: jest.fn() };

    result.current(rating, first);
    result.current(comment, second);

    await waitFor(() => expect(second.onError).toHaveBeenCalledWith(failure));
    expect(second.onSuccess).toHaveBeenCalledWith(data);
    expect(first.onSuccess).not.toHaveBeenCalled();
    expect(first.onError).not.toHaveBeenCalled();
  });

  it('sends a queued comment to the reply it was written on after the row shows another', async () => {
    const { appMessagesHost } = jest.requireActual<
      typeof import('~/Providers/MessagesHostContext')
    >('~/Providers/MessagesHostContext');
    const pending: Array<() => void> = [];
    mockSendFeedback.mockImplementation(
      (conversationId: string, messageId: string) =>
        new Promise((resolve) => pending.push(() => resolve({ messageId, conversationId }))),
    );
    const queries = new QueryClient();
    const refresh = jest.spyOn(queries, 'invalidateQueries');
    const { result, rerender } = renderHook(
      ({ messageId }) => appMessagesHost.useMessageFeedback('conversation', messageId),
      { initialProps: { messageId: 'message' }, wrapper: withQueries(queries) },
    );
    const first = { onSuccess: jest.fn(), onError: jest.fn() };
    const second = { onSuccess: jest.fn(), onError: jest.fn() };
    const rating = { feedback: { rating: 'thumbsUp' as const, tag: 'other_feedback' as const } };
    const comment = { feedback: { ...rating.feedback, text: 'Clear answer' } };

    result.current(rating, first);
    result.current(comment, second);
    await waitFor(() => expect(mockSendFeedback).toHaveBeenCalledTimes(1));
    rerender({ messageId: 'sibling' });
    pending[0]?.();
    await waitFor(() => expect(mockSendFeedback).toHaveBeenCalledTimes(2));
    pending[1]?.();
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(6));
    await act(async () => {});

    expect(mockSendFeedback.mock.calls[1]).toEqual(['conversation', 'message', comment]);
    expect(refresh).not.toHaveBeenCalledWith([QueryKeys.messages, 'sibling']);
    expect(second.onSuccess).not.toHaveBeenCalled();
    expect(second.onError).not.toHaveBeenCalled();
  });

  it('renders subagent authors through the app hosts the entry registers', () => {
    /** The icon is the chat package's, which reads the app's endpoints config through the host. */
    const { container } = render(
      <RecoilRoot>
        <QueryClientProvider client={new QueryClient()}>
          <ParentAuthor />
          {agentAuthor(undefined, 'Child agent').icon}
        </QueryClientProvider>
      </RecoilRoot>,
    );

    expect(screen.getByTestId('parent-name')).toHaveTextContent('Parent agent');
    /** Neither author has an avatar, so each draws the agents glyph. */
    expect(container.querySelectorAll('svg.lucide-feather')).toHaveLength(2);
  });

  describe('subagent transcripts', () => {
    const control = {
      invocationId: 'budgeted',
      controlId: 'pending-control',
      action: 'queue' as const,
      status: 'accepted' as const,
      createdAt: '2026-10-23T00:00:00Z',
      updatedAt: '2026-10-23T00:00:01Z',
      message: 'Budgeted prefix',
      messageTruncated: true,
    };
    const activity: ChildActivity = {
      title: 'Child',
      status: 'running',
      items: [{ type: 'writing', text: 'Working.' }],
      controls: [control],
    };
    const renderTranscript = () =>
      render(
        <RecoilRoot>
          <QueryClientProvider
            client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
          >
            <TaskContentScopeContext.Provider
              value={{ parentConversationId: 'parent', threadId: 'child', taskId: 'task' }}
            >
              <SubagentActivity activity={activity} embedded />
            </TaskContentScopeContext.Provider>
          </QueryClientProvider>
        </RecoilRoot>,
      );

    beforeEach(() => mockReadControl.mockReset());

    it('draws content and guidance with the real app renderers and reads a receipt only on request', async () => {
      mockReadControl.mockResolvedValueOnce({
        receipt: { ...control, message: 'Full guidance.', messageTruncated: false },
      });
      renderTranscript();
      expect(screen.getByText('Working.').closest('[data-message-text]')).not.toBeNull();
      expect(screen.getByTestId('steer-part')).toHaveTextContent('Budgeted prefix');
      expect(mockReadControl).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole('button', { name: /show more/i }));
      await waitFor(() =>
        expect(screen.getByTestId('steer-part')).toHaveTextContent('Full guidance.'),
      );
      expect(mockReadControl).toHaveBeenCalledWith('parent', 'child', 'task', 'budgeted');
    });

    it('reports a receipt for another control as a load error', async () => {
      mockReadControl.mockResolvedValue({ receipt: { ...control, invocationId: 'other' } });
      renderTranscript();
      fireEvent.click(screen.getByRole('button', { name: /show more/i }));
      /** The receipt query retries once, as the transcript always has, before it reports. */
      expect(await screen.findByRole('alert', {}, { timeout: 5000 })).toBeInTheDocument();
      expect(mockReadControl).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('steer-part')).toHaveTextContent('Budgeted prefix');
    });
  });
});
