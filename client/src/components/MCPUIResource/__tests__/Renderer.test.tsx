import { SecretInput } from '@librechat/client';
import { UIResourceRenderer as LegacyUIResourceRenderer } from '@mcp-ui/client';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TStartupConfig, UIResource } from 'librechat-data-provider';
import { MCPAppsPolicyProvider } from '~/Providers/MCPAppsPolicyContext';
import LiveAnnouncer from '~/a11y/LiveAnnouncer';
import UIResourceRenderer from '../Renderer';

/** The SDK renders raw HTML as an inline iframe, so its stand-in may sit inside a paragraph too. */
jest.mock('@mcp-ui/client', () => ({
  UIResourceRenderer: jest.fn(({ resource, onUIAction }) => (
    <iframe
      title={resource.uri}
      data-testid="legacy-ui-resource"
      data-mime-type={resource.mimeType}
      onClick={() => onUIAction?.({ type: 'prompt', payload: { prompt: mockPrompt } })}
    />
  )),
}));

let mockReadOnly = false;
let mockConversation = 'first';
let mockPrompt = 'First request';
jest.mock('~/Providers/MessagesViewContext', () => ({
  useIsMessagesViewReadOnly: () => mockReadOnly,
  useOptionalMessagesConversation: () => ({ conversationId: mockConversation }),
}));

const mockLegacyRenderer = LegacyUIResourceRenderer as jest.MockedFunction<
  typeof LegacyUIResourceRenderer
>;

const renderEnabled = (ui: React.ReactElement, maxActionPreviewChars?: number) =>
  render(ui, {
    wrapper: ({ children }) => (
      <MCPAppsPolicyProvider
        startupConfig={
          {
            mcpApps: { enabled: true, legacyHtmlEnabled: true, maxActionPreviewChars },
          } as TStartupConfig
        }
        ready
        userId="user-1"
      >
        {children}
      </MCPAppsPolicyProvider>
    ),
  });

describe('UIResourceRenderer', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('loads several resources inside a paragraph without invalid markup or announcements', async () => {
    /** The lazy component keeps its module once resolved, so only the first render in this file can see it pending. */
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const nestingWarnings = () =>
      consoleError.mock.calls.filter(([message]) => String(message).includes('validateDOMNesting'));
    const resources = ['first', 'second', 'third'].map(
      (id): UIResource => ({
        resourceId: id,
        uri: `ui://${id}`,
        mimeType: 'text/html',
        text: `<p>${id}</p>`,
      }),
    );

    /** Markdown places an inline resource in a span inside the paragraph that holds its marker. */
    renderEnabled(
      <p>
        <span>
          {resources.map((resource) => (
            <UIResourceRenderer key={resource.resourceId} resource={resource} />
          ))}
        </span>
      </p>,
    );

    expect(screen.getAllByText('Loading interactive view...')).toHaveLength(3);
    expect(mockLegacyRenderer).not.toHaveBeenCalled();
    /** A paragraph cannot hold a block element, and React says so when a fallback is one. */
    expect(nestingWarnings()).toEqual([]);
    /** The viewer opened none of these, so a single load must not announce itself once per resource. */
    expect(screen.queryAllByRole('status')).toHaveLength(0);

    /**
     * The mocked SDK chunk settles through promise callbacks alone, so they have all run by the
     * next task; inside `act`, React then commits the revealed boundaries before it returns.
     */
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

    expect(screen.getAllByTestId('legacy-ui-resource')).toHaveLength(3);
    expect(screen.queryByText('Loading interactive view...')).not.toBeInTheDocument();
    expect(nestingWarnings()).toEqual([]);
  });

  it('closes for the focus in a field for a secret and keeps a message that waits', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const resource: UIResource = {
      resourceId: 'form',
      uri: 'ui://form',
      mimeType: 'text/html',
      text: '<p>form</p>',
    };
    const page = (hasField: boolean) => (
      <LiveAnnouncer>
        <p>
          <UIResourceRenderer resource={resource} onSubmit={jest.fn()} />
        </p>
        {hasField && <SecretInput aria-label="Key" />}
      </LiveAnnouncer>
    );
    const view = renderEnabled(page(true));
    fireEvent.click(await screen.findByTestId('legacy-ui-resource'));
    expect(await screen.findByText('First request')).toBeInTheDocument();

    act(() => screen.getByLabelText('Key').focus());
    expect(screen.queryByTestId('legacy-ui-resource')).not.toBeInTheDocument();
    expect(screen.getByText('The interactive view is closed for now')).toBeInTheDocument();
    expect(screen.getByText('First request')).toBeInTheDocument();
    expect(
      consoleError.mock.calls.filter(([message]) => String(message).includes('validateDOMNesting')),
    ).toEqual([]);

    view.rerender(page(false));
    expect(await screen.findByTestId('legacy-ui-resource')).toBeInTheDocument();
    expect(screen.queryByText('The interactive view is closed for now')).not.toBeInTheDocument();
    expect(screen.getByText('First request')).toBeInTheDocument();
  });

  it.each([
    'application/vnd.mcp-ui.remote-dom+javascript',
    'application/vnd.mcp-ui.remote-dom',
    'text/uri-list',
    'text/html;profile=mcp-app',
  ])('blocks MIME type %s from the legacy renderer', (mimeType) => {
    const resource: UIResource = {
      resourceId: 'unsafe-resource',
      uri: 'ui://unsafe',
      mimeType,
      text: "root.innerHTML='<img src=x onerror=alert(window.origin)>'",
    };

    const { container } = renderEnabled(<UIResourceRenderer resource={resource} />);

    expect(container).toBeEmptyDOMElement();
    expect(mockLegacyRenderer).not.toHaveBeenCalled();
  });

  it('blocks malformed non-string MIME values', () => {
    const resource: UIResource = {
      resourceId: 'malformed-resource',
      uri: 'ui://malformed',
      mimeType: 1 as unknown as string,
      text: '<p>Malformed resource</p>',
    };

    const { container } = renderEnabled(<UIResourceRenderer resource={resource} />);

    expect(container).toBeEmptyDOMElement();
    expect(mockLegacyRenderer).not.toHaveBeenCalled();
  });

  it('forces text/html through the raw HTML renderer without popup permissions', async () => {
    const resource: UIResource = {
      resourceId: 'html-resource',
      uri: 'ui://html',
      mimeType: 'text/html',
      contentType: 'remoteDom',
      text: '<p>Safe iframe content</p>',
    };

    renderEnabled(
      <UIResourceRenderer
        resource={resource}
        htmlProps={{ sandboxPermissions: 'allow-popups allow-same-origin' }}
      />,
    );

    expect(await screen.findByTestId('legacy-ui-resource')).toBeInTheDocument();
    expect(mockLegacyRenderer).toHaveBeenCalledWith(
      expect.objectContaining({
        resource: expect.not.objectContaining({ contentType: expect.anything() }),
        htmlProps: {},
        supportedContentTypes: ['rawHtml'],
      }),
      expect.any(Object),
    );
  });

  it.each(['text/html; charset=utf-8', 'TEXT/HTML'])(
    'normalizes HTML MIME type %s',
    async (mimeType) => {
      const resource: UIResource = {
        resourceId: 'html-resource',
        uri: 'ui://html',
        mimeType,
        text: '<p>Safe iframe content</p>',
      };

      renderEnabled(<UIResourceRenderer resource={resource} />);

      await waitFor(() =>
        expect(mockLegacyRenderer).toHaveBeenCalledWith(
          expect.objectContaining({
            resource: expect.objectContaining({ mimeType: 'text/html' }),
            supportedContentTypes: ['rawHtml'],
          }),
          expect.any(Object),
        ),
      );
    },
  );

  it.each([undefined, null])(
    'defaults an absent MIME type (%s) to legacy HTML',
    async (mimeType) => {
      const resource = {
        resourceId: 'legacy-resource',
        uri: 'ui://legacy',
        mimeType,
        text: '<p>Legacy resource</p>',
      } as unknown as UIResource;

      renderEnabled(<UIResourceRenderer resource={resource} />);

      await waitFor(() =>
        expect(mockLegacyRenderer).toHaveBeenCalledWith(
          expect.objectContaining({
            resource: expect.objectContaining({ mimeType: 'text/html' }),
          }),
          expect.any(Object),
        ),
      );
    },
  );

  it('does not reinterpret an explicit empty MIME type as HTML', () => {
    const resource: UIResource = {
      resourceId: 'empty-resource',
      uri: 'ui://empty',
      mimeType: '',
      text: '<p>Explicitly untyped</p>',
    };

    const { container } = renderEnabled(<UIResourceRenderer resource={resource} />);

    expect(container).toBeEmptyDOMElement();
    expect(mockLegacyRenderer).not.toHaveBeenCalled();
  });

  it('does not invoke the legacy SDK without an enabled host policy', () => {
    const resource: UIResource = {
      resourceId: 'stored-html',
      uri: 'ui://legacy/stored',
      mimeType: 'text/html',
      text: '<p>Stored legacy view</p>',
    };

    const { container } = render(<UIResourceRenderer resource={resource} />);

    expect(container).toBeEmptyDOMElement();
    expect(mockLegacyRenderer).not.toHaveBeenCalled();
  });
});

describe('legacy action confirmation', () => {
  const resource: UIResource = { resourceId: 'first', uri: 'ui://first', mimeType: 'text/html' };

  beforeEach(() => {
    mockReadOnly = false;
    mockConversation = 'first';
    mockPrompt = 'First request';
  });

  it('keeps the first reviewed text when the iframe sends a replacement', async () => {
    const submit = jest.fn();
    renderEnabled(<UIResourceRenderer resource={resource} onSubmit={submit} />);
    const frame = await screen.findByTestId('legacy-ui-resource');
    fireEvent.click(frame);
    mockPrompt = 'Replacement';
    fireEvent.click(frame);
    expect(screen.getByText('First request')).toBeInTheDocument();
    expect(screen.queryByText('Replacement')).not.toBeInTheDocument();
    expect(submit).not.toHaveBeenCalled();
  });

  it('retains the reviewed message until the chat accepts submission', async () => {
    const submit = jest.fn().mockReturnValueOnce(false);
    renderEnabled(<UIResourceRenderer resource={resource} onSubmit={submit} />);
    fireEvent.click(await screen.findByTestId('legacy-ui-resource'));
    const send = screen.getByRole('button', { name: 'Send as new message' });
    fireEvent.click(send);
    expect(screen.getByText('First request')).toBeInTheDocument();
    fireEvent.click(send);
    expect(submit).toHaveBeenNthCalledWith(2, { text: 'First request' });
    expect(screen.queryByText('First request')).not.toBeInTheDocument();
  });

  it('uses the host preview limit and still accepts a subsequent shorter request', async () => {
    const submit = jest.fn();
    renderEnabled(<UIResourceRenderer resource={resource} onSubmit={submit} />, 32);
    const frame = await screen.findByTestId('legacy-ui-resource');
    mockPrompt = 'x'.repeat(33);
    fireEvent.click(frame);
    expect(screen.getByRole('status')).toHaveTextContent('longer than 32 characters');
    expect(submit).not.toHaveBeenCalled();
    mockPrompt = 'Shorter request';
    fireEvent.click(frame);
    expect(screen.getByText('Shorter request')).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('lets the deployment raise the preview limit', async () => {
    const submit = jest.fn();
    renderEnabled(<UIResourceRenderer resource={resource} onSubmit={submit} />, 20_000);
    mockPrompt = 'x'.repeat(17_000);
    fireEvent.click(await screen.findByTestId('legacy-ui-resource'));
    expect(screen.getByText(mockPrompt)).toBeInTheDocument();
    expect(submit).not.toHaveBeenCalled();
  });

  it('clears a proposal when the host switches conversations', async () => {
    const submit = jest.fn();
    const view = () => <UIResourceRenderer resource={resource} onSubmit={submit} />;
    const { rerender } = renderEnabled(view());
    fireEvent.click(await screen.findByTestId('legacy-ui-resource'));
    expect(screen.getByText('First request')).toBeInTheDocument();

    mockConversation = 'second';
    rerender(view());
    expect(screen.queryByText('First request')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send as new message' })).not.toBeInTheDocument();
    expect(submit).not.toHaveBeenCalled();
  });

  it('does not offer confirmation in a read-only view', async () => {
    mockReadOnly = true;
    const submit = jest.fn();
    renderEnabled(<UIResourceRenderer resource={resource} onSubmit={submit} />);
    fireEvent.click(await screen.findByTestId('legacy-ui-resource'));
    expect(screen.queryByText('First request')).not.toBeInTheDocument();
    expect(submit).not.toHaveBeenCalled();
  });
});
