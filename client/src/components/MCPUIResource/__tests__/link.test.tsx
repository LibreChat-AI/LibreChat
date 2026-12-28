import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TStartupConfig, UIResource } from 'librechat-data-provider';
import { MCPAppsPolicyProvider } from '~/Providers/MCPAppsPolicyContext';
import LiveAnnouncer from '~/a11y/LiveAnnouncer';
import UIResourceRenderer from '../Renderer';

type ResponseMessage = {
  type: string;
  messageId?: string;
  payload?: Record<string, unknown>;
};

const makeResource = (id: string): UIResource => ({
  resourceId: id,
  uri: `ui://demo/${id}`,
  mimeType: 'text/html',
  text: `<p>${id}</p>`,
});

const renderCards = (resources: UIResource[], maxActionPreviewChars?: number) =>
  render(
    <MCPAppsPolicyProvider
      startupConfig={
        {
          mcpApps: { enabled: true, legacyHtmlEnabled: true, maxActionPreviewChars },
        } as TStartupConfig
      }
      ready
      userId="user-1"
    >
      <LiveAnnouncer>
        <p>
          {resources.map((resource) => (
            <UIResourceRenderer
              key={resource.resourceId}
              resource={resource}
              onSubmit={jest.fn()}
            />
          ))}
        </p>
      </LiveAnnouncer>
    </MCPAppsPolicyProvider>,
  );

const attachFrame = (frame: HTMLIFrameElement) => {
  const received: unknown[] = [];
  Object.defineProperty(frame.contentWindow, 'postMessage', {
    configurable: true,
    value: (data: unknown) => {
      received.push(data);
    },
  });
  return {
    post: (messageId: string, payload?: unknown) => {
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: frame.contentWindow,
            origin: 'null',
            data: { type: 'link', messageId, payload },
          }),
        );
      });
    },
    responsesFor: (messageId: string) =>
      received.filter(
        (msg): msg is ResponseMessage =>
          typeof msg === 'object' &&
          msg !== null &&
          (msg as { type?: unknown }).type === 'ui-message-response' &&
          (msg as { messageId?: unknown }).messageId === messageId,
      ),
  };
};

describe('legacy MCP-UI link actions', () => {
  const preventNav = (event: MouseEvent) => {
    if (event.target instanceof Element && event.target.closest('a[href]')) {
      event.preventDefault();
    }
  };

  let consoleError: jest.SpyInstance;
  let nowSpy: jest.SpyInstance;
  let clock = 10_000;

  beforeEach(() => {
    clock += 5_000;
    nowSpy = jest.spyOn(performance, 'now').mockImplementation(() => clock);
    consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    document.addEventListener('click', preventNav);
  });

  afterEach(() => {
    document.removeEventListener('click', preventNav);
    consoleError.mockRestore();
    nowSpy.mockRestore();
  });

  it('confirms valid http(s) links, rejects unsafe or declined ones honestly, and keeps focus sane', async () => {
    renderCards([makeResource('card-1')], 128);

    const frame = (await screen.findByTitle(
      'MCP HTML Resource (Embedded Content)',
    )) as HTMLIFrameElement;
    const card = attachFrame(frame);

    // 1. Valid https URL waits for confirmation and opens only after user agrees.
    card.post('link-https', { url: 'https://example.com/docs?tab=1' });
    const dialog = await screen.findByRole('dialog', { name: 'Open this link?' });
    expect(dialog).toHaveTextContent('https://example.com/docs?tab=1');
    expect(screen.getByText('https://example.com/docs?tab=1')).toHaveFocus();
    expect(card.responsesFor('link-https')).toHaveLength(0);

    // Concurrent second link while dialog is open does not replace the URL and rejects honestly.
    card.post('link-concurrent', { url: 'https://attacker.example/swap' });
    await waitFor(() => expect(card.responsesFor('link-concurrent')).toHaveLength(1));
    expect(card.responsesFor('link-concurrent')[0].payload?.error).toMatchObject({ code: 'busy' });
    expect(dialog).toHaveTextContent('https://example.com/docs?tab=1');

    const openLink = screen.getByRole('link', { name: 'Open link' });
    expect(openLink).toHaveAttribute('href', 'https://example.com/docs?tab=1');
    expect(openLink).toHaveAttribute('target', '_blank');
    expect(openLink).toHaveAttribute('rel', 'noopener noreferrer');

    fireEvent.click(openLink);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(card.responsesFor('link-https')).toHaveLength(1));
    expect(card.responsesFor('link-https')[0].payload?.error).toBeUndefined();
    expect(card.responsesFor('link-https')[0].payload?.response).toEqual({ opened: true });

    // 2. Sequential link works immediately after approval; Escape declines, restores focus, and guards re-asks.
    card.post('link-http', { url: 'http://example.com/second' });
    const secondDialog = await screen.findByRole('dialog', { name: 'Open this link?' });
    expect(secondDialog).toHaveTextContent('http://example.com/second');
    fireEvent.keyDown(secondDialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(card.responsesFor('link-http')).toHaveLength(1));
    expect(card.responsesFor('link-http')[0].payload?.error).toMatchObject({ code: 'declined' });
    expect(card.responsesFor('link-http')[0].payload?.response).toBeUndefined();
    expect(frame).toHaveFocus();

    // Immediate re-ask right after decline is rejected during the quiet period to prevent dialog traps.
    card.post('link-spam', { url: 'https://example.com/spam' });
    await waitFor(() => expect(card.responsesFor('link-spam')).toHaveLength(1));
    expect(card.responsesFor('link-spam')[0].payload?.error).toMatchObject({
      code: 'rate_limited',
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // After the quiet period passes, subsequent link requests work again.
    clock += 1_100;
    card.post('link-after-cooldown', { url: 'https://example.com/after' });
    expect(await screen.findByRole('dialog', { name: 'Open this link?' })).toHaveTextContent(
      'https://example.com/after',
    );
    fireEvent.click(screen.getByRole('link', { name: 'Open link' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    // 3. Disallowed schemes, userinfo, relative, malformed/missing, and oversized URLs are refused honestly.
    const refused: Array<[string, unknown, string]> = [
      ['bad-mailto', { url: 'mailto:user@example.com' }, 'invalid_url'],
      ['bad-js', { url: 'javascript:alert(1)' }, 'invalid_url'],
      ['bad-data', { url: 'data:text/html,<script>alert(1)</script>' }, 'invalid_url'],
      ['bad-userinfo', { url: 'https://trusted.example@evil.example/' }, 'invalid_url'],
      ['bad-relative', { url: '/relative/path' }, 'invalid_url'],
      ['bad-proto-rel', { url: '//evil.example/path' }, 'invalid_url'],
      ['bad-empty', { url: '' }, 'invalid_url'],
      ['bad-missing', undefined, 'invalid_url'],
      ['bad-long', { url: `https://example.com/${'a'.repeat(130)}` }, 'url_too_long'],
      ['bad-utf8-long', { url: `https://example.com/${'é'.repeat(30)}` }, 'url_too_long'],
    ];
    for (const [id, payload, code] of refused) {
      card.post(id, payload);
      await waitFor(() => expect(card.responsesFor(id)).toHaveLength(1));
      expect(card.responsesFor(id)[0].payload?.error).toMatchObject({ code });
      expect(card.responsesFor(id)[0].payload?.response).toBeUndefined();
    }
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(
      consoleError.mock.calls.filter(([msg]) => String(msg).includes('validateDOMNesting')),
    ).toEqual([]);
  });

  it('shares the active guard and decline cooldown across cards and cancels pending links on unmount', async () => {
    const view = renderCards([makeResource('card-a'), makeResource('card-b')]);
    const frames = (await screen.findAllByTitle(
      'MCP HTML Resource (Embedded Content)',
    )) as HTMLIFrameElement[];
    const cardA = attachFrame(frames[0]);
    const cardB = attachFrame(frames[1]);

    cardA.post('a-1', { url: 'https://example.com/a' });
    const dialog = await screen.findByRole('dialog', { name: 'Open this link?' });
    expect(dialog).toHaveTextContent('https://example.com/a');

    cardB.post('b-1', { url: 'https://evil.example/b' });
    await waitFor(() => expect(cardB.responsesFor('b-1')).toHaveLength(1));
    expect(cardB.responsesFor('b-1')[0].payload?.error).toMatchObject({ code: 'busy' });
    expect(screen.getAllByRole('dialog')).toHaveLength(1);

    // Declining card A also enforces the quiet period against card B.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    cardB.post('b-2', { url: 'https://evil.example/b2' });
    await waitFor(() => expect(cardB.responsesFor('b-2')).toHaveLength(1));
    expect(cardB.responsesFor('b-2')[0].payload?.error).toMatchObject({ code: 'rate_limited' });

    clock += 1_100;
    cardA.post('a-2', { url: 'https://example.com/a2' });
    expect(await screen.findByRole('dialog', { name: 'Open this link?' })).toHaveTextContent(
      'https://example.com/a2',
    );
    view.unmount();
    await waitFor(() => expect(cardA.responsesFor('a-2')).toHaveLength(1));
    expect(cardA.responsesFor('a-2')[0].payload?.error).toMatchObject({ code: 'cancelled' });
  });
});
