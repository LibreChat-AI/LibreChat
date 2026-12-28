/**
 * @jest-environment jsdom
 */
import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import type { MarkdownExtensions, MessagePartsHost } from '../../../react/host';
import type { LazyImport } from '../../../react/lazy';
import { createMessagePartsHost } from '../../../__fixtures__/partsHost';
import { MessagePartsHostProvider } from '../../../react/host';
import { LazyImportProvider } from '../../../react/lazy';
import { initEnglish } from '../../../__fixtures__/i18n';
import Markdown from '../Markdown';

beforeAll(initEnglish);

beforeAll(() => {
  window.IntersectionObserver = class {
    observe() {}
    disconnect() {}
  } as unknown as typeof IntersectionObserver;
});

const draw = (
  content: string,
  overrides: Partial<MessagePartsHost> = {},
  isLatestMessage = false,
) =>
  render(
    <MessagePartsHostProvider host={createMessagePartsHost(overrides)}>
      <Markdown content={content} isLatestMessage={isLatestMessage} />
    </MessagePartsHostProvider>,
  );

type TextNode = { type: string; value?: string; children?: TextNode[]; data?: object };

/** A host's own syntax: `[[name]]` becomes a `mention` node its element draws. */
const mentions = () => (tree: TextNode) => {
  const visit = (node: TextNode) => {
    node.children = node.children?.flatMap((child) => {
      const match =
        child.type === 'text' ? /^(.*)\[\[(\w+)\]\](.*)$/.exec(child.value ?? '') : null;
      if (!match) {
        visit(child);
        return [child];
      }
      return [
        { type: 'text', value: match[1] },
        { type: 'mention', data: { hName: 'mention', hProperties: { name: match[2] } } },
        { type: 'text', value: match[3] },
      ];
    });
  };
  visit(tree);
};

const extensions: MarkdownExtensions = {
  remarkPlugins: [mentions],
  elements: {
    mention: ({ name }: { name?: string }) => <span data-testid="mention">{`@${name}`}</span>,
  },
};

describe('Markdown', () => {
  it.each(['<br>', '<br/>', '<br />', '<BR>'])(
    'renders %s in prose, table headers and cells before lazy plugins load',
    (tag) => {
      const { container } = draw(
        `First${tag}Second\n\n| Day | To${tag}do |\n| --- | --- |\n| Mon | Plan${tag}Review |`,
      );
      expect(container.querySelector('p')?.innerHTML).toBe('First<br>Second');
      expect(container.querySelector('th:last-child')?.innerHTML).toBe('To<br>do');
      expect(container.querySelector('td:last-child')?.innerHTML).toBe('Plan<br>Review');
    },
  );

  it.each(['a<br>\nb', 'a<br> \nb', 'a\n<br>\nb', 'a\r\n<br />\r\nb'])(
    'keeps one visible break in pre-wrapped prose for %j',
    (content) => {
      const { container } = draw(content);
      expect(container.querySelector('p')?.innerHTML).toBe('a<br>b');
    },
  );

  it('removes spacing immediately after a break but preserves nonbreaking spaces', () => {
    const { container } = draw('Plan <br> Review<br/>\tDone<br>&nbsp;Indented');
    expect(container.querySelector('p')?.innerHTML).toBe(
      'Plan <br>Review<br>Done<br>&nbsp;Indented',
    );
  });

  it('keeps escaped tags, inline code and other HTML literal beside a real break', () => {
    const html = '<br class="x"><br onclick="alert(1)"></br><img src=x><script>x</script>';
    const { container } = draw(`a<br>b \\<br> &lt;br&gt; \`<br>\` ${html}`);
    expect(container.querySelectorAll('br')).toHaveLength(1);
    expect(container.querySelector('script, img')).toBeNull();
    expect(container.querySelector('code')).toHaveTextContent('<br>');
    expect(container.textContent).toBe(`ab <br> <br> <br> ${html}`);
  });

  it.each(['<div>hello</div>', 'next line'])('leaves a mixed block ending in %s intact', (line) => {
    const content = `<br>\n${line}`;
    const { container } = draw(content);
    expect(container.querySelector('br, div')).toBeNull();
    expect(container.textContent).toBe(content);
  });

  it('draws breaks alongside the fade spans of a streaming reply', () => {
    const { container } = draw(
      'one<br>\ntwo',
      {
        useMessage: () => ({ messageId: 'm', isSubmitting: true }),
        useSmoothStreaming: () => true,
      },
      true,
    );
    expect(container.querySelectorAll('p br')).toHaveLength(1);
    expect(container.querySelector('[data-lc-fade]')).not.toBeNull();
    expect(container.querySelector('p')?.textContent).toBe('onetwo');
  });

  it('draws a reply with the package’s elements, and highlights its code once the plugin loads', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let pluginImport: Promise<unknown> | undefined;
    const lazy: LazyImport = (load) => {
      const pending = gate.then(load);
      pluginImport = pending;
      return pending;
    };

    const { container } = render(
      <LazyImportProvider value={lazy}>
        <MessagePartsHostProvider host={createMessagePartsHost()}>
          <Markdown
            content={'# Title\n\nSome **bold** text.\n\n```python\nprint(1)\n```\n'}
            isLatestMessage={false}
          />
        </MessagePartsHostProvider>
      </LazyImportProvider>,
    );
    const code = container.querySelector('code.hljs.language-python');
    try {
      expect(screen.getByRole('heading', { name: 'Title' })).toHaveAttribute('dir', 'auto');
      expect(screen.getByText('bold').tagName).toBe('STRONG');
      expect(code).toHaveTextContent('print(1)');
      expect(code?.querySelector('[class^="hljs-"]')).toBeNull();
      expect(pluginImport).toBeDefined();
    } finally {
      await act(async () => {
        release();
        await pluginImport;
      });
    }
    expect(code?.querySelector('[class^="hljs-"]')).toBeInTheDocument();
  });

  it('holds the thinking cursor for the latest message until it has text', () => {
    const { container } = draw('', {}, true);
    expect(container.querySelector('.result-thinking')).not.toBeNull();
  });

  it('shows no cursor for an empty message that is not the latest', () => {
    const { container } = draw('');
    expect(container.querySelector('.result-thinking')).toBeNull();
  });

  it('reads `$...$` as math only where the reader has LaTeX parsing on', async () => {
    const text = 'The mass is $E=mc^2$ exactly.';
    const { container: on } = draw(text, { useLaTeXParsing: () => true });
    /* Typeset once KaTeX has loaded; until then the formula shows as its source. */
    await waitFor(() => expect(on.querySelector('.katex')).not.toBeNull());
    expect(on).not.toHaveTextContent('$');

    const { container: off } = draw(text, { useLaTeXParsing: () => false });
    expect(off.querySelector('.katex')).toBeNull();
    expect(off).toHaveTextContent('The mass is $E=mc^2$ exactly.');
  });

  it('always reads the unambiguous math delimiters', async () => {
    const { container } = draw('Inline $$x^2$$ here.', { useLaTeXParsing: () => false });
    await waitFor(() => expect(container.querySelector('.katex')).not.toBeNull());
    expect(container).not.toHaveTextContent('$');
  });

  it('renders breaks after lazy plugins load but leaves code and math alone', async () => {
    const { container } = draw('a<br>b\n\n```html\n<br>\n```\n\n$$<br>$$');
    await waitFor(() => expect(container.querySelector('.katex')).not.toBeNull());
    expect(container.querySelector('code')).toHaveTextContent('<br>');
    expect(container.querySelectorAll('br')).toHaveLength(1);
    expect(container.querySelector('p br')).not.toBeNull();
  });

  it('leaves prices alone with LaTeX parsing on', () => {
    const { container } = draw('From $2bn to at least $4bn.', { useLaTeXParsing: () => true });
    expect(container.querySelector('.katex')).toBeNull();
    expect(container).toHaveTextContent('From $2bn to at least $4bn.');
  });

  it('runs the host’s plugins after its own and draws their nodes with the host’s elements', () => {
    draw('Ask [[ada]] about **this**.', { markdownExtensions: () => extensions });
    expect(screen.getByTestId('mention')).toHaveTextContent('@ada');
    expect(screen.getByText('this').tagName).toBe('STRONG');
  });

  it('lets a host element replace one of the package’s', () => {
    draw('A [link](https://example.test).', {
      markdownExtensions: () => ({
        elements: { a: ({ href }: { href?: string }) => <span data-testid="own">{href}</span> },
      }),
    });
    expect(screen.getByTestId('own')).toHaveTextContent('https://example.test');
  });

  it('renders a host’s syntax as written when the host adds nothing', () => {
    const { container } = draw('Ask [[ada]] about it.');
    expect(container).toHaveTextContent('Ask [[ada]] about it.');
  });

  describe('a reply that cites its sources', () => {
    const cited =
      'North **grew**\ue202turn0search0 fast \\ue200\\ue202turn0search1\\ue202turn1news2\\ue201.\n\n' +
      '\ue203West followed.\ue204\ue202turn0file0\n\n`\\ue202turn0search0` and turn0search0 stay.';
    const streamed = (overrides: Partial<MessagePartsHost> = {}, reply = cited) => {
      const host = createMessagePartsHost({
        useMessage: () => ({ messageId: 'm', isSubmitting: true }),
        ...overrides,
      });
      const view = (content: string) => (
        <MessagePartsHostProvider host={host}>
          <Markdown content={content} isLatestMessage={true} />
        </MessagePartsHostProvider>
      );
      const { container, rerender } = render(view(reply.slice(0, 1)));
      return [...reply].map((_, index) => {
        rerender(view(reply.slice(0, index + 1)));
        return container.textContent ?? '';
      });
    };

    it('reads without markers where nothing draws them, and keeps them in code', () => {
      const { container } = draw(cited);
      expect([...container.querySelectorAll('p')].map((p) => p.textContent)).toEqual([
        'North grew fast.',
        'West followed.',
        '\\ue202turn0search0 and turn0search0 stay.',
      ]);
    });

    it('never shows a part of a marker while it streams', () => {
      const prose = streamed().map((text) => text.split('followed.')[0]);
      expect(prose.filter((text) => /[\\\ue200-\ue206]|turn|ue2/.test(text))).toEqual([]);
      expect(prose[prose.length - 1]).toContain('North grew fast.');
    });

    it('streams code as written, whatever its lines end in', () => {
      const code = 'echo a \\\n  \\ue202turn0search0 \\ue202tur';
      const fence = '```\n';
      const steps = streamed({}, fence + code);
      [...code].forEach((_, index) => {
        expect(steps[fence.length + index]).toContain(code.slice(0, index + 1).trimEnd());
      });
    });

    it('reaches a host that draws citations as it was written, saved and at every step', () => {
      const seen: string[] = [];
      const citing: MarkdownExtensions = {
        remarkPlugins: [
          () => (tree: TextNode) => {
            const read = (node: TextNode): string =>
              (node.type === 'text' ? (node.value ?? '') : '') +
              (node.children ?? []).map(read).join('');
            seen.push(read(tree));
          },
        ],
        elements: { citation: () => null },
      };
      const overrides = { markdownExtensions: () => citing };
      const { container } = draw('Grew.\ue202turn0search0', overrides);
      expect(seen).toEqual(['Grew.\ue202turn0search0']);
      expect(container).toHaveTextContent('Grew.\ue202turn0search0');
      const steps = streamed(overrides);
      expect(steps[cited.indexOf('turn0') + 2]).toBe('North grew\ue202tur');
    });
  });

  it('leaves single-tilde ranges unstruck and requires double tildes for strikethrough', () => {
    const { container } = draw(
      'Range 20~60 and **50~150**, plus 20~60 or 30~50, H~2~O, and ~~removed~~.',
    );
    expect(container.querySelectorAll('del')).toHaveLength(1);
    expect(container.querySelector('del')).toHaveTextContent('removed');
    expect(container.querySelectorAll('sub')).toHaveLength(1);
    expect(container.querySelector('sub')).toHaveTextContent('2');
    expect(container.querySelector('strong')).toHaveTextContent('50∼150');
  });

  it('keeps every block of a message that streams', () => {
    const host = createMessagePartsHost({
      useMessage: () => ({ messageId: 'm', isSubmitting: true }),
    });
    const view = (content: string) => (
      <MessagePartsHostProvider host={host}>
        <Markdown content={content} isLatestMessage={true} />
      </MessagePartsHostProvider>
    );
    const text = 'First paragraph.\n\nSecond paragraph.\n\n- one\n- two';
    const { container, rerender } = render(view('First'));
    for (let end = 10; end < text.length; end += 7) {
      rerender(view(text.slice(0, end)));
    }
    rerender(view(text));
    expect(container.querySelectorAll('p')).toHaveLength(2);
    expect(container.querySelectorAll('li')).toHaveLength(2);
  });
});
