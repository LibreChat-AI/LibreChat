/**
 * @jest-environment jsdom
 */
import { getDefaultStore } from 'jotai';
import { Tools, EModelEndpoint } from 'librechat-data-provider';
import { act, render, screen } from '@testing-library/react';
import { ContentParts, ContentRow } from '@librechat/chat/components';
import type {
  StoredContentPart,
  TAttachment,
  TConversation,
  TMessage,
} from 'librechat-data-provider';
import type { MessagePartsHost } from '@librechat/chat/react';
import type { ReactNode } from 'react';
import {
  ptcTraceKey,
  MessageContext,
  useMessagesHost,
  ptcTraceByToolCallId,
  sandboxStartingByToolCallId,
  createMessagesHost,
  useMessagePartsHost,
  createMessagePartsHost,
  MessagePartsHostProvider,
} from '@librechat/chat/react';
import { createRendererHost } from '../src/components/pane/renderers';
import { initEnglish } from '../src/__fixtures__/i18n';

/**
 * An app that supplies no parts host: no `MessagePartsHostProvider` and nothing registered with
 * `setDefaultMessagePartsHost`. The parts read the package's own host, so a transcript draws.
 */

beforeAll(initEnglish);

const toolCall = (id: string, name: string, args: unknown, output: string) => ({
  type: 'tool_call',
  tool_call: {
    id,
    name,
    args: JSON.stringify(args),
    output,
    progress: 1,
    type: 'tool_call',
    runStepStatus: 'completed',
  },
});

const content = [
  { type: 'think', think: 'Weighing the two options before answering.' },
  { type: 'text', text: 'Checking the records first.' },
  toolCall('lookup-1', 'lookup_records', { query: 'invoices' }, 'Found 3 records'),
  { type: 'text', text: 'Now the chart.' },
  toolCall('chart-1', 'execute_code', { lang: 'py', code: 'plot()' }, 'Saved chart.png'),
  { type: 'text', text: 'The second option is **cheaper**.' },
] as unknown as StoredContentPart[];

const attachments = [
  {
    type: 'text/csv',
    file_id: 'records',
    filename: 'records.csv',
    filepath: '/files/records.csv',
    toolCallId: 'lookup-1',
    messageId: 'reply-1',
    conversationId: 'convo-1',
  },
] as unknown as TAttachment[];

const conversation = {
  conversationId: 'convo-1',
  endpoint: EModelEndpoint.agents,
  model: 'gpt-x',
} as TConversation;

const reply = {
  messageId: 'reply-1',
  conversationId: 'convo-1',
  parentMessageId: 'user-1',
  isCreatedByUser: false,
  endpoint: EModelEndpoint.agents,
  model: 'gpt-x',
  sender: 'Assistant',
  text: '',
  content,
} as unknown as TMessage;

/**
 * What a drawing of the transcript shows: the answer as markdown, the reasoning row, the tool call
 * with the file it produced, and the code call with its source and output.
 */
async function drawn(): Promise<Record<string, unknown>> {
  /* The file row fades in on a timer of its own. */
  await act(() => new Promise((resolve) => setTimeout(resolve, 60)));
  return {
    answer: (await screen.findByText('cheaper')).tagName,
    reasoning: screen.queryByLabelText('Thoughts') != null,
    tool: screen.queryByTestId('tool-call')?.textContent,
    file: screen.queryByRole('button', { name: 'records.csv' }) != null,
    code: screen.queryByText('Finished analyzing') != null,
    source: screen.queryByText('plot()') != null,
    output: screen.queryByText('Saved chart.png') != null,
  };
}

const TRANSCRIPT = {
  answer: 'STRONG',
  reasoning: true,
  tool: expect.stringContaining('Ran lookup_records'),
  file: true,
  code: true,
  source: true,
  output: true,
};

describe('parts with no host supplied', () => {
  it('draws content parts: reasoning, a tool call, a code call and text', async () => {
    render(
      <ContentParts
        content={content}
        messageId="reply-1"
        conversationId="convo-1"
        attachments={attachments}
        isCreatedByUser={false}
        showThinking={false}
        isLast={true}
        isSubmitting={false}
        isLatestMessage={true}
      />,
    );
    expect(await drawn()).toEqual(TRANSCRIPT);
  });

  it('draws a content row around the same transcript', async () => {
    render(
      <ContentRow
        message={reply}
        conversation={conversation}
        index={0}
        label="Assistant"
        iconData={{ endpoint: EModelEndpoint.agents, model: 'gpt-x' }}
        hasConfiguredSender={false}
        isLast={true}
        isLatestMessage={true}
        isSubmitting={false}
        edit={false}
        enterEdit={() => undefined}
        attachments={attachments}
        hasParallelContent={false}
        fullWidth={false}
        toolbar={null}
      />,
    );
    expect(await drawn()).toEqual(TRANSCRIPT);
    expect(screen.getByText('Assistant')).toBeInTheDocument();
  });
});

describe('a host built from a few members', () => {
  function Probe({ children }: { children: (host: MessagePartsHost) => ReactNode }) {
    return <>{children(useMessagePartsHost())}</>;
  }

  it('keeps the members an app supplies and fills the rest with the package own', () => {
    const useFontSize = () => 'text-lg';
    const host = createMessagePartsHost({ useFontSize, useLaTeXParsing: undefined });
    const fallback = createMessagePartsHost();
    expect(host.useFontSize).toBe(useFontSize);
    expect(host.useLaTeXParsing).toBe(fallback.useLaTeXParsing);
    expect(host.useUserTextPreferences).toBe(fallback.useUserTextPreferences);
    expect(host.renderMarkdown).toBeUndefined();
  });

  it('reads the message a part is in and the default settings', () => {
    function Settings() {
      const host = useMessagePartsHost();
      const message = host.useMessage();
      const text = host.useUserTextPreferences();
      return (
        <p>
          {[
            message.messageId,
            message.partIndex,
            host.useFontSize(),
            host.useChatDirection(),
            host.useLaTeXParsing(),
            host.useShowThinking(),
            host.useAutoExpandTools(),
            text.enableUserMsgMarkdown,
            text.collapseLongUserMessages,
            text.usernameDisplay,
            host.usePtcTrace('reply-1', 'call-1').entries.length,
            host.useToolCallChrome().localize('com_ui_thoughts'),
          ]
            .map(String)
            .join(' ')}
        </p>
      );
    }
    render(
      <MessageContext.Provider value={{ messageId: 'reply-1', isExpanded: false, partIndex: 2 }}>
        <Settings />
      </MessageContext.Provider>,
    );
    expect(
      screen.getByText('reply-1 2 text-base auto true false false true true false 0 Thoughts'),
    ).toBeInTheDocument();
  });

  it('fades streamed text in unless the reader asked for reduced motion', () => {
    function Smooth() {
      return <p>{String(useMessagePartsHost().useSmoothStreaming())}</p>;
    }
    const first = render(<Smooth />);
    expect(screen.getByText('true')).toBeInTheDocument();
    first.unmount();

    const original = Object.getOwnPropertyDescriptor(window, 'matchMedia');
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: (query: string) => ({
        matches: query === '(prefers-reduced-motion: reduce)',
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }),
    });
    try {
      render(<Smooth />);
      expect(screen.getByText('false')).toBeInTheDocument();
    } finally {
      if (original) {
        Object.defineProperty(window, 'matchMedia', original);
      } else {
        Reflect.deleteProperty(window, 'matchMedia');
      }
    }
  });

  it("reads what the package's stream handlers wrote", () => {
    const store = getDefaultStore();
    const trace = ptcTraceByToolCallId(ptcTraceKey('reply-9', 'call-9'));
    store.set(trace, { entries: [], dropped: 3 });
    store.set(sandboxStartingByToolCallId('call-9'), true);
    function Live() {
      const host = useMessagePartsHost();
      return (
        <p>
          {host.usePtcTrace('reply-9', 'call-9').dropped}{' '}
          {String(host.useSandboxStarting('call-9'))}
        </p>
      );
    }
    const view = render(<Live />);
    try {
      expect(screen.getByText('3 true')).toBeInTheDocument();
    } finally {
      view.unmount();
      store.set(trace, { entries: [], dropped: 0 });
      store.set(sandboxStartingByToolCallId('call-9'), false);
    }
  });

  it('is the host a provider hands down, as built', () => {
    const host = createMessagePartsHost({ useFontSize: () => 'text-sm' });
    const seen: MessagePartsHost[] = [];
    render(
      <MessagePartsHostProvider host={host}>
        <Probe>
          {(current) => {
            seen.push(current);
            return current.useFontSize();
          }}
        </Probe>
      </MessagePartsHostProvider>,
    );
    expect(seen[0]).toBe(host);
    expect(screen.getByText('text-sm')).toBeInTheDocument();
  });

  it('builds a messages host the same way', () => {
    const useHour12 = () => true;
    const host = createMessagesHost({ useHour12, useFlatThread: undefined });
    const fallback = createMessagesHost();
    expect(host.useHour12).toBe(useHour12);
    expect(host.useFlatThread).toBe(fallback.useFlatThread);
    function Clock() {
      return <p>{String(useMessagesHost().useHour12())}</p>;
    }
    render(<Clock />);
    expect(screen.getByText('undefined')).toBeInTheDocument();
  });
});

it('renders registered tool and resource cards without replacing the built-in transcript', async () => {
  const host = createRendererHost({
    tools: { lookup_records: ({ toolCall }) => <div>Custom: {toolCall.output}</div> },
    resources: { 'ui://records': ({ resource }) => <div>Custom resource: {resource.uri}</div> },
  });
  const app: TAttachment = {
    type: Tools.ui_resources,
    messageId: 'reply-1',
    conversationId: 'convo-1',
    toolCallId: 'lookup-1',
    ui_resources: [
      {
        resourceId: 'records',
        uri: 'ui://records',
        mimeType: 'text/html;profile=mcp-app',
        toolName: 'lookup_records',
        serverName: 'fixture',
        text: '',
      },
    ],
  };
  render(
    <MessagePartsHostProvider host={host}>
      {host.renderContentParts?.({
        content,
        attachments: [...attachments, app],
        messageId: 'reply-1',
        conversationId: 'convo-1',
        isSubmitting: false,
        showThinking: false,
      })}
    </MessagePartsHostProvider>,
  );
  expect(await screen.findByText('Custom: Found 3 records')).toBeInTheDocument();
  expect(screen.getByText('Custom resource: ui://records')).toBeInTheDocument();
  expect(screen.getByText('cheaper')).toBeInTheDocument();
});
