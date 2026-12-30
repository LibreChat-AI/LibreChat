import React from 'react';
import { RecoilRoot } from 'recoil';
import { render as rtlRender, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ErrorTypes, ContentTypes, ARTIFACT_GUIDE, ViolationTypes } from 'librechat-data-provider';
import type { TAttachment, TMessage, TMessageContentParts } from 'librechat-data-provider';
import SearchContent, {
  rendersMarkdownLite,
} from '~/components/Chat/Messages/Content/SearchContent';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

/** `Container` reads message context for sequential-agent layout; not under test. */
jest.mock('@librechat/chat/components', () => ({
  ...jest.requireActual('@librechat/chat/components'),
  Container: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
/**
 * Stands in for the chat package's dispatcher so this spec asserts routing; its copy is
 * `Error.spec.tsx`'s. It reports both identities it could render with: the row it was handed and
 * the surrounding source.
 */
jest.mock('@librechat/chat/dist/components/errors/ErrorText.cjs', () => {
  const { useErrorSource } = jest.requireActual('~/components/Messages/Content/Error/source');
  return {
    __esModule: true,
    default: function ErrorDispatcher({ text, message }: { text: string; message?: TMessage }) {
      const source = useErrorSource();
      return (
        <span
          data-testid="error-dispatcher"
          data-endpoint={message?.endpoint}
          data-source-endpoint={source?.endpoint}
          data-source-agent={source?.partAgentId}
        >
          {text}
        </span>
      );
    },
  };
});

jest.mock('../MarkdownLite', () => {
  const { useMediaContext } = jest.requireActual('~/Providers/MediaContext');
  function MockMarkdownLite({ content }: { content: string }) {
    const { filesByName } = useMediaContext();
    return (
      <div data-testid="markdown-lite" data-files={[...(filesByName?.keys() ?? [])].join(',')}>
        {content}
      </div>
    );
  }
  return {
    __esModule: true,
    default: MockMarkdownLite,
  };
});

const message = (overrides: Partial<TMessage> = {}): TMessage =>
  ({ messageId: 'm', text: 'hi', ...overrides }) as TMessage;

function render(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return rtlRender(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

describe('rendersMarkdownLite', () => {
  it('is true when there are no content parts to render', () => {
    expect(rendersMarkdownLite(message())).toBe(true);
    expect(rendersMarkdownLite(message({ content: [] }))).toBe(true);
  });

  it('is false once content parts drive the rendering', () => {
    expect(
      rendersMarkdownLite(
        message({ content: [{ type: ContentTypes.TEXT, text: 'hi' } as TMessageContentParts] }),
      ),
    ).toBe(false);
  });

  it('is false for a failed row, which renders through the error dispatcher', () => {
    expect(rendersMarkdownLite(message({ error: true }))).toBe(false);
  });
});

describe('SearchContent', () => {
  /** Search and shared views persist no content parts for a failed turn, only its payload. */
  it('routes a failed row to the error dispatcher instead of rendering its payload', () => {
    const text = JSON.stringify({ type: ErrorTypes.NO_USER_KEY });
    render(
      <RecoilRoot>
        <SearchContent message={message({ error: true, text, endpoint: 'openAI' })} />
      </RecoilRoot>,
    );

    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByTestId('error-dispatcher')).toHaveAttribute('data-endpoint', 'openAI');
    expect(screen.queryByTestId('markdown-lite')).not.toBeInTheDocument();
  });

  it('leaves what stands for a file to its card, where the row has one', () => {
    const content = [
      { type: ContentTypes.TEXT, text: 'Look at this' },
      { type: ContentTypes.TEXT, text: '[Image]' },
    ] as TMessageContentParts[];
    const shown = (files?: TMessage['files']) => {
      const row = message({ isCreatedByUser: true, content, files });
      const view = render(
        <RecoilRoot>
          <SearchContent message={row} />
        </RecoilRoot>,
      );
      const text = view.container.textContent;
      view.unmount();
      return text;
    };
    expect(shown([{ file_id: 'a', parts: [1] }])).toBe('Look at this');
    expect(shown()).toBe('Look at this[Image]');
  });

  it('keeps rendering an ordinary text-only row as markdown', () => {
    render(
      <RecoilRoot>
        <SearchContent message={message({ text: 'A plain answer.' })} />
      </RecoilRoot>,
    );

    expect(screen.getByTestId('markdown-lite')).toHaveTextContent('A plain answer.');
    expect(screen.queryByTestId('error-dispatcher')).not.toBeInTheDocument();
  });

  /** `Part` renders an error part without its message, so the row has to supply its identity. */
  it("gives an error part its row's identity", () => {
    const text = JSON.stringify({ type: ViolationTypes.MESSAGE_LIMIT });
    render(
      <RecoilRoot>
        <SearchContent
          message={message({
            endpoint: 'anthropic',
            content: [{ type: ContentTypes.ERROR, error: text } as TMessageContentParts],
          })}
        />
      </RecoilRoot>,
    );

    const dispatcher = screen.getByTestId('error-dispatcher');
    expect(dispatcher).toHaveTextContent(text);
    expect(dispatcher).not.toHaveAttribute('data-endpoint');
    expect(dispatcher).toHaveAttribute('data-source-endpoint', 'anthropic');
  });

  it('leaves out the artifact guide unless it failed, and keeps the place of what follows', () => {
    const guide = (output: string, runStepStatus?: string) =>
      ({
        type: ContentTypes.TOOL_CALL,
        tool_call: {
          id: 'guide',
          name: ARTIFACT_GUIDE,
          args: '{}',
          progress: 1,
          output,
          runStepStatus,
        },
      }) as TMessageContentParts;
    const text = JSON.stringify({ type: ViolationTypes.MESSAGE_LIMIT });
    const draw = (first: TMessageContentParts) =>
      render(
        <RecoilRoot>
          <SearchContent
            message={message({
              endpoint: 'agents',
              model: 'agent_root',
              content: [
                first,
                {
                  type: ContentTypes.AGENT_UPDATE,
                  agent_update: { agentId: 'agent_writer', index: 1 },
                } as TMessageContentParts,
                { type: ContentTypes.ERROR, error: text } as TMessageContentParts,
              ],
            })}
          />
        </RecoilRoot>,
      );
    const { unmount } = draw(guide('# How to write artifacts'));
    expect(screen.queryByText(/artifact_guide/i)).not.toBeInTheDocument();
    expect(screen.getByTestId('error-dispatcher')).toHaveAttribute(
      'data-source-agent',
      'agent_writer',
    );
    unmount();
    draw(guide('Error processing tool artifact_guide: unavailable', 'failed'));
    expect(screen.getAllByText(/artifact_guide/i).length).toBeGreaterThan(0);
  });

  it('resolves an error part after a handoff to the agent the run was handed to', () => {
    const text = JSON.stringify({ type: ViolationTypes.MESSAGE_LIMIT });
    render(
      <RecoilRoot>
        <SearchContent
          message={message({
            endpoint: 'agents',
            model: 'agent_root',
            content: [
              { type: ContentTypes.TEXT, text: 'Drafting the outline.' },
              {
                type: ContentTypes.AGENT_UPDATE,
                agent_update: { agentId: 'agent_writer', index: 1 },
              } as TMessageContentParts,
              { type: ContentTypes.ERROR, error: text } as TMessageContentParts,
            ] as TMessageContentParts[],
          })}
        />
      </RecoilRoot>,
    );

    expect(screen.getByTestId('error-dispatcher')).toHaveAttribute(
      'data-source-agent',
      'agent_writer',
    );
  });

  it('publishes MediaContext filesByName for message attachments', () => {
    const deck = {
      filename: 'deck.pptx',
      filepath: '/api/share/s1/files/f1',
      file_id: 'f1',
    } as unknown as TAttachment;
    render(
      <RecoilRoot>
        <SearchContent
          message={message({ text: 'See [deck](/mnt/data/deck.pptx)' })}
          attachments={[deck]}
        />
      </RecoilRoot>,
    );

    expect(screen.getByTestId('markdown-lite')).toHaveAttribute('data-files', 'deck.pptx');
  });

  it('shows the unfinished notice when stopped before the first word or on plain text', () => {
    const { unmount } = render(
      <RecoilRoot>
        <SearchContent
          message={message({ isCreatedByUser: false, unfinished: true, text: '', content: [] })}
        />
      </RecoilRoot>,
    );
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole('alert')).toHaveTextContent(
      'This response stopped before it finished. Regenerate it or send a new message.',
    );
    unmount();

    render(
      <RecoilRoot>
        <SearchContent
          message={message({ isCreatedByUser: false, unfinished: true, text: 'Partial' })}
        />
      </RecoilRoot>,
    );
    expect(screen.getByTestId('markdown-lite')).toHaveTextContent('Partial');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole('alert')).toHaveTextContent(
      'This response stopped before it finished. Regenerate it or send a new message.',
    );
  });

  it('adds no notice to a reply that a person stopped after something was written', () => {
    render(
      <RecoilRoot>
        <SearchContent
          message={message({
            isCreatedByUser: false,
            unfinished: true,
            finish_reason: 'cancelled',
            text: 'Partial',
          })}
        />
      </RecoilRoot>,
    );
    expect(screen.getByTestId('markdown-lite')).toHaveTextContent('Partial');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('reads "Stopped" for a reply that a person stopped before its first word', () => {
    render(
      <RecoilRoot>
        <SearchContent
          message={message({
            isCreatedByUser: false,
            unfinished: true,
            finish_reason: 'cancelled',
            text: '',
          })}
        />
      </RecoilRoot>,
    );
    expect(screen.getByRole('status')).toHaveTextContent('Stopped');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('does not add an unfinished notice alongside an error part on an unfinished reply', () => {
    render(
      <RecoilRoot>
        <SearchContent
          message={message({
            isCreatedByUser: false,
            unfinished: true,
            content: [
              {
                type: ContentTypes.ERROR,
                error: 'Approval expired before a decision was made',
              } as TMessageContentParts,
            ],
          })}
        />
      </RecoilRoot>,
    );

    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByTestId('error-dispatcher')).toHaveTextContent(
      'Approval expired before a decision was made',
    );
  });
});
