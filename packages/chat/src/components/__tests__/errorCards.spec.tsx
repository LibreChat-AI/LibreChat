/**
 * @jest-environment jsdom
 */
import React from 'react';
import { createStore, Provider } from 'jotai';
import { ContentTypes } from 'librechat-data-provider';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import type {
  TFilePreview,
  TMessageContentParts,
  ToolCallPartResponse,
} from 'librechat-data-provider';
import type { ToolDisclosures } from '../../react/parts/disclosure';
import type { ChatBackend } from '../../core/transport/backend';
import type { ToolContentQuery } from '../../react/host';
import {
  ToolContentQueryContext,
  ToolDisclosureContext,
  ToolDisclosureKeyContext,
  useToolExpansion,
} from '../../react/parts/disclosure';
import { MessagePartsHostProvider, useMessagePartsHost } from '../../react/host';
import { createMessagePartsHost } from '../../__fixtures__/partsHost';
import { ChatSurfaceProvider } from '../../react/subagents/provider';
import { PreviewedToolCallPart } from '../parts/hydration';
import SkillsPopover from '../composer/popover/Skills';
import { initEnglish } from '../../__fixtures__/i18n';
import { ChatTranscript } from '../pane/Transcript';
import { FilePreviews } from '../pane/FilePreviews';
import { ChatHistory } from '../pane/ChatHistory';
import { useRetryLoad } from '../../react/retry';
import EarlierMessages from '../pane/Earlier';
import { AgentPicker } from '../pane/Agents';

beforeAll(() => {
  initEnglish();
  Element.prototype.scrollIntoView = jest.fn();
});

const httpError = (status: number) =>
  Object.assign(new Error(`HTTP ${status}`), { response: { status } });

const surface = {
  enterToSend: true,
  maximizeChatSpace: false,
  showScrollButton: false,
  composerBindings: {} as never,
  claimForeground: jest.fn(),
  handOffComposerText: jest.fn(),
};

function wrap(ui: React.ReactNode, client?: QueryClient) {
  const queryClient = client ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const store = createStore();
  return render(
    <Provider store={store}>
      <QueryClientProvider client={queryClient}>
        <ChatSurfaceProvider value={surface}>{ui}</ChatSurfaceProvider>
      </QueryClientProvider>
    </Provider>,
  );
}

describe('packages/chat shared error card contracts', () => {
  it('ChatHistory omits Retry on 403 and 404, keeps rows on page-2 failure, and shows refresh hint after a failed retry', async () => {
    const list403 = jest.fn().mockRejectedValue(httpError(403));
    const { unmount } = wrap(
      <ChatHistory backend={{ listConversations: list403 }} sessionKey="s1" onSelect={jest.fn()} />,
    );
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load your chats");
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    unmount();

    let calls = 0;
    const listPaged: ChatBackend['listConversations'] = jest.fn(async (cursor?: string) => {
      calls += 1;
      if (!cursor) {
        return {
          conversations: [
            {
              conversationId: 'c1',
              title: 'Alpha Chat',
              endpoint: null,
              createdAt: '',
              updatedAt: '',
            },
          ],
          nextCursor: 'p2',
        };
      }
      if (calls <= 3) {
        throw httpError(500);
      }
      return {
        conversations: [
          {
            conversationId: 'c2',
            title: 'Beta Chat',
            endpoint: null,
            createdAt: '',
            updatedAt: '',
          },
        ],
        nextCursor: null,
      };
    });
    wrap(
      <ChatHistory
        backend={{ listConversations: listPaged }}
        sessionKey="s2"
        onSelect={jest.fn()}
      />,
    );
    expect(await screen.findByRole('button', { name: 'Alpha Chat' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("Couldn't load your chats");
    expect(screen.getByRole('button', { name: 'Alpha Chat' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();

    const retryBtn = screen.getByRole('button', { name: 'Retry' });
    fireEvent.click(retryBtn);
    await waitFor(() => expect(alert).toHaveTextContent('Try refreshing the page'));
    expect(calls).toBe(3);

    fireEvent.click(retryBtn);
    expect(await screen.findByRole('button', { name: 'Beta Chat' })).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('EarlierMessages retries with keyboard focus preserved, omits Retry on 403, and clears immediately on scope switch', async () => {
    const loadEarlier = jest.fn();
    function Harness({
      scope,
      isEarlierError,
      earlierError,
      isLoadingEarlier,
    }: {
      scope: string;
      isEarlierError: boolean;
      earlierError?: unknown;
      isLoadingEarlier: boolean;
    }) {
      return (
        <EarlierMessages
          scope={scope}
          followed={{
            hasEarlier: true,
            isLoadingEarlier,
            isEarlierError,
            earlierError,
            loadEarlier,
          }}
        />
      );
    }

    const { rerender } = wrap(
      <Harness scope="chat-1" isEarlierError={true} isLoadingEarlier={false} />,
    );
    const retry = screen.getByRole('button', { name: 'Retry' });
    retry.focus();
    fireEvent.click(retry);
    expect(loadEarlier).toHaveBeenCalledTimes(1);

    // While loading during retry, card stays mounted and keyboard focus stays on Retry
    rerender(
      <Provider store={createStore()}>
        <QueryClientProvider client={new QueryClient()}>
          <ChatSurfaceProvider value={surface}>
            <Harness scope="chat-1" isEarlierError={false} isLoadingEarlier={true} />
          </ChatSurfaceProvider>
        </QueryClientProvider>
      </Provider>,
    );
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load earlier messages");
    expect(document.activeElement).toBe(retry);

    // Retry fails again -> refresh hint appears
    rerender(
      <Provider store={createStore()}>
        <QueryClientProvider client={new QueryClient()}>
          <ChatSurfaceProvider value={surface}>
            <Harness scope="chat-1" isEarlierError={true} isLoadingEarlier={false} />
          </ChatSurfaceProvider>
        </QueryClientProvider>
      </Provider>,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Try refreshing the page');

    // Switching to another chat clears the error at once
    rerender(
      <Provider store={createStore()}>
        <QueryClientProvider client={new QueryClient()}>
          <ChatSurfaceProvider value={surface}>
            <Harness scope="chat-2" isEarlierError={false} isLoadingEarlier={false} />
          </ChatSurfaceProvider>
        </QueryClientProvider>
      </Provider>,
    );
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: 'Show earlier messages' })).toBeVisible();

    // 403 omits Retry
    rerender(
      <Provider store={createStore()}>
        <QueryClientProvider client={new QueryClient()}>
          <ChatSurfaceProvider value={surface}>
            <Harness
              scope="chat-3"
              isEarlierError={true}
              earlierError={httpError(403)}
              isLoadingEarlier={false}
            />
          </ChatSurfaceProvider>
        </QueryClientProvider>
      </Provider>,
    );
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load earlier messages");
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('FilePreviews uses file-load error copy, omits Retry on 404, and returns to Loading when Retry answers pending', async () => {
    let step = 0;
    const getFilePreview = jest.fn(async (id: string): Promise<TFilePreview> => {
      if (id === 'missing') throw httpError(404);
      step += 1;
      if (step === 1) return { file_id: id, status: 'failed' };
      return { file_id: id, status: 'pending' };
    });
    const previewBackend = {
      getFilePreview,
      getStartupConfig: jest.fn().mockResolvedValue({}),
    };

    function Harness({ fileId }: { fileId: string }) {
      const { renderFilePreview } = useMessagePartsHost();
      return (
        <>
          {renderFilePreview({
            open: true,
            onOpenChange: jest.fn(),
            fileId,
            fileName: 'report.pdf',
          })}
        </>
      );
    }

    const { rerender } = wrap(
      <FilePreviews backend={previewBackend} sessionKey="s1">
        <Harness fileId="missing" />
      </FilePreviews>,
    );
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load file");
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();

    rerender(
      <Provider store={createStore()}>
        <QueryClientProvider
          client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
        >
          <FilePreviews backend={previewBackend} sessionKey="s2">
            <Harness fileId="retryable" />
          </FilePreviews>
        </QueryClientProvider>
      </Provider>,
    );
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load file");
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Loading');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('PreviewedToolCallPart omits Retry on 403 and keeps the expanded tool open on error', async () => {
    const getPart = jest.fn().mockRejectedValue(httpError(403));
    const useToolCallPart: ToolContentQuery = (params, config) =>
      useQuery<ToolCallPartResponse>(['toolCallPart', params.toolCallId], () => getPart(), {
        retry: false,
        ...config,
      });
    const host = createMessagePartsHost({
      useToolCallPart,
      useMessage: () => ({ messageId: 'm1', conversationId: 'c1', partIndex: 0 }),
    });
    const part: TMessageContentParts = {
      type: ContentTypes.TOOL_CALL,
      tool_call: {
        id: 'call-403',
        type: 'tool_call',
        name: 'search_docs',
        args: '{}',
        output: 'short preview…',
        progress: 1,
        outputTruncated: true,
        outputLength: 5000,
      },
    };
    function ToolBox({ item }: { item: TMessageContentParts }) {
      const [expanded, setExpanded] = useToolExpansion(true);
      return (
        <div>
          <button type="button" onClick={() => setExpanded(!expanded)}>
            Toggle tool
          </button>
          {expanded && <div data-testid="tool-body">Preview body</div>}
          <span>{String((item as { tool_call: { output?: string } }).tool_call.output)}</span>
        </div>
      );
    }
    const disclosures: ToolDisclosures = new Map();
    wrap(
      <MessagePartsHostProvider host={host}>
        <ToolDisclosureContext.Provider value={disclosures}>
          <ToolDisclosureKeyContext.Provider value="call-403">
            <ToolContentQueryContext.Provider value={useToolCallPart}>
              <PreviewedToolCallPart part={part}>
                {(resolved) => <ToolBox item={resolved} />}
              </PreviewedToolCallPart>
            </ToolContentQueryContext.Provider>
          </ToolDisclosureKeyContext.Provider>
        </ToolDisclosureContext.Provider>
      </MessagePartsHostProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Toggle tool' }));
    expect(screen.getByTestId('tool-body')).toBeVisible();
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load the full tool call");
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.getByTestId('tool-body')).toBeVisible();
  });

  it('SkillsPopover renders an error alert with Retry and keeps loaded skills visible', () => {
    const textarea = document.createElement('textarea');
    textarea.value = '$';
    document.body.appendChild(textarea);
    textarea.setSelectionRange(1, 1);
    const onRetry = jest.fn();
    wrap(
      <SkillsPopover
        textAreaRef={{ current: textarea }}
        placeholder="Skills"
        skills={[{ type: 'skill', value: 'review', label: 'Design Review' }]}
        isLoading={false}
        isError={true}
        onRetry={onRetry}
        notices={{ error: "Couldn't load skills", empty: 'No skills', noMatch: 'No match' }}
        onClose={jest.fn()}
        onSelectSkill={jest.fn()}
      />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load skills");
    expect(screen.getByRole('option', { name: /Design Review/ })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    textarea.remove();
  });

  it('AgentPicker uses the agent load error wording and omits Retry on 403', async () => {
    const listAgents = jest.fn().mockRejectedValue(httpError(403));
    const getStartupConfig = jest.fn().mockResolvedValue({});
    wrap(
      <AgentPicker
        backend={{ listAgents, getStartupConfig }}
        sessionKey="s1"
        value={null}
        onChange={jest.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId('chat-agent-picker'));
    expect(
      await screen.findByRole('menuitem', { name: "Couldn't load your agents" }),
    ).toBeVisible();
    expect(screen.queryByRole('menuitem', { name: 'Retry' })).toBeNull();
  });

  it('ChatTranscript omits Retry on HTTP 404 initial load failure', async () => {
    const backend: ChatBackend = {
      listConversations: jest.fn(),
      listAgents: jest.fn(),
      listModels: jest.fn(),
      getStartupConfig: jest.fn(),
      loadMessages: jest.fn().mockRejectedValue(httpError(404)),
      sendMessages: jest.fn(),
      abort: jest.fn(),
      reconnectToStream: jest.fn().mockResolvedValue(null),
    };
    wrap(
      <ChatTranscript backend={backend} sessionKey="s1" conversationId="missing-chat">
        {() => <div>loaded</div>}
      </ChatTranscript>,
    );
    expect(await screen.findByRole('alert', {}, { timeout: 10_000 })).toHaveTextContent(
      "Couldn't load this chat",
    );
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  }, 15_000);

  it('useRetryLoad suppresses error while streaming/inactive and sends only one request per retry', async () => {
    let resolveRetry!: (val: { isError: boolean }) => void;
    const retry = jest.fn(
      () =>
        new Promise<{ isError: boolean }>((resolve) => {
          resolveRetry = resolve;
        }),
    );
    function Probe({ active, isError }: { active: boolean; isError: boolean }) {
      const f = useRetryLoad({ isError, active, scope: 'run-1', retry });
      return (
        <div>
          <span data-testid="vis">{String(f.visible)}</span>
          <span data-testid="busy">{String(f.isRetrying)}</span>
          <button type="button" onClick={f.run}>
            go
          </button>
        </div>
      );
    }
    const { rerender } = wrap(<Probe active={false} isError={true} />);
    expect(screen.getByTestId('vis')).toHaveTextContent('false');

    rerender(
      <Provider store={createStore()}>
        <QueryClientProvider client={new QueryClient()}>
          <Probe active={true} isError={true} />
        </QueryClientProvider>
      </Provider>,
    );
    expect(screen.getByTestId('vis')).toHaveTextContent('true');
    fireEvent.click(screen.getByRole('button', { name: 'go' }));
    fireEvent.click(screen.getByRole('button', { name: 'go' }));
    expect(retry).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('busy')).toHaveTextContent('true');

    await act(async () => {
      resolveRetry({ isError: false });
    });
    expect(screen.getByTestId('busy')).toHaveTextContent('false');
  });
});
