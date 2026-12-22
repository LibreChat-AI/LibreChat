/**
 * @jest-environment jsdom
 */
import React from 'react';
import remarkMath from 'remark-math';
import ReactMarkdown from 'react-markdown';
import { render, screen, waitFor } from '@testing-library/react';
import { getLoadedRehypeModules, toRehypePlugins, useRehypeModules } from '../rehype';

/** Highlighting fails permanently here so we prove math-only and mixed turns never wait on it. */
let highlightImports = 0;
jest.mock('rehype-highlight', () => {
  highlightImports += 1;
  throw new Error('highlight chunk unavailable');
});

function MathView({ text }: { text: string }) {
  const modules = useRehypeModules(text);
  const plugins = toRehypePlugins(modules);
  return (
    <div data-testid="math-view" data-plugin-count={plugins.length}>
      <ReactMarkdown
        remarkPlugins={[remarkMath]}
        rehypePlugins={plugins as React.ComponentProps<typeof ReactMarkdown>['rehypePlugins']}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}

describe('independent lazy KaTeX loading', () => {
  it('loads KaTeX for math-only content without importing rehype-highlight', async () => {
    const { container } = render(
      <MathView
        text={'Inline $$E=mc^2$$ and block:\n\n$$\n\\frac{a}{b}\n$$\n\n<script>alert(1)</script>'}
      />,
    );

    await waitFor(() => expect(container.querySelectorAll('.katex')).toHaveLength(2));
    expect(container.querySelector('.katex-display')).not.toBeNull();
    expect(screen.getByTestId('math-view')).toHaveAttribute('data-plugin-count', '1');
    expect(highlightImports).toBe(0);
    expect(getLoadedRehypeModules()?.rehypeKatex).toBeDefined();
    expect(getLoadedRehypeModules()?.rehypeHighlight).toBeUndefined();
    expect(container.querySelector('script')).toBeNull();
  });

  it('still renders KaTeX when a mixed turn fails to load rehype-highlight', async () => {
    const { container } = render(
      <MathView text={'$$\n\\sum_{i=1}^n i\n$$\n\n```js\nconst n = 1;\n```'} />,
    );

    await waitFor(() => expect(container.querySelector('.katex-display')).not.toBeNull());
    expect(screen.getByTestId('math-view')).toHaveAttribute('data-plugin-count', '1');
    expect(highlightImports).toBeGreaterThanOrEqual(1);
  });
});
