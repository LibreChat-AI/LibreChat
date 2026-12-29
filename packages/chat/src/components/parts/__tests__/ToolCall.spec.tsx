/**
 * @jest-environment jsdom
 */
import React from 'react';
import { Provider, createStore } from 'jotai';
import { useLocalize } from '@librechat/client';
import { Tools, Constants } from 'librechat-data-provider';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react';
import type { ToolInfo, ToolInfoMatch, ToolInfoProps } from '../../partTypes';
import type { ToolProgress } from '../../../core/parts/progress';
import type { ToolCallChrome } from '../../../react/host';
import {
  LoneGroupContext,
  SoleToolContext,
  GeneratedToolLabelContext,
} from '../../../react/parts/disclosure';
import { createMessagePartsHost } from '../../../__fixtures__/partsHost';
import { toolProgressFamily } from '../../../react/stream/progress';
import { MessagePartsHostProvider } from '../../../react/host';
import { initEnglish } from '../../../__fixtures__/i18n';
import { ptcTraceKey } from '../../../react/stream/ptc';
import { ToolAuthWarningContext } from '../auth';
import ToolCall from '../ToolCall';

jest.mock('../ProgressText', () => ({
  __esModule: true,
  default: ({
    onClick,
    inProgressText,
    finishedText,
    subtitle,
  }: {
    onClick?: () => void;
    inProgressText?: string;
    finishedText?: string;
    subtitle?: string;
  }) => (
    <div data-testid="progress-text" onClick={onClick}>
      {finishedText || inProgressText}
      {subtitle ? <span data-testid="subtitle">{subtitle}</span> : null}
    </div>
  ),
}));

jest.mock('../ToolCallInfo', () => ({
  __esModule: true,
  default: (props: { input: string; output?: string | null }) => (
    <div data-testid="tool-call-info">{JSON.stringify(props)}</div>
  ),
}));

beforeAll(initEnglish);

const bindMCPOAuth = jest.fn();
const bindActionOAuth = jest.fn();
const logError = jest.fn();

/** Same anchor the app's openInNewTab uses, so the sign-in tests still see the click. */
function openUrl(url: string): void {
  const link = document.createElement('a');
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  document.body.appendChild(link);
  link.click();
  link.remove();
}

function AttachmentStub({ attachments }: { attachments?: unknown }) {
  return <div data-testid="attachment-group">{JSON.stringify(attachments)}</div>;
}

const chrome: Omit<ToolCallChrome, 'localize'> = {
  mcpServerNames: [],
  mcpIconUrl: () => undefined,
  bindMCPOAuth,
  bindActionOAuth,
  openUrl,
  logError,
  renderAttachments: (attachments) => <AttachmentStub attachments={attachments} />,
};

function Host({
  children,
  messageId = '',
  autoExpand = false,
}: {
  children: React.ReactNode;
  messageId?: string;
  autoExpand?: boolean;
}): React.ReactElement {
  const localize = useLocalize();
  return (
    <MessagePartsHostProvider
      host={createMessagePartsHost({
        useMessage: () => ({ messageId }),
        useAutoExpandTools: () => autoExpand,
        useToolCallChrome: () => ({ ...chrome, localize }),
      })}
    >
      {children}
    </MessagePartsHostProvider>
  );
}

describe('ToolCall', () => {
  const mockProps = {
    args: '{"test": "input"}',
    name: 'testFunction',
    output: 'Test output',
    initialProgress: 1,
    isSubmitting: false,
  };

  const renderWithRecoil = (component: React.ReactElement) => render(<Host>{component}</Host>);

  beforeEach(() => {
    jest.clearAllMocks();
    bindMCPOAuth.mockResolvedValue({ success: true });
    bindActionOAuth.mockResolvedValue({ success: true });
  });

  describe('a call the reviewer kept from running', () => {
    it.each([
      ['Blocked: no', '{}', 'Not run: testFunction'],
      ['Error: use the other tool', '{"intent":"Delete the file"}', 'Not run: Delete the file'],
    ])('says so on the row and to a screen reader (output %s)', (output, args, text) => {
      const { container } = renderWithRecoil(
        <ToolCall {...mockProps} args={args} output={output} runStepStatus="completed" notRun />,
      );
      expect(screen.getByTestId('progress-text')).toHaveTextContent(text);
      expect(container.querySelector('[aria-live="polite"]')).toHaveTextContent(text);
    });
  });

  describe('progress of a running tool', () => {
    const d = Constants.mcp_delimiter;
    const key = ptcTraceKey('reply', 'call-1');
    const renderCall = (props: { isSubmitting: boolean; output?: string }) => {
      const store = createStore();
      render(
        <Provider store={store}>
          <Host messageId="reply">
            <ToolCall
              args=""
              name={`import${d}sales`}
              toolCallId="call-1"
              initialProgress={props.isSubmitting ? 0.1 : 1}
              {...props}
            />
          </Host>
        </Provider>,
      );
      return (value: ToolProgress | null) => act(() => store.set(toolProgressFamily(key), value));
    };

    it('shows it on the line in place of the server, and whole in the opened card', () => {
      const report = renderCall({ isSubmitting: true });
      expect(screen.getByTestId('subtitle')).toHaveTextContent('in sales');

      report({ progress: 5, total: 12, message: 'Reading **a** <b>file</b>' });
      const text = '5 of 12 · Reading **a** <b>file</b>';
      expect(screen.getByTestId('subtitle').textContent).toBe(text);

      fireEvent.click(screen.getByTestId('progress-text'));
      expect(screen.getAllByText(text)).toHaveLength(2);

      report({ progress: 6 });
      expect(screen.getByTestId('subtitle')).toHaveTextContent('in sales');
    });

    it('shows nothing of it once the tool has finished', () => {
      const report = renderCall({ isSubmitting: false, output: 'done' });
      report({ progress: 5, total: 12, message: 'Reading' });
      expect(screen.getByTestId('subtitle')).toHaveTextContent('in sales');
      expect(screen.queryByText(/5 of 12/)).not.toBeInTheDocument();
    });
  });

  describe('client tool handoff', () => {
    it.each(['testFunction', `lookup${Constants.mcp_delimiter}server`, 'read_file'])(
      'announces the caller handoff %s with its original name',
      async (name) => {
        await act(async () => {
          renderWithRecoil(
            <ToolCall
              {...mockProps}
              name={name}
              clientToolCall
              initialProgress={0.1}
              isSubmitting={false}
              output={undefined}
            />,
          );
        });
        expect(screen.getByTestId('progress-text')).toHaveTextContent(
          `Requested ${name} from client`,
        );
        expect(screen.queryByText('Cancelled')).not.toBeInTheDocument();
      },
    );
    it.each(['', 'client result'])(
      'treats a received result %j as completed rather than a handoff',
      async (output) => {
        await act(async () => {
          renderWithRecoil(
            <ToolCall
              {...mockProps}
              clientToolCall
              runStepStatus="completed"
              isSubmitting={false}
              output={output}
            />,
          );
        });
        expect(screen.getByTestId('progress-text')).toHaveTextContent('Ran testFunction');
      },
    );
    it('keeps a genuinely cancelled client call cancelled', async () => {
      await act(async () => {
        renderWithRecoil(
          <ToolCall
            {...mockProps}
            clientToolCall
            runStepStatus="cancelled"
            isSubmitting={false}
            output={undefined}
          />,
        );
      });
      expect(screen.getByTestId('progress-text')).toHaveTextContent('Cancelled');
    });
  });

  describe('tool preparation feedback', () => {
    it('announces preparation and then execution without calling the tool during argument streaming', () => {
      const props = {
        ...mockProps,
        output: null,
        initialProgress: 0.1,
        isSubmitting: true,
        toolPreparationStartedAt: 1_000,
      };
      const { rerender } = renderWithRecoil(<ToolCall {...props} />);
      expect(screen.getByText('Preparing testFunction')).toBeInTheDocument();
      rerender(
        <Host>
          <ToolCall {...props} toolDispatchedAt={4_000} />
        </Host>,
      );
      expect(screen.getByText('Calling testFunction')).toBeInTheDocument();
    });
  });

  describe('intent label', () => {
    it('renders a streaming intent as the live label before args are complete', () => {
      renderWithRecoil(
        <ToolCall
          {...mockProps}
          args={'{"intent":"Searching for OAuth handling in the callbac'}
          output={null}
          initialProgress={0.5}
          isSubmitting={true}
        />,
      );
      expect(
        screen.getAllByText(/Searching for OAuth handling in the callbac/).length,
      ).toBeGreaterThan(0);
      /** The aria-live region keeps its STABLE generic value while the intent
       *  streams. An atomic polite region would otherwise re-announce the
       *  whole growing sentence on every delta. */
      expect(screen.getByText('Preparing testFunction')).toBeInTheDocument();
    });

    it('keeps the intent as the settled label instead of the generic completion text', () => {
      renderWithRecoil(
        <ToolCall {...mockProps} args={'{"intent":"Looking up the customer record","q":"acme"}'} />,
      );
      expect(screen.getAllByText('Looking up the customer record').length).toBeGreaterThan(0);
      expect(screen.queryByText('Ran testFunction')).not.toBeInTheDocument();
    });

    it('falls back to the generic labels when args carry no intent', () => {
      renderWithRecoil(<ToolCall {...mockProps} />);
      expect(screen.getAllByText('Ran testFunction').length).toBeGreaterThan(0);
    });
  });

  it('uses a friendly label for the set_memory tool', () => {
    renderWithRecoil(<ToolCall {...mockProps} name="set_memory" />);

    expect(screen.getByTestId('progress-text')).toHaveTextContent('Ran Save memory');
    expect(screen.queryByText(/set_memory/)).not.toBeInTheDocument();
  });

  describe('attachments prop passing', () => {
    it('should pass attachments to ToolCallInfo when provided', () => {
      const attachments = [
        {
          type: Tools.ui_resources,
          messageId: 'msg123',
          toolCallId: 'tool456',
          conversationId: 'conv789',
          [Tools.ui_resources]: {
            '0': { type: 'button', label: 'Click me' },
          },
        },
      ];

      renderWithRecoil(<ToolCall {...mockProps} attachments={attachments as never} />);

      expect(screen.getByTestId('attachment-group')).toBeInTheDocument();

      fireEvent.click(screen.getByTestId('progress-text'));

      expect(screen.getByTestId('tool-call-info')).toBeInTheDocument();
    });

    it('should render ToolCallInfo without attachment-group when no attachments', () => {
      renderWithRecoil(<ToolCall {...mockProps} />);

      expect(screen.queryByTestId('attachment-group')).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId('progress-text'));

      expect(screen.getByTestId('tool-call-info')).toBeInTheDocument();
    });
  });

  describe('attachment group rendering', () => {
    it('should render AttachmentGroup when attachments are provided', () => {
      const attachments = [
        {
          type: Tools.ui_resources,
          messageId: 'msg123',
          toolCallId: 'tool456',
          conversationId: 'conv789',
          [Tools.ui_resources]: {
            '0': { type: 'chart', data: [] },
          },
        },
      ];

      renderWithRecoil(<ToolCall {...mockProps} attachments={attachments as never} />);

      const attachmentGroup = screen.getByTestId('attachment-group');
      expect(attachmentGroup).toBeInTheDocument();
      expect(attachmentGroup.textContent).toBe(JSON.stringify(attachments));
    });

    it("draws the package's file rows when the host's chrome names no attachment renderer", () => {
      const bare = createMessagePartsHost({
        useToolCallChrome: () => ({
          ...chrome,
          localize: (key) => key,
          renderAttachments: undefined,
        }),
      });
      const attachments = [
        { type: 'text/csv', file_id: 'log', filename: 'log.csv', filepath: '/files/log.csv' },
      ];

      render(
        <MessagePartsHostProvider host={bare}>
          <ToolCall {...mockProps} attachments={attachments as never} />
        </MessagePartsHostProvider>,
      );

      expect(screen.getByRole('button', { name: 'log.csv' })).toBeInTheDocument();
      expect(screen.queryByTestId('attachment-group')).not.toBeInTheDocument();
    });

    it('should not render AttachmentGroup when attachments is empty array', () => {
      renderWithRecoil(<ToolCall {...mockProps} attachments={[]} />);

      expect(screen.queryByTestId('attachment-group')).not.toBeInTheDocument();
    });

    it('should not render AttachmentGroup when hideAttachments is true (grouped path)', () => {
      const attachments = [
        {
          type: Tools.ui_resources,
          messageId: 'msg-hide',
          toolCallId: 'tool-hide',
          conversationId: 'conv-hide',
          [Tools.ui_resources]: { '0': { type: 'chart', data: [] } },
        },
      ];

      renderWithRecoil(
        <ToolCall {...mockProps} attachments={attachments as never} hideAttachments />,
      );

      expect(screen.queryByTestId('attachment-group')).not.toBeInTheDocument();
    });

    it('should render AttachmentGroup when hideAttachments is false explicitly', () => {
      const attachments = [
        {
          type: Tools.ui_resources,
          messageId: 'msg-show',
          toolCallId: 'tool-show',
          conversationId: 'conv-show',
          [Tools.ui_resources]: { '0': { type: 'chart', data: [] } },
        },
      ];

      renderWithRecoil(
        <ToolCall {...mockProps} attachments={attachments as never} hideAttachments={false} />,
      );

      expect(screen.getByTestId('attachment-group')).toBeInTheDocument();
    });
  });

  describe('tool call info visibility', () => {
    it('should mount tool call info only after expanding via the header', () => {
      renderWithRecoil(<ToolCall {...mockProps} />);

      // Collapsed info stays unmounted until the first expansion
      expect(screen.queryByTestId('tool-call-info')).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId('progress-text'));
      expect(screen.getByTestId('tool-call-info')).toBeInTheDocument();
    });

    it('should pass input and output props to ToolCallInfo', () => {
      renderWithRecoil(<ToolCall {...mockProps} />);
      fireEvent.click(screen.getByTestId('progress-text'));

      const toolCallInfo = screen.getByTestId('tool-call-info');
      const props = JSON.parse(toolCallInfo.textContent!);

      expect(props.input).toBe('{"test": "input"}');
      expect(props.output).toBe('Test output');
    });
  });

  describe('authentication flow', () => {
    it('should show sign-in button when auth URL is provided', () => {
      const open = jest.spyOn(window, 'open').mockImplementation(() => null);
      const click = jest
        .spyOn(HTMLAnchorElement.prototype, 'click')
        .mockImplementation(() => undefined);

      renderWithRecoil(
        <ToolCall
          {...mockProps}
          initialProgress={0.5} // Less than 1 so it's not complete
          auth="https://auth.example.com"
          isSubmitting={true} // Should be submitting for auth to show
        />,
      );

      const signInButton = screen.getByText('Sign-in to auth.example.com');
      expect(signInButton).toBeInTheDocument();

      fireEvent.click(signInButton);
      expect(click).toHaveBeenCalledTimes(1);
      const link = click.mock.instances[0] as unknown as HTMLAnchorElement;
      expect(link.href).toBe('https://auth.example.com/');
      expect(link.target).toBe('_blank');
      expect(link.rel).toBe('noopener noreferrer');
      /** A features string makes WebKit request a popup window, which iOS web apps cannot open. */
      expect(open).not.toHaveBeenCalled();

      click.mockRestore();
      open.mockRestore();
    });

    describe('MCP sign-in', () => {
      const callbackUrl = 'https://chat.example.com/api/mcp/clickhouse/oauth/callback';
      const mcpAuth = `https://mcp.example.com/authorize?redirect_uri=${encodeURIComponent(callbackUrl)}`;
      const mcpProps = {
        ...mockProps,
        name: `oauth${Constants.mcp_delimiter}clickhouse`,
        auth: mcpAuth,
        initialProgress: 0.5,
        isSubmitting: true,
      };
      let click: jest.SpyInstance;

      beforeEach(() => {
        click = jest
          .spyOn(HTMLAnchorElement.prototype, 'click')
          .mockImplementation(() => undefined);
      });

      afterEach(() => {
        click.mockRestore();
      });

      const signInButton = () => screen.getByRole('button', { name: 'Sign-in to clickhouse' });

      it('binds when the prompt appears and opens the provider within the tap', async () => {
        bindMCPOAuth.mockResolvedValue({ success: true });
        renderWithRecoil(<ToolCall {...mcpProps} />);
        expect(bindMCPOAuth).toHaveBeenCalledWith('clickhouse');
        await waitFor(() => expect(signInButton()).toBeEnabled());

        fireEvent.click(signInButton());

        expect(click).toHaveBeenCalledTimes(1);
        expect((click.mock.instances[0] as unknown as HTMLAnchorElement).href).toBe(mcpAuth);
        expect(bindMCPOAuth).toHaveBeenCalledTimes(2);
        expect(bindMCPOAuth).toHaveBeenLastCalledWith('clickhouse');
      });

      it('claims the shared CSRF binding for the prompt the user taps', async () => {
        bindMCPOAuth.mockResolvedValue({ success: true });
        const notionCallback = 'https://chat.example.com/api/mcp/notion/oauth/callback';
        const notionAuth = `https://notion.example.com/authorize?redirect_uri=${encodeURIComponent(notionCallback)}`;
        const notionButton = () => screen.getByRole('button', { name: 'Sign-in to notion' });
        renderWithRecoil(
          <>
            <ToolCall {...mcpProps} />
            <ToolCall
              {...mcpProps}
              name={`oauth${Constants.mcp_delimiter}notion`}
              auth={notionAuth}
            />
          </>,
        );
        await waitFor(() => expect(signInButton()).toBeEnabled());
        await waitFor(() => expect(notionButton()).toBeEnabled());
        expect(bindMCPOAuth).toHaveBeenLastCalledWith('notion');

        fireEvent.click(signInButton());

        expect(click).toHaveBeenCalledTimes(1);
        expect((click.mock.instances[0] as unknown as HTMLAnchorElement).href).toBe(mcpAuth);
        expect(bindMCPOAuth).toHaveBeenLastCalledWith('clickhouse');
      });

      it('keeps sign-in disabled until the bind lands', async () => {
        let finishBind: (() => void) | undefined;
        bindMCPOAuth.mockReturnValue(
          new Promise((resolve) => {
            finishBind = () => resolve({ success: true });
          }),
        );
        renderWithRecoil(<ToolCall {...mcpProps} />);

        expect(signInButton()).toBeDisabled();
        expect(signInButton()).toHaveAttribute('aria-busy', 'true');
        fireEvent.click(signInButton());
        expect(click).not.toHaveBeenCalled();

        finishBind!();
        await waitFor(() => expect(signInButton()).toBeEnabled());
        fireEvent.click(signInButton());
        expect(click).toHaveBeenCalledTimes(1);
      });

      it('retries a failed bind on tap instead of opening the provider', async () => {
        bindMCPOAuth
          .mockRejectedValueOnce(new Error('bind failed'))
          .mockResolvedValue({ success: true });
        renderWithRecoil(<ToolCall {...mcpProps} />);
        await waitFor(() => expect(logError).toHaveBeenCalled());
        await waitFor(() => expect(signInButton()).toBeEnabled());

        fireEvent.click(signInButton());

        expect(click).not.toHaveBeenCalled();
        expect(screen.getByRole('alert')).toHaveTextContent(
          'Authentication failed. Please try again.',
        );
        await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
        expect(bindMCPOAuth).toHaveBeenCalledTimes(2);
        await waitFor(() => expect(signInButton()).toBeEnabled());

        fireEvent.click(signInButton());
        expect(click).toHaveBeenCalledTimes(1);
      });

      it('uses the configured server title on the button and exposes the auth host in a tooltip', async () => {
        const titledHost = createMessagePartsHost({
          useToolCallChrome: () => ({
            ...chrome,
            localize: (key, values) =>
              key === 'com_ui_sign_in_to_domain' ? `Sign-in to ${values?.[0]}` : key,
            mcpServerTitle: (server) => (server === 'clickhouse' ? 'ClickHouse Cloud' : undefined),
          }),
        });
        render(
          <MessagePartsHostProvider host={titledHost}>
            <ToolCall {...mcpProps} />
          </MessagePartsHostProvider>,
        );

        const button = screen.getByRole('button', { name: 'Sign-in to ClickHouse Cloud' });
        await waitFor(() => expect(button).toBeEnabled());
        expect(button).not.toHaveAttribute('title');

        fireEvent.keyDown(document.body, { key: 'Tab' });
        act(() => button.focus());
        expect(await screen.findByRole('tooltip')).toHaveTextContent('mcp.example.com');
      });

      it('keeps the auth hostname for non-MCP action OAuth calls', () => {
        const actionCallback = 'https://chat.example.com/api/actions/action-1/oauth/callback';
        renderWithRecoil(
          <ToolCall
            {...mockProps}
            name="action_name"
            initialProgress={0.5}
            isSubmitting={true}
            auth={`https://auth.example.com/authorize?redirect_uri=${encodeURIComponent(actionCallback)}`}
          />,
        );

        expect(
          screen.getByRole('button', { name: 'Sign-in to auth.example.com' }),
        ).toBeInTheDocument();
      });
    });

    it('should not show auth section when cancelled', () => {
      renderWithRecoil(
        <ToolCall
          {...mockProps}
          auth="https://auth.example.com"
          initialProgress={0.5}
          isSubmitting={false} // Not submitting + progress < 1 = cancelled
        />,
      );

      expect(screen.queryByText('Sign-in to auth.example.com')).not.toBeInTheDocument();
    });

    it('should not show auth section when progress is complete', () => {
      renderWithRecoil(
        <ToolCall
          {...mockProps}
          auth="https://auth.example.com"
          initialProgress={1}
          isSubmitting={false}
        />,
      );

      expect(screen.queryByText('Sign-in to auth.example.com')).not.toBeInTheDocument();
    });
  });

  describe('edge cases', () => {
    it('should handle undefined args', () => {
      renderWithRecoil(<ToolCall {...mockProps} args={undefined as never} />);
      fireEvent.click(screen.getByTestId('progress-text'));

      const toolCallInfo = screen.getByTestId('tool-call-info');
      const props = JSON.parse(toolCallInfo.textContent!);
      expect(props.input).toBe('');
    });

    it('should handle null output', () => {
      renderWithRecoil(<ToolCall {...mockProps} output={null} />);
      fireEvent.click(screen.getByTestId('progress-text'));

      const toolCallInfo = screen.getByTestId('tool-call-info');
      const props = JSON.parse(toolCallInfo.textContent!);
      expect(props.output).toBeNull();
    });
  });

  describe('MCP OAuth detection', () => {
    const d = Constants.mcp_delimiter;

    it('shows the trust warning for an ungrouped authentication call', () => {
      renderWithRecoil(
        <ToolCall
          {...mockProps}
          initialProgress={0.5}
          isSubmitting={true}
          output=""
          auth="https://auth.example.com"
        />,
      );

      expect(
        screen.getByRole('button', { name: 'Sign-in to auth.example.com' }),
      ).toBeInTheDocument();
      expect(screen.getByText('Only allow sites you trust.')).toBeInTheDocument();
    });

    it('keeps the sign-in action while a group suppresses the repeated warning', () => {
      renderWithRecoil(
        <ToolAuthWarningContext.Provider value>
          <ToolCall
            {...mockProps}
            initialProgress={0.5}
            isSubmitting={true}
            output=""
            auth="https://auth.example.com"
          />
        </ToolAuthWarningContext.Provider>,
      );

      expect(
        screen.getByRole('button', { name: 'Sign-in to auth.example.com' }),
      ).toBeInTheDocument();
      expect(screen.queryByText('Only allow sites you trust.')).not.toBeInTheDocument();
    });

    it('should detect MCP OAuth from delimiter in tool-call name', () => {
      renderWithRecoil(
        <ToolCall
          {...mockProps}
          name={`oauth${d}my-server`}
          initialProgress={0.5}
          isSubmitting={true}
          auth="https://auth.example.com"
        />,
      );
      const subtitle = screen.getByTestId('subtitle');
      expect(subtitle.textContent).toBe('in my-server');
    });

    it('should preserve full server name when it contains the delimiter substring', () => {
      renderWithRecoil(
        <ToolCall
          {...mockProps}
          name={`oauth${d}foo${d}bar`}
          initialProgress={0.5}
          isSubmitting={true}
          auth="https://auth.example.com"
        />,
      );
      const subtitle = screen.getByTestId('subtitle');
      expect(subtitle.textContent).toBe(`in foo${d}bar`);
    });

    it('should display server name (not "oauth") as function_name for OAuth tool calls', () => {
      renderWithRecoil(
        <ToolCall
          {...mockProps}
          name={`oauth${d}my-server`}
          initialProgress={1}
          isSubmitting={false}
          output="done"
          auth="https://auth.example.com"
        />,
      );
      const progressText = screen.getByTestId('progress-text');
      expect(progressText.textContent).toContain('Ran my-server');
      expect(progressText.textContent).not.toContain('Ran oauth');
    });

    it('should display server name even when auth is cleared (post-completion)', () => {
      // After OAuth completes, createOAuthEnd re-emits the toolCall without auth.
      // The display should still show the server name, not literal "oauth".
      renderWithRecoil(
        <ToolCall
          {...mockProps}
          name={`oauth${d}my-server`}
          initialProgress={1}
          isSubmitting={false}
          output="done"
        />,
      );
      const progressText = screen.getByTestId('progress-text');
      expect(progressText.textContent).toContain('Ran my-server');
      expect(progressText.textContent).not.toContain('Ran oauth');
    });

    it('should fallback to auth URL redirect_uri when name lacks delimiter', () => {
      const authUrl =
        'https://oauth.example.com/authorize?redirect_uri=' +
        encodeURIComponent('https://app.example.com/api/mcp/my-server/oauth/callback');
      renderWithRecoil(
        <ToolCall
          {...mockProps}
          name="bare_name"
          initialProgress={0.5}
          isSubmitting={true}
          auth={authUrl}
        />,
      );
      const subtitle = screen.getByTestId('subtitle');
      expect(subtitle.textContent).toBe('in my-server');
    });

    it('should display server name (not raw tool-call ID) in fallback path finished text', () => {
      const authUrl =
        'https://oauth.example.com/authorize?redirect_uri=' +
        encodeURIComponent('https://app.example.com/api/mcp/my-server/oauth/callback');
      renderWithRecoil(
        <ToolCall
          {...mockProps}
          name="bare_name"
          initialProgress={1}
          isSubmitting={false}
          output="done"
          auth={authUrl}
        />,
      );
      const progressText = screen.getByTestId('progress-text');
      expect(progressText.textContent).toContain('Ran my-server');
      expect(progressText.textContent).not.toContain('bare_name');
    });

    it('should show normalized server name when it contains _mcp_ after prefixing', () => {
      // Server named oauth@mcp@server normalizes to oauth_mcp_server,
      // gets prefixed to oauth_mcp_oauth_mcp_server. Client parses:
      // func="oauth", server="oauth_mcp_server". Visually awkward but
      // semantically correct. The normalized name IS oauth_mcp_server.
      renderWithRecoil(
        <ToolCall
          {...mockProps}
          name={`oauth${d}oauth${d}server`}
          initialProgress={0.5}
          isSubmitting={true}
          auth="https://auth.example.com"
        />,
      );
      const subtitle = screen.getByTestId('subtitle');
      expect(subtitle.textContent).toBe(`in oauth${d}server`);
    });

    it('should not misidentify non-MCP action auth as MCP via fallback', () => {
      const authUrl =
        'https://oauth.example.com/authorize?redirect_uri=' +
        encodeURIComponent('https://app.example.com/api/actions/xyz/oauth/callback');
      renderWithRecoil(
        <ToolCall
          {...mockProps}
          name="action_name"
          initialProgress={0.5}
          isSubmitting={true}
          auth={authUrl}
        />,
      );
      expect(screen.queryByTestId('subtitle')).not.toBeInTheDocument();
    });
  });

  describe('A11Y-04: screen reader status announcements', () => {
    it('includes sr-only aria-live region for status announcements', () => {
      renderWithRecoil(
        <ToolCall
          {...mockProps}
          initialProgress={1}
          isSubmitting={false}
          name="test_func"
          output="result"
        />,
      );

      const liveRegion = document.querySelector('[aria-live="polite"]');
      expect(liveRegion).not.toBeNull();
      expect(liveRegion!.className).toContain('sr-only');
    });
  });
});

describe('ToolCall failure fast path', () => {
  const failedProps = {
    args: '{"url":"https://x"}',
    name: 'fetch_page',
    output: 'Error: tool call failed: HTTP 429 from github.com\nretry after 60',
    initialProgress: 1,
    isSubmitting: false,
  };

  it('spends the subtitle on the first line of the error', () => {
    render(
      <Host>
        <ToolCall {...failedProps} />
      </Host>,
    );
    expect(screen.getByTestId('subtitle')).toHaveTextContent('HTTP 429 from github.com');
  });
});

describe('ToolCall sole tool disclosure', () => {
  it('keeps the row of an only MCP call, the one place its function name shows', () => {
    render(
      <Host>
        <SoleToolContext.Provider value>
          <ToolCall
            args='{"query":"weather"}'
            name="search_documents_mcp_Workspace"
            output="sunny"
            initialProgress={1}
            isSubmitting={false}
          />
        </SoleToolContext.Provider>
      </Host>,
    );
    expect(screen.getByTestId('tool-call')).toBeInTheDocument();
  });

  it('drops its row when its group holds one call inside a phase of several', () => {
    render(
      <Host>
        <SoleToolContext.Provider value={false}>
          <LoneGroupContext.Provider value>
            <ToolCall
              args='{"query":"weather"}'
              name="lookup"
              output="sunny"
              initialProgress={1}
              isSubmitting={false}
            />
          </LoneGroupContext.Provider>
        </SoleToolContext.Provider>
      </Host>,
    );
    expect(screen.queryByTestId('tool-call')).not.toBeInTheDocument();
    expect(screen.getByTestId('tool-call-info')).toBeInTheDocument();
  });

  it.each([['{}'], ['[]']])(
    'keeps the row of an only call whose arguments are %s and output is empty',
    (args) => {
      render(
        <Host>
          <SoleToolContext.Provider value>
            <ToolCall
              args={args}
              name="lookup"
              output=""
              initialProgress={1}
              isSubmitting={false}
              runStepStatus="completed"
            />
          </SoleToolContext.Provider>
        </Host>,
      );
      expect(screen.getByTestId('tool-call')).toBeInTheDocument();
    },
  );

  it('keeps the row of an only call whose output is only whitespace', () => {
    render(
      <Host>
        <SoleToolContext.Provider value>
          <ToolCall
            args="{}"
            name="lookup"
            output={'  \n '}
            initialProgress={1}
            isSubmitting={false}
            runStepStatus="completed"
          />
        </SoleToolContext.Provider>
      </Host>,
    );
    expect(screen.getByTestId('tool-call')).toBeInTheDocument();
  });

  it('keeps the row of an only call whose output blocks render as empty text', () => {
    render(
      <Host>
        <SoleToolContext.Provider value>
          <ToolCall
            args="{}"
            name="lookup"
            output={JSON.stringify([{ type: 'text', text: '  ' }])}
            initialProgress={1}
            isSubmitting={false}
            runStepStatus="completed"
          />
        </SoleToolContext.Provider>
      </Host>,
    );
    expect(screen.getByTestId('tool-call')).toBeInTheDocument();
  });

  it('keeps the row of an only call that is still running', () => {
    render(
      <Host>
        <SoleToolContext.Provider value>
          <ToolCall
            args='{"query":"weather"}'
            name="lookup"
            output=""
            initialProgress={0.5}
            isSubmitting
          />
        </SoleToolContext.Provider>
      </Host>,
    );
    expect(screen.getByTestId('tool-call')).toBeInTheDocument();
  });

  it('keeps the row of an only call that carries a model-authored intent', () => {
    render(
      <Host>
        <SoleToolContext.Provider value>
          <ToolCall
            args='{"intent":"Look up the weather","query":"weather"}'
            name="lookup"
            output="sunny"
            initialProgress={1}
            isSubmitting={false}
          />
        </SoleToolContext.Provider>
      </Host>,
    );
    expect(screen.getByTestId('tool-call')).toBeInTheDocument();
  });

  it('keeps the row of an only action call, which names the operation and domain', () => {
    render(
      <Host>
        <SoleToolContext.Provider value>
          <ToolCall
            args='{"query":"weather"}'
            name="get_weather_action_api---example---com"
            output="sunny"
            initialProgress={1}
            isSubmitting={false}
          />
        </SoleToolContext.Provider>
      </Host>,
    );
    expect(screen.getByTestId('tool-call')).toBeInTheDocument();
  });

  it('drops its own row once the only call has settled, leaving the info panel', () => {
    render(
      <Host>
        <SoleToolContext.Provider value>
          <ToolCall
            args='{"query":"weather"}'
            name="lookup"
            output="sunny"
            initialProgress={1}
            isSubmitting={false}
          />
        </SoleToolContext.Provider>
      </Host>,
    );
    expect(screen.queryByTestId('tool-call')).not.toBeInTheDocument();
    expect(screen.getByTestId('tool-call-info')).toBeInTheDocument();
  });

  it('opens the only call of a group when it returned no output but has arguments', () => {
    const { container } = render(
      <Host>
        <SoleToolContext.Provider value>
          <ToolCall
            args='{"query":"weather"}'
            name="lookup"
            output=""
            initialProgress={1}
            isSubmitting={false}
          />
        </SoleToolContext.Provider>
      </Host>,
    );
    const panel = container.querySelector('[style*="--tool-expand-rows"]') as HTMLElement;
    expect(panel.style.getPropertyValue('--tool-expand-rows')).toBe('1fr');
    expect(screen.getByTestId('tool-call-info')).toBeInTheDocument();
  });

  it('keeps the preference opening a call only once it has output', () => {
    const { container } = render(
      <Host autoExpand>
        <ToolCall
          args='{"query":"weather"}'
          name="lookup"
          output=""
          initialProgress={1}
          isSubmitting={false}
        />
      </Host>,
    );
    const panel = container.querySelector('[style*="--tool-expand-rows"]') as HTMLElement;
    expect(panel.style.getPropertyValue('--tool-expand-rows')).toBe('0fr');
  });
});

describe('generated single-tool label', () => {
  it.each(['search_documents_mcp_Workspace', 'get_weather_action_api---example---com', 'lookup'])(
    'replaces the completed %s row with its panel',
    (name) => {
      render(
        <Host>
          <GeneratedToolLabelContext.Provider value>
            <ToolCall
              name={name}
              args='{"intent":"Check weather","query":"weather"}'
              output="sunny"
              initialProgress={1}
              isSubmitting={false}
            />
          </GeneratedToolLabelContext.Provider>
        </Host>,
      );
      expect(screen.queryByTestId('tool-call')).not.toBeInTheDocument();
    },
  );
  it('keeps the output available without a second disclosure', () => {
    render(
      <Host>
        <GeneratedToolLabelContext.Provider value>
          <ToolCall
            name="search_documents_mcp_Workspace"
            args='{"query":"weather"}'
            output="sunny"
            initialProgress={1}
            isSubmitting={false}
          />
        </GeneratedToolLabelContext.Provider>
      </Host>,
    );
    expect(screen.getByTestId('tool-call-info')).toBeInTheDocument();
  });
});

describe('a host body for the expanded card', () => {
  it('draws the host body in place of the parameters and output, with the same call', () => {
    const info = ({ name, args, output }: ToolInfoProps) => (
      <div data-testid="host-body">{`${name}|${args}|${output}`}</div>
    );
    render(
      <Host autoExpand>
        <ToolCall
          name="run_select_query"
          args={{ query: 'SELECT 1' }}
          output="[1]"
          initialProgress={1}
          isSubmitting={false}
          info={info}
        />
      </Host>,
    );
    expect(screen.getByTestId('host-body')).toHaveTextContent(
      'run_select_query|{ "query": "SELECT 1" }|[1]',
    );
    expect(screen.queryByTestId('tool-call-info')).not.toBeInTheDocument();
    expect(screen.getByTestId('progress-text')).toHaveTextContent('Ran run_select_query');
  });

  it('finds a body by server, and tells it the name without the server', () => {
    const body = ({ name, functionName, domain }: ToolInfoProps) => (
      <div data-testid="host-body">{[name, functionName, domain].join('|')}</div>
    );
    const matchInfo = jest.fn(({ domain }: ToolInfoMatch) =>
      domain === 'warehouse' ? body : undefined,
    );
    const call = (name: string, info?: ToolInfo) => (
      <Host autoExpand>
        <ToolCall
          key={name}
          name={name}
          args="{}"
          output="[1]"
          initialProgress={1}
          isSubmitting={false}
          matchInfo={matchInfo}
          info={info}
        />
      </Host>
    );
    const { rerender } = render(call('run_query_mcp_warehouse'));
    expect(screen.getByTestId('host-body')).toHaveTextContent(
      'run_query_mcp_warehouse|run_query|warehouse',
    );

    rerender(call('forecast_mcp_weather'));
    expect(screen.queryByTestId('host-body')).not.toBeInTheDocument();
    expect(screen.getByTestId('tool-call-info')).toBeInTheDocument();

    rerender(call('calculator'));
    expect(matchInfo).toHaveBeenLastCalledWith({
      name: 'calculator',
      functionName: 'calculator',
      domain: undefined,
    });

    rerender(call('list_tables_mcp_warehouse', () => <div data-testid="named-body" />));
    expect(screen.getByTestId('named-body')).toBeInTheDocument();
    expect(screen.queryByTestId('host-body')).not.toBeInTheDocument();
  });

  it('mounts a stateful host body on its own, so opening and closing the card keeps working', () => {
    function Tabs({ output }: ToolInfoProps) {
      const [tab, setTab] = React.useState('query');
      return (
        <button type="button" onClick={() => setTab('results')}>
          {tab === 'query' ? 'Query tab' : `Results ${output}`}
        </button>
      );
    }
    render(
      <Host>
        <ToolCall
          name="run_select_query"
          args='{"query":"SELECT 1"}'
          output="[1]"
          initialProgress={1}
          isSubmitting={false}
          info={Tabs}
        />
      </Host>,
    );
    expect(screen.queryByText('Query tab')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('progress-text'));
    fireEvent.click(screen.getByRole('button', { name: 'Query tab' }));
    expect(screen.getByRole('button', { name: 'Results [1]' })).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('progress-text'));
    fireEvent.click(screen.getByTestId('progress-text'));
    expect(screen.getByRole('button', { name: /Query tab|Results \[1\]/ })).toBeInTheDocument();
  });

  it('keeps the package body when the host gives none', () => {
    render(
      <Host autoExpand>
        <ToolCall
          name="run_select_query"
          args='{"query":"SELECT 1"}'
          output="[1]"
          initialProgress={1}
          isSubmitting={false}
        />
      </Host>,
    );
    expect(screen.getByTestId('tool-call-info')).toHaveTextContent('SELECT 1');
  });
});
