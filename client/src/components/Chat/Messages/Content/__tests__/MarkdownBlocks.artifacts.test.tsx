import React from 'react';
import { RecoilRoot } from 'recoil';
import ReactMarkdown from 'react-markdown';
import { MemoryRouter } from 'react-router-dom';
import { render, screen } from '@testing-library/react';
import { getRemarkPlugins, getRehypePlugins, getMarkdownComponents } from '../markdownConfig';
import { MessageContext, ArtifactProvider, CodeBlockProvider } from '~/Providers';
import { getLoadedRehypeModules, loadRehypeModules } from '../rehype';
import Markdown from '../Markdown';

/** KaTeX and highlight.js load on first need in the app; load them up front here. */
beforeAll(() => loadRehypeModules());

/**
 * End-to-end artifact-index regression tests. The real `Artifact` component
 * computes its document-order index via the (per-block) ArtifactProvider and
 * stores it on the artifact passed to `ArtifactButton`; we stub only
 * `ArtifactButton` to read that index back. This verifies the per-block base
 * indexing assigns artifacts the same indices the whole-message renderer did —
 * the index used by artifact edit/update calls.
 */
jest.mock('~/components/Artifacts/ArtifactButton', () => ({
  __esModule: true,
  default: ({
    artifact,
  }: {
    artifact?: { index?: number; identifier?: string; content?: string };
  }) => (
    <div
      data-testid="art"
      data-index={String(artifact?.index)}
      data-id={String(artifact?.identifier)}
      data-content={String(artifact?.content ?? '')}
    />
  ),
}));

const artifact = (id: string, title: string) =>
  `:::artifact{identifier="${id}" type="text/markdown" title="${title}"}\nhello ${id}\n:::`;

const wrap = (ui: React.ReactNode) => (
  <MemoryRouter>
    <RecoilRoot>
      <MessageContext.Provider value={{ messageId: 'm1', isExpanded: true }}>
        {ui}
      </MessageContext.Provider>
    </RecoilRoot>
  </MemoryRouter>
);

/** The previous whole-message renderer: one ReactMarkdown under one ArtifactProvider. */
const OldMarkdown = ({ content }: { content: string }) => (
  <ArtifactProvider>
    <CodeBlockProvider>
      <ReactMarkdown
        /** @ts-ignore */
        remarkPlugins={getRemarkPlugins()}
        /** @ts-ignore */
        rehypePlugins={getRehypePlugins(getLoadedRehypeModules())}
        components={getMarkdownComponents()}
      >
        {content}
      </ReactMarkdown>
    </CodeBlockProvider>
  </ArtifactProvider>
);

const readArtifacts = async () =>
  (await screen.findAllByTestId('art')).map((el) => ({
    idx: el.getAttribute('data-index'),
    id: el.getAttribute('data-id'),
  }));

/** The latest message of a conversation, generating while `submitting` holds. */
const liveView = (content: string, submitting: boolean) => (
  <MemoryRouter>
    <RecoilRoot>
      <MessageContext.Provider
        value={{
          messageId: 'm1',
          isExpanded: true,
          isSubmitting: submitting,
          isLatestMessage: true,
        }}
      >
        <Markdown content={content} isLatestMessage={true} />
      </MessageContext.Provider>
    </RecoilRoot>
  </MemoryRouter>
);

/**
 * A finished message renders through one pipeline; one that streamed in this view
 * renders per block. Every parity case has to hold on both paths.
 */
const renderMessage = (content: string, streamed: boolean) => {
  const rendered = render(liveView(content, streamed));
  rendered.rerender(liveView(content, false));
  return rendered;
};

describe.each([
  ['a finished', false],
  ['a streamed', true],
])('MarkdownBlocks artifact-index parity (e2e) in %s message', (_label, streamed) => {
  it('assigns document-order indices to multiple artifacts', async () => {
    const content = `${artifact('a', 'A')}\n\n${artifact('b', 'B')}`;
    renderMessage(content, streamed);

    expect(await readArtifacts()).toEqual([
      { idx: '0', id: 'a' },
      { idx: '1', id: 'b' },
    ]);
  });

  it('matches the whole-message renderer indices (text + artifacts interleaved)', async () => {
    const content = `Intro.\n\n${artifact('a', 'A')}\n\nMiddle.\n\n${artifact('b', 'B')}\n\nEnd.`;

    const { unmount } = render(wrap(<OldMarkdown content={content} />));
    const oldIdx = await readArtifacts();
    unmount();

    renderMessage(content, streamed);
    const newIdx = await readArtifacts();

    expect(newIdx).toEqual(oldIdx);
    expect(newIdx).toEqual([
      { idx: '0', id: 'a' },
      { idx: '1', id: 'b' },
    ]);
  });

  /**
   * A finished message moves to per-block rendering on its first edit, and per
   * block the base-aware keys remount the blocks whose index shifted.
   */
  it('refreshes artifact indices when an in-place edit inserts an artifact before another', async () => {
    const before = `Intro.\n\n${artifact('b', 'B')}`;
    const after = `${artifact('a', 'A')}\n\n${artifact('b', 'B')}`;

    const { rerender } = renderMessage(before, streamed);
    expect(await readArtifacts()).toEqual([{ idx: '0', id: 'b' }]);

    rerender(liveView(after, false));
    // 'b' was index 0; inserting 'a' before it shifts it to 1. Without a remount
    // its ref-cached index would stay 0 (duplicating 'a').
    expect(await readArtifacts()).toEqual([
      { idx: '0', id: 'a' },
      { idx: '1', id: 'b' },
    ]);
  });

  it('does not consume an index for inline text artifact directives', async () => {
    // `:artifact{}` (text directive) renders as literal text, not an Artifact, so
    // the following real artifact must still be index 0.
    const content = `See :artifact{identifier="x"} inline.\n\n${artifact('a', 'A')}`;
    renderMessage(content, streamed);

    expect(await readArtifacts()).toEqual([{ idx: '0', id: 'a' }]);
  });

  it('preserves markdown artifact content with inner fenced code blocks', async () => {
    const markdown = [
      '# Title',
      '',
      '```bash',
      'echo one',
      '```',
      'Text between sections.',
      '## Section B',
      '```bash',
      'echo two',
      '```',
    ].join('\n');
    const content = [
      ':::artifact{identifier="git-cheatsheet" type="text/markdown" title="Git Cheatsheet"}',
      '````markdown',
      markdown,
      '````',
      ':::',
    ].join('\n');

    renderMessage(content, streamed);

    const [artifactNode] = await screen.findAllByTestId('art');
    expect(artifactNode.getAttribute('data-content')).toBe(`${markdown}\n`);
  });

  it('preserves <br> tags inside unfenced artifact content', async () => {
    const content = [
      ':::artifact{identifier="html-doc" type="text/markdown" title="Doc"}',
      'line1<br>',
      'line2',
      ':::',
    ].join('\n');

    renderMessage(content, streamed);

    const [artifactNode] = await screen.findAllByTestId('art');
    expect(artifactNode.getAttribute('data-content')).toBe('line1<br>\nline2');
  });
});

/** The directive grammar the default artifacts prompt documents for models. */
describe('artifact directive grammar', () => {
  const opening = ':::artifact{identifier="doc" type="text/markdown" title="Doc"}';
  const fenced = (header: string) => [header, '````', 'hello', '````', ':::'].join('\n');

  /** Fenced text that is not an artifact renders through `CodeBlock`, which observes visibility. */
  class IntersectionObserverStub implements IntersectionObserver {
    readonly root = null;
    readonly rootMargin = '';
    readonly scrollMargin = '';
    readonly thresholds: ReadonlyArray<number> = [];
    observe = jest.fn();
    unobserve = jest.fn();
    disconnect = jest.fn();
    takeRecords = (): IntersectionObserverEntry[] => [];
  }

  const originalObserver = global.IntersectionObserver;
  beforeEach(() => {
    global.IntersectionObserver = IntersectionObserverStub;
  });
  afterEach(() => {
    global.IntersectionObserver = originalObserver;
  });

  it('renders the documented opening line as an artifact', async () => {
    renderMessage(fenced(opening), false);

    const [artifactNode] = await screen.findAllByTestId('art');
    expect(artifactNode.getAttribute('data-id')).toBe('doc');
    expect(artifactNode.getAttribute('data-content')).toBe('hello\n');
  });

  it.each([
    [
      'a space before the attributes',
      ':::artifact {identifier="doc" type="text/markdown" title="Doc"}',
    ],
    [
      'attributes split across lines',
      ':::artifact{identifier="doc"\ntype="text/markdown" title="Doc"}',
    ],
    ['text after the attributes', `${opening} trailing`],
    [
      'an escaped quote in a value',
      ':::artifact{identifier="doc" type="text/markdown" title="A \\"B\\""}',
    ],
  ])('renders no artifact for %s', (_label, header) => {
    renderMessage(fenced(header), false);

    expect(screen.queryAllByTestId('art')).toEqual([]);
  });

  it('ends the artifact at a bare ::: line, even inside its fence', async () => {
    const content = [opening, '````markdown', '# Doc', ':::', 'after', '````', ':::'].join('\n');
    renderMessage(content, false);

    const [artifactNode] = await screen.findAllByTestId('art');
    expect(artifactNode.getAttribute('data-content')).toBe('# Doc\n');
  });

  it.each([
    ['a finished', false],
    ['a streamed', true],
  ])(
    'renders comma-separated attributes as an artifact in %s message',
    async (_label, streamed) => {
      const content = [
        ':::artifact{identifier="demo", type="text/markdown", title="Demo, v1"}',
        '````markdown',
        '# Results',
        '````',
        ':::',
      ].join('\n');

      renderMessage(content, streamed);

      const [artifactNode] = await screen.findAllByTestId('art');
      expect(artifactNode.getAttribute('data-id')).toBe('demo');
      expect(artifactNode.getAttribute('data-content')).toBe('# Results\n');
    },
  );

  it('preserves blank lines, emphasis characters, headings, and markup in unfenced artifacts', async () => {
    const body = [
      "import { useState } from 'react'",
      '',
      'export default function Counter() {',
      '  const [n, setN] = useState(2*3*4)',
      '  # not a heading',
      '  return <button onClick={() => setN(n + 1)}>{n}</button>',
      '}',
    ].join('\n');
    const content = [
      ':::artifact{identifier="counter" type="application/vnd.react" title="Counter"}',
      body,
      ':::',
    ].join('\n');

    renderMessage(content, false);

    const [artifactNode] = await screen.findAllByTestId('art');
    expect(artifactNode.getAttribute('data-id')).toBe('counter');
    expect(artifactNode.getAttribute('data-content')).toBe(body);
  });

  it('preserves 4-space indented unfenced HTML and unfenced markdown containing inner fences', async () => {
    const indentedHtml = ['    <div>', '      <p>Hello</p>', '    </div>'].join('\n');
    const unfencedMarkdown = ['```bash', 'echo hi', '```', '', 'After code'].join('\n');
    const content = [
      ':::artifact{identifier="html", type="text/html", title="HTML"}',
      indentedHtml,
      ':::',
      '',
      ':::artifact{identifier="md", type="text/markdown", title="MD"}',
      unfencedMarkdown,
      ':::',
      '',
      ':::artifact{identifier="empty", type="text/plain", title="Empty"}',
      ':::',
    ].join('\n');

    renderMessage(content, true);

    const nodes = await screen.findAllByTestId('art');
    expect(nodes.map((node) => node.getAttribute('data-content'))).toEqual([
      indentedHtml,
      unfencedMarkdown,
      '',
    ]);
  });

  it('strips enclosing blockquote and list prefixes from unfenced artifacts while keeping inner > lines', async () => {
    const content = [
      '> :::artifact{identifier="quoted", type="text/markdown", title="Quoted"}',
      '> const a = 1;',
      '>',
      '> > inner quote',
      '> const b = 2;',
      '> :::',
      '',
      '- :::artifact{identifier="listed" type="text/plain" title="Listed"}',
      '  first line',
      '',
      '  second line',
      '  :::',
    ].join('\n');

    renderMessage(content, false);

    const nodes = await screen.findAllByTestId('art');
    expect(nodes.map((node) => node.getAttribute('data-content'))).toEqual([
      'const a = 1;\n\n> inner quote\nconst b = 2;',
      'first line\n\nsecond line',
    ]);
  });
});
