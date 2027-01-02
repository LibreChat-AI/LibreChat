/**
 * @jest-environment jsdom
 */
import React from 'react';
import remarkGfm from 'remark-gfm';
import ReactMarkdown from 'react-markdown';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TAttachment, TMessage, TUser } from 'librechat-data-provider';
import type { MessagePartsHost } from '../../../react/host';
import {
  ConversationFilesContext,
  ConversationFilesProvider,
  MediaContext,
  MediaBaseContext,
  ProtectedImageContext,
} from '../../../react/parts/media';
import {
  buildFilesByName,
  buildAttachmentsByName,
  buildConversationFilesByName,
} from '../../../core/media';
import { createMessagePartsHost } from '../../../__fixtures__/partsHost';
import { markdownElements, markdownPreviewElements } from '../elements';
import { CodeBlockProvider } from '../../../react/parts/codeIndex';
import { MessagePartsHostProvider } from '../../../react/host';
import { SCHEME_OPTIONS, sandboxUrlTransform } from '../url';
import { resetImageCaches } from '../../../core/dimensions';
import { triggerDownload } from '../../../core/download';
import { initEnglish } from '../../../__fixtures__/i18n';
import MarkdownErrorBoundary from '../Boundary';
import MarkdownLite from '../Lite';

beforeAll(initEnglish);

jest.mock('../../../core/download', () => ({
  ...jest.requireActual('../../../core/download'),
  triggerDownload: jest.fn(),
}));

beforeAll(() => {
  window.IntersectionObserver = class {
    observe() {}
    disconnect() {}
  } as unknown as typeof IntersectionObserver;
});

type Elements = typeof markdownElements;

function drawSandboxLink(
  href: string,
  turnFiles: TAttachment[] = [],
  conversationFiles: TAttachment[] = [],
  overrides: Partial<MessagePartsHost> = {},
) {
  const conversation = buildConversationFilesByName([
    { attachments: conversationFiles } as unknown as TMessage,
  ]);
  return render(
    <MessagePartsHostProvider host={createMessagePartsHost(overrides)}>
      <ConversationFilesContext.Provider value={conversation}>
        <MediaContext.Provider value={{ filesByName: buildFilesByName(turnFiles) }}>
          <ReactMarkdown
            components={markdownElements}
            urlTransform={sandboxUrlTransform}
            remarkRehypeOptions={SCHEME_OPTIONS}
          >
            {`[link text](${href})`}
          </ReactMarkdown>
        </MediaContext.Provider>
      </ConversationFilesContext.Provider>
    </MessagePartsHostProvider>,
  );
}

function draw(
  text: string,
  overrides: Partial<MessagePartsHost> = {},
  elements: Elements = markdownElements,
  attachments?: TAttachment[],
) {
  return render(
    <MessagePartsHostProvider host={createMessagePartsHost(overrides)}>
      <MediaContext.Provider
        value={{ attachmentsByName: attachments && buildAttachmentsByName(attachments) }}
      >
        <CodeBlockProvider>
          <ReactMarkdown remarkPlugins={[remarkGfm]} components={elements}>
            {text}
          </ReactMarkdown>
        </CodeBlockProvider>
      </MediaContext.Provider>
    </MessagePartsHostProvider>,
  );
}

const FENCES = '```python\nprint(1)\n```\n\n`inline`\n\n```js\nlet a;\n```\n';

describe('markdown code', () => {
  it('draws a fence as the package’s code block when the host adds nothing', () => {
    const { container } = draw(FENCES);
    const blocks = container.querySelectorAll('code.hljs');
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toHaveClass('language-python');
    expect(blocks[0]).toHaveTextContent('print(1)');
    expect(screen.getAllByRole('button', { name: 'Copy code' })).toHaveLength(2);
    expect(screen.getByText('inline').tagName).toBe('CODE');
    expect(screen.getByText('inline')).not.toHaveClass('hljs');
  });

  it('hands a reply’s fences to the host in document order, as executable', () => {
    const renderCodeBlock = jest.fn(({ lang, blockIndex }) => (
      <div data-testid="block">{`${lang}:${blockIndex}`}</div>
    ));
    draw(FENCES, { renderCodeBlock });
    expect(screen.getAllByTestId('block').map((block) => block.textContent)).toEqual([
      'python:0',
      'js:1',
    ]);
    for (const [props] of renderCodeBlock.mock.calls) {
      expect(props.executable).toBe(true);
    }
  });

  it('hands a preview’s fences to the host as not executable', () => {
    const renderCodeBlock = jest.fn(({ lang }) => <div data-testid="block">{lang}</div>);
    draw('```python\nprint(1)\n```\n', { renderCodeBlock }, markdownPreviewElements);
    expect(screen.getByTestId('block')).toHaveTextContent('python');
    expect(renderCodeBlock).toHaveBeenCalledWith(
      expect.objectContaining({ executable: false, lang: 'python' }),
    );
  });

  it('selects the whole of an inline code span on double click', () => {
    draw('`inline`');
    fireEvent.doubleClick(screen.getByText('inline'));
    expect(window.getSelection()?.toString()).toBe('inline');
  });
});

describe('markdown mermaid fences', () => {
  const DIAGRAMS = '```mermaid\ngraph TD; A-->B\n```\n\n```mermaid\ngraph TD; C-->D\n```\n';

  it('asks the host for each diagram, with an id for its position, behind a guard', () => {
    const renderMermaid = jest.fn(({ id }) => <div data-testid="diagram">{id}</div>);
    draw(DIAGRAMS, { renderMermaid });
    expect(screen.getAllByTestId('diagram').map((diagram) => diagram.textContent)).toEqual([
      'mermaid-0',
      'mermaid-1',
    ]);
    expect(renderMermaid).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'graph TD; A-->B\n', guarded: true }),
    );
  });

  it('asks for a preview’s diagram without an id or a guard', () => {
    const renderMermaid = jest.fn(() => <div data-testid="diagram" />);
    draw(DIAGRAMS, { renderMermaid }, markdownPreviewElements);
    expect(renderMermaid).toHaveBeenCalledWith({ code: 'graph TD; A-->B\n', guarded: false });
  });

  it('draws the fence as code for a host with no diagram, and not through its code block', () => {
    const renderCodeBlock = jest.fn(() => <div data-testid="block" />);
    const { container } = draw('```mermaid\ngraph TD; A-->B\n```\n', { renderCodeBlock });
    expect(renderCodeBlock).not.toHaveBeenCalled();
    expect(container.querySelector('code.language-mermaid')).toHaveTextContent('graph TD; A-->B');
  });

  it('gives the diagrams their own sequence, apart from the code blocks around them', () => {
    const renderMermaid = jest.fn(({ id }) => <div data-testid="diagram">{id}</div>);
    const renderCodeBlock = jest.fn(({ blockIndex }) => (
      <div data-testid="block">{blockIndex}</div>
    ));
    draw('```js\na\nb\n```\n\n```mermaid\ngraph TD; A-->B\n```\n\n```js\nc\nd\n```\n', {
      renderMermaid,
      renderCodeBlock,
    });
    expect(screen.getAllByTestId('block').map((block) => block.textContent)).toEqual(['0', '1']);
    expect(screen.getByTestId('diagram')).toHaveTextContent('mermaid-0');
  });
});

describe('markdown links', () => {
  const user = { id: 'u1' } as TUser;
  const FILE = '[report](https://example.test/api/files/u1/f1/report.csv)';

  beforeEach(() => jest.mocked(triggerDownload).mockClear());

  it('opens an ordinary link in a new tab', () => {
    draw('[docs](https://example.test/docs)', { useUser: () => user });
    const link = screen.getByRole('link', { name: 'docs' });
    expect(link).toHaveAttribute('href', 'https://example.test/docs');
    expect(link).toHaveAttribute('target', '_blank');
  });

  it('leaves a link to the user’s file an ordinary link for a host with no download', () => {
    draw(FILE, { useUser: () => user });
    const link = screen.getByRole('link', { name: 'report' });
    expect(link).toHaveAttribute('href', 'https://example.test/api/files/u1/f1/report.csv');
    fireEvent.click(link);
    expect(triggerDownload).not.toHaveBeenCalled();
  });

  it('downloads the user’s file through the host, under its own name', async () => {
    const download = jest.fn(() => Promise.resolve('blob:saved'));
    const useFileDownload = jest.fn(() => download);
    draw(FILE, { useUser: () => user, useFileDownload });
    expect(useFileDownload).toHaveBeenCalledWith('f1');
    const link = screen.getByRole('link', { name: 'report' });
    expect(link).toHaveAttribute('href', '/api/files/u1/f1/report.csv');
    fireEvent.click(link);
    await waitFor(() => expect(triggerDownload).toHaveBeenCalledWith('blob:saved', 'report.csv'));
  });

  it('tells the reader when the file could not be fetched', async () => {
    const toast = jest.fn();
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    draw(FILE, {
      useUser: () => user,
      useToast: () => toast,
      useFileDownload: () => () => Promise.resolve(undefined),
    });
    fireEvent.click(screen.getByRole('link', { name: 'report' }));
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith({
        status: 'error',
        message: 'Error downloading file. The file may have been deleted.',
      }),
    );
    expect(triggerDownload).not.toHaveBeenCalled();
    quiet.mockRestore();
  });

  it('asks the host about no file for another user’s path', () => {
    const useFileDownload = jest.fn(() => () => Promise.resolve('blob:x'));
    draw('[theirs](https://example.test/api/files/u2/f9/secret.csv)', {
      useUser: () => user,
      useFileDownload,
    });
    expect(useFileDownload).toHaveBeenCalledWith('');
    expect(screen.getByRole('link', { name: 'theirs' })).toHaveAttribute(
      'href',
      'https://example.test/api/files/u2/f9/secret.csv',
    );
  });

  it('jumps to footnotes, back-references, and headings inside the own answer under a base path', () => {
    const base = document.createElement('base');
    base.href = 'http://localhost/sub/';
    document.head.append(base);
    window.history.pushState({}, '', '/sub/c/chat-1');
    const scrollIntoView = jest.fn();
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = jest.fn().mockReturnValue({ matches: true }) as typeof window.matchMedia;

    const first = 'First answer[^1].\n\n[^1]: First note.';
    const second = [
      '## Overview',
      '',
      'Second answer[^1], see [Overview](#overview) or [Missing](#missing) and [Docs](https://example.test/docs).',
      '',
      '[^1]: Second note.',
    ].join('\n');

    try {
      const { container } = render(
        <MessagePartsHostProvider host={createMessagePartsHost({ useUser: () => user })}>
          <MediaContext.Provider value={{}}>
            <CodeBlockProvider>
              <div className="markdown" data-testid="answer-1">
                <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownElements}>
                  {first}
                </ReactMarkdown>
              </div>
              <div className="markdown" data-testid="answer-2">
                <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownElements}>
                  {second}
                </ReactMarkdown>
              </div>
            </CodeBlockProvider>
          </MediaContext.Provider>
        </MessagePartsHostProvider>,
      );

      const answer1 = container.querySelector('[data-testid="answer-1"]') as HTMLElement;
      const answer2 = container.querySelector('[data-testid="answer-2"]') as HTMLElement;
      const fnRef2 = answer2.querySelector<HTMLAnchorElement>('a[data-footnote-ref]');
      const fnBack2 = answer2.querySelector<HTMLAnchorElement>('a[data-footnote-backref]');
      const fnItem2 = answer2.querySelector<HTMLLIElement>('li[id="user-content-fn-1"]');
      const fnItem1 = answer1.querySelector<HTMLLIElement>('li[id="user-content-fn-1"]');
      const heading2 = answer2.querySelector<HTMLHeadingElement>('h2');
      const headingLink = screen.getByRole('link', { name: 'Overview' });
      const missingLink = screen.getByRole('link', { name: 'Missing' });
      const externalLink = screen.getByRole('link', { name: 'Docs' });

      expect(fnRef2).not.toBeNull();
      expect(fnBack2).not.toBeNull();
      expect(fnItem2).not.toBeNull();
      expect(fnItem1).not.toBeNull();
      expect(fnRef2).toHaveAttribute('id', 'user-content-fnref-1');
      expect(fnRef2).not.toHaveAttribute('target');
      expect(fnBack2).not.toHaveAttribute('target');
      expect(fnRef2?.href).toBe('http://localhost/sub/c/chat-1#user-content-fn-1');
      expect(fnBack2?.href).toBe('http://localhost/sub/c/chat-1#user-content-fnref-1');
      expect(externalLink).toHaveAttribute('target', '_blank');

      const refClick = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      fnRef2!.dispatchEvent(refClick);
      expect(refClick.defaultPrevented).toBe(true);
      expect(fnItem2).toHaveFocus();
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrollIntoView.mock.instances[0]).toBe(fnItem2);
      expect(scrollIntoView).toHaveBeenLastCalledWith(
        expect.objectContaining({ behavior: 'instant' }),
      );

      const backClick = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      fnBack2!.dispatchEvent(backClick);
      expect(backClick.defaultPrevented).toBe(true);
      expect(fnRef2).toHaveFocus();
      expect(fnItem2).not.toHaveAttribute('tabindex');
      expect(scrollIntoView.mock.instances[1]).toBe(fnRef2);

      window.history.pushState({}, '', '/sub/c/chat-2');
      fireEvent.mouseDown(fnRef2!, { button: 1 });
      expect(fnRef2?.href).toBe('http://localhost/sub/c/chat-2#user-content-fn-1');

      const ctrlClick = new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        button: 0,
        ctrlKey: true,
      });
      fnRef2!.dispatchEvent(ctrlClick);
      expect(ctrlClick.defaultPrevented).toBe(false);

      const headingClick = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      headingLink.dispatchEvent(headingClick);
      expect(headingClick.defaultPrevented).toBe(true);
      expect(heading2).toHaveFocus();
      expect(scrollIntoView.mock.instances[2]).toBe(heading2);

      scrollIntoView.mockClear();
      const missingClick = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      missingLink.dispatchEvent(missingClick);
      expect(missingClick.defaultPrevented).toBe(true);
      expect(scrollIntoView).not.toHaveBeenCalled();
    } finally {
      Element.prototype.scrollIntoView = originalScrollIntoView;
      window.matchMedia = originalMatchMedia;
      window.history.pushState({}, '', '/');
      base.remove();
    }
  });
});

describe('markdown images, blocks and tables', () => {
  beforeEach(() => {
    resetImageCaches();
  });

  it('resolves an image a run produced by the name the reply gives it', () => {
    const attachment = { filename: 'chart.png', filepath: '/images/u1/chart.png' } as TAttachment;
    draw('![Chart](chart.png)', {}, markdownElements, [attachment]);
    expect(screen.getByRole('img', { name: 'Chart' })).toHaveAttribute(
      'src',
      '/images/u1/chart.png',
    );
  });

  it('forwards valid stored attachment dimensions onto MarkdownImage without stretching unknown external images', () => {
    const sized = {
      filename: 'chart.png',
      filepath: '/images/u1/chart.png',
      width: 800,
      height: 450,
    } as unknown as TAttachment;
    const { rerender } = draw(
      '![Chart](chart.png)\n\n![Exact](/images/u1/chart.png)\n\n![Badge](https://example.test/badge.png)',
      {},
      markdownElements,
      [sized],
    );

    const chartImg = screen.getByRole('img', { name: 'Chart' });
    expect(chartImg).toHaveAttribute('width', '800');
    expect(chartImg).toHaveAttribute('height', '450');
    expect(chartImg).toHaveClass('h-auto', 'max-w-full');

    const exactImg = screen.getByRole('img', { name: 'Exact' });
    expect(exactImg).toHaveAttribute('width', '800');
    expect(exactImg).toHaveAttribute('height', '450');

    expect(screen.queryByRole('img', { name: 'Badge' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Badge/ }));
    const badgeImg = screen.getByRole('img', { name: 'Badge' });
    expect(badgeImg).not.toHaveAttribute('width');
    expect(badgeImg).not.toHaveAttribute('height');

    // Simulate natural decode of unknown external image and verify cache reuse on remount
    Object.defineProperty(badgeImg, 'naturalWidth', { value: 160, configurable: true });
    Object.defineProperty(badgeImg, 'naturalHeight', { value: 48, configurable: true });
    fireEvent.load(badgeImg);

    rerender(
      <MessagePartsHostProvider host={createMessagePartsHost()}>
        <MediaContext.Provider value={{}}>
          <CodeBlockProvider>
            <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownElements}>
              {'![Badge](https://example.test/badge.png)'}
            </ReactMarkdown>
          </CodeBlockProvider>
        </MediaContext.Provider>
      </MessagePartsHostProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /Badge/ }));
    const cachedBadge = screen.getByRole('img', { name: 'Badge' });
    expect(cachedBadge).toHaveAttribute('width', '160');
    expect(cachedBadge).toHaveAttribute('height', '48');
  });

  it('requires consent for a relative image resolved against a cross-origin document base', () => {
    const base = document.createElement('base');
    base.href = 'https://external.example/';
    document.head.append(base);
    try {
      draw('![Logo](logo.png)');
      expect(screen.queryByRole('img', { name: 'Logo' })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /Logo/ }));
      expect(screen.getByRole('img', { name: 'Logo' })).toHaveAttribute(
        'src',
        'https://external.example/logo.png',
      );
    } finally {
      base.remove();
    }
  });

  it('requires consent for a protected-looking path when a cross-origin base has no loader', () => {
    const base = document.createElement('base');
    base.href = 'https://external.example/';
    document.head.append(base);
    try {
      draw('![Logo](/images/abcde0123456789abcde0123/logo.png)');
      expect(screen.getByRole('button', { name: /Logo/ })).toBeInTheDocument();
      expect(screen.queryByRole('img', { name: 'Logo' })).not.toBeInTheDocument();
    } finally {
      base.remove();
    }
  });

  it('renders linked-image consent as a separate button', () => {
    draw('[**![Badge](https://external.example/badge.png) View the report**](https://example.com)');
    const button = screen.getByRole('button', { name: /Badge/ });
    expect(button.closest('a')).toBeNull();
    expect(screen.getByRole('link', { name: 'View the report' })).toHaveAttribute(
      'href',
      'https://example.com',
    );
    button.focus();
    fireEvent.click(button);
    const image = screen.getByRole('img', { name: 'Badge' });
    expect(image).toHaveFocus();
    fireEvent.error(image);
    expect(screen.getByTestId('markdown-image-fallback')).toHaveFocus();
  });

  it('uses the image description as the label for an image-only link', () => {
    draw('[![Quarterly report](https://external.example/badge.png)](https://example.com)');
    expect(screen.getByRole('link', { name: 'Quarterly report' })).toHaveAttribute(
      'href',
      'https://example.com',
    );
  });

  it('uses the authenticated loader for absolute protected media on an embedded backend', async () => {
    const src = '/images/abcde0123456789abcde0123/chart.png';
    const backend = 'https://librechat.example';
    const load = jest.fn().mockRejectedValue(new Error('test image unavailable'));
    const MarkdownImg = markdownElements.img;
    render(
      <MediaBaseContext.Provider value={backend}>
        <ProtectedImageContext.Provider value={load}>
          <MarkdownImg src={`${backend}${src}`} alt="Chart" />
          <MarkdownImg src={`${backend}/untrusted.png`} alt="Remote" />
          <MarkdownImg src="/logo.png" alt="Same origin" />
        </ProtectedImageContext.Provider>
      </MediaBaseContext.Provider>,
    );
    expect(load).toHaveBeenCalledWith(src, expect.any(AbortSignal));
    expect(load).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: /Remote/ })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Same origin' })).toHaveAttribute('src', '/logo.png');
    await screen.findByTestId('markdown-image-fallback');
  });

  it('requires consent for both spellings of cross-origin media without a loader', () => {
    const backend = 'https://librechat.example';
    const path = '/images/abcde0123456789abcde0123/chart.png';
    const MarkdownImg = markdownElements.img;
    render(
      <MediaBaseContext.Provider value={backend}>
        <MarkdownImg src={path} alt="Relative" />
        <MarkdownImg src={`${backend}${path}`} alt="Absolute" />
      </MediaBaseContext.Provider>,
    );
    expect(screen.getByRole('button', { name: /Relative/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Absolute/ })).toBeInTheDocument();
    expect(screen.queryAllByRole('img')).toHaveLength(0);
  });

  it('prompts again when streaming changes the external URL', () => {
    const MarkdownImg = markdownElements.img;
    const { rerender } = render(<MarkdownImg src="//example.test/a.png" alt="Chart" />);
    expect(screen.queryByRole('img', { name: 'Chart' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Chart/ }));
    expect(screen.getByRole('img', { name: 'Chart' })).toHaveAttribute(
      'src',
      'http://example.test/a.png',
    );

    rerender(<MarkdownImg src="https://example.test/b.png" alt="Chart" />);
    expect(screen.queryByRole('img', { name: 'Chart' })).not.toBeInTheDocument();
  });

  it('rejects corrupted attachment dimensions and preserves explicit props and lazy loading', () => {
    const MarkdownImg = markdownElements.img;
    const corrupt = {
      filename: 'broken-meta.png',
      filepath: '/images/u1/broken-meta.png',
      width: -200,
      height: 0,
    } as unknown as TAttachment;

    const { rerender } = render(
      <MessagePartsHostProvider host={createMessagePartsHost()}>
        <MediaContext.Provider value={{ attachmentsByName: buildAttachmentsByName([corrupt]) }}>
          <MarkdownImg
            src="broken-meta.png"
            alt="Corrupt metadata"
            loading="lazy"
            decoding="async"
          />
        </MediaContext.Provider>
      </MessagePartsHostProvider>,
    );

    const img = screen.getByRole('img', { name: 'Corrupt metadata' });
    expect(img).not.toHaveAttribute('width');
    expect(img).not.toHaveAttribute('height');
    expect(img).toHaveAttribute('loading', 'lazy');
    expect(img).toHaveAttribute('decoding', 'async');

    rerender(
      <MessagePartsHostProvider host={createMessagePartsHost()}>
        <MediaContext.Provider value={{ attachmentsByName: buildAttachmentsByName([corrupt]) }}>
          <MarkdownImg src="broken-meta.png" alt="Explicit dims" width={640} height={360} />
        </MediaContext.Provider>
      </MessagePartsHostProvider>,
    );
    const explicitImg = screen.getByRole('img', { name: 'Explicit dims' });
    expect(explicitImg).toHaveAttribute('width', '640');
    expect(explicitImg).toHaveAttribute('height', '360');
  });

  it('renders an inline semantic fallback on load error and recovers when src changes', () => {
    const MarkdownImg = markdownElements.img;
    const { rerender } = render(
      <MessagePartsHostProvider host={createMessagePartsHost()}>
        <a href="https://example.test/docs">
          <MarkdownImg src="/images/u1/missing.png" alt="Quarterly revenue chart" />
        </a>
      </MessagePartsHostProvider>,
    );

    const img = screen.getByRole('img', { name: 'Quarterly revenue chart' });
    fireEvent.error(img);

    const fallback = screen.getByTestId('markdown-image-fallback');
    expect(fallback.tagName).toBe('SPAN');
    expect(fallback).toHaveAttribute('role', 'img');
    expect(fallback).toHaveAttribute('aria-label', 'Quarterly revenue chart — Image unavailable');
    expect(fallback).toHaveTextContent('Quarterly revenue chart');
    expect(fallback).toHaveTextContent('Image unavailable');
    expect(screen.getByRole('link')).toContainElement(fallback);

    rerender(
      <MessagePartsHostProvider host={createMessagePartsHost()}>
        <a href="https://example.test/docs">
          <MarkdownImg src="/images/u1/recovered.png" alt="Quarterly revenue chart" />
        </a>
      </MessagePartsHostProvider>,
    );
    expect(screen.queryByTestId('markdown-image-fallback')).not.toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Quarterly revenue chart' })).toHaveAttribute(
      'src',
      '/images/u1/recovered.png',
    );
  });

  it('does not fetch an unmatched external image until the reader requests it', () => {
    draw('![Logo](https://example.test/logo.png)');
    expect(screen.queryByRole('img', { name: 'Logo' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Logo/ }));
    expect(screen.getByRole('img', { name: 'Logo' })).toHaveAttribute(
      'src',
      'https://example.test/logo.png',
    );
  });

  it('lets each paragraph and heading find its own direction', () => {
    draw('# Title\n\nBody');
    expect(screen.getByRole('heading', { name: 'Title' })).toHaveAttribute('dir', 'auto');
    expect(screen.getByText('Body')).toHaveAttribute('dir', 'auto');
  });

  it('gives a list and a quote the direction of their text', () => {
    const { container } = draw('- שלום\n- עולם\n\n> hello\n');
    expect(container.querySelector('ul')).toHaveAttribute('dir', 'rtl');
    expect(container.querySelector('blockquote')).toHaveAttribute('dir', 'ltr');
  });

  it('wraps a table in one frame that takes the table’s direction', () => {
    const { container } = draw('| שלום | עולם |\n| --- | --- |\n| א | ב |\n');
    const frame = container.querySelector('.markdown-table-wrapper');
    expect(frame).toHaveAttribute('dir', 'rtl');
    expect(frame?.querySelector('table')).not.toBeNull();
  });
});

describe('markdown sandbox links', () => {
  const deck = {
    filename: 'deck.pptx',
    filepath: '/api/files/code/download/sess/abc/deck.pptx',
    conversationId: 'c1',
  } as unknown as TAttachment;
  const variant = (file_id: string) =>
    ({
      ...deck,
      file_id,
      filepath: `/api/files/code/download/sess/${file_id}/deck.pptx`,
    }) as unknown as TAttachment;

  it('links the attachment a sandbox path names, as an ordinary link without a host renderer', () => {
    drawSandboxLink('/mnt/data/deck.pptx', [deck]);
    expect(screen.getByRole('link', { name: 'link text' })).toHaveAttribute('href', deck.filepath);
  });

  it('resolves the sandbox: scheme the same way', () => {
    drawSandboxLink('sandbox:/mnt/data/deck.pptx', [deck]);
    expect(screen.getByRole('link', { name: 'link text' })).toHaveAttribute('href', deck.filepath);
  });

  it('hands the file to the host renderer for its own download', () => {
    const renderFileLink = jest.fn(({ children }) => <button type="button">{children}</button>);
    drawSandboxLink('/mnt/data/deck.pptx', [deck], [], { renderFileLink });
    expect(screen.getByRole('button', { name: 'link text' })).toBeInTheDocument();
    expect(renderFileLink).toHaveBeenCalledWith(
      expect.objectContaining({ href: deck.filepath, filename: 'deck.pptx' }),
    );
  });

  it('renders plain text for a sandbox path nothing matches', () => {
    const { container } = drawSandboxLink('/mnt/data/missing.pptx', [deck]);
    expect(container.querySelector('a')).toBeNull();
    expect(screen.getByText('link text')).toBeInTheDocument();
  });

  it('falls back to a file an earlier turn produced', () => {
    drawSandboxLink('/mnt/data/deck.pptx', [], [deck]);
    expect(screen.getByRole('link', { name: 'link text' })).toHaveAttribute('href', deck.filepath);
  });

  it("prefers the turn's own file over the conversation's", () => {
    drawSandboxLink('/mnt/data/deck.pptx', [deck], [variant('old')]);
    expect(screen.getByRole('link', { name: 'link text' })).toHaveAttribute('href', deck.filepath);
  });

  it('renders plain text when neither the turn nor the conversation has the file', () => {
    const { container } = drawSandboxLink('/mnt/data/deck.pptx');
    expect(container.querySelector('a')).toBeNull();
    expect(screen.getByText('link text')).toBeInTheDocument();
  });

  it("does not fall back when the turn's own files name the basename ambiguously", () => {
    const { container } = drawSandboxLink(
      '/mnt/data/deck.pptx',
      [variant('first'), variant('other')],
      [variant('third')],
    );
    expect(container.querySelector('a')).toBeNull();
  });

  it('resolves sandbox:/// and mixed-case SANDBOX: links', () => {
    drawSandboxLink('SANDBOX:///mnt/data/deck.pptx', [deck]);
    expect(screen.getByRole('link', { name: 'link text' })).toHaveAttribute('href', deck.filepath);
  });

  it('falls back to a plain link when renderFileLink returns null', () => {
    const renderFileLink = jest.fn(() => null);
    drawSandboxLink('/mnt/data/deck.pptx', [deck], [], { renderFileLink });
    expect(renderFileLink).toHaveBeenCalledTimes(1);
    const link = screen.getByRole('link', { name: 'link text' });
    expect(link).toHaveAttribute('href', deck.filepath);
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('resolves cross-turn links from the referencing message ancestry rather than later messages or sibling branches', () => {
    const ROOT = '00000000-0000-0000-0000-000000000000';
    const v1 = variant('v1');
    const v2 = variant('v2');
    const sibling = variant('sibling');
    const messages = [
      { messageId: 'm1', parentMessageId: ROOT, attachments: [v1] },
      { messageId: 'm2', parentMessageId: 'm1', attachments: [] },
      { messageId: 'm3', parentMessageId: 'm2', attachments: [v2] },
      { messageId: 'm2-branch', parentMessageId: 'm1', attachments: [sibling] },
    ] as unknown as TMessage[];

    render(
      <MessagePartsHostProvider
        host={createMessagePartsHost({ useMessage: () => ({ messageId: 'm2' }) })}
      >
        <ConversationFilesProvider messages={messages}>
          <MediaContext.Provider value={{ filesByName: buildFilesByName([]) }}>
            <ReactMarkdown
              components={markdownElements}
              urlTransform={sandboxUrlTransform}
              remarkRehypeOptions={SCHEME_OPTIONS}
            >
              {'[earlier deck](/mnt/data/deck.pptx)'}
            </ReactMarkdown>
          </MediaContext.Provider>
        </ConversationFilesProvider>
      </MessagePartsHostProvider>,
    );

    expect(screen.getByRole('link', { name: 'earlier deck' })).toHaveAttribute('href', v1.filepath);
  });

  it('resolves sandbox:/mnt/data/ images through sandboxUrlTransform', () => {
    const chart = {
      filename: 'chart.png',
      filepath: '/api/files/code/download/sess/img/chart.png',
      conversationId: 'c1',
    } as unknown as TAttachment;
    render(
      <MessagePartsHostProvider host={createMessagePartsHost()}>
        <MediaContext.Provider value={{ attachmentsByName: buildAttachmentsByName([chart]) }}>
          <ReactMarkdown
            components={markdownElements}
            urlTransform={sandboxUrlTransform}
            remarkRehypeOptions={SCHEME_OPTIONS}
          >
            {'![Chart](sandbox:/mnt/data/chart.png)'}
          </ReactMarkdown>
        </MediaContext.Provider>
      </MessagePartsHostProvider>,
    );
    expect(screen.getByRole('img', { name: 'Chart' })).toHaveAttribute('src', chart.filepath);
  });

  it('resolves sandbox: links inside MarkdownLite', () => {
    render(
      <MessagePartsHostProvider host={createMessagePartsHost()}>
        <MediaContext.Provider value={{ filesByName: buildFilesByName([deck]) }}>
          <MarkdownLite content="[lite deck](sandbox:/mnt/data/deck.pptx)" />
        </MediaContext.Provider>
      </MessagePartsHostProvider>,
    );
    expect(screen.getByRole('link', { name: 'lite deck' })).toHaveAttribute('href', deck.filepath);
  });

  it('resolves sandbox: links in MarkdownErrorBoundary recovery', () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const Boom = () => {
      throw new Error('boom');
    };
    try {
      render(
        <MessagePartsHostProvider host={createMessagePartsHost()}>
          <MediaContext.Provider value={{ filesByName: buildFilesByName([deck]) }}>
            <MarkdownErrorBoundary content="[recovered deck](sandbox:/mnt/data/deck.pptx)">
              <Boom />
            </MarkdownErrorBoundary>
          </MediaContext.Provider>
        </MessagePartsHostProvider>,
      );
      expect(screen.getByRole('link', { name: 'recovered deck' })).toHaveAttribute(
        'href',
        deck.filepath,
      );
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe('sandboxUrlTransform', () => {
  it.each([
    ['sandbox:/mnt/data/deck.pptx', '/mnt/data/deck.pptx'],
    ['sandbox:///mnt/data/deck.pptx', '/mnt/data/deck.pptx'],
    ['SANDBOX:/mnt/data/deck.pptx', '/mnt/data/deck.pptx'],
    ['https://example.com/a', 'https://example.com/a'],
    ['/mnt/data/deck.pptx', '/mnt/data/deck.pptx'],
    ['sandbox:/etc/passwd', ''],
    ['sandbox://evil.com/mnt/data/deck.pptx', ''],
    ['javascript:alert(1)', ''],
  ])('transforms %s to %s', (url, expected) => {
    expect(sandboxUrlTransform(url)).toBe(expected);
  });
});
