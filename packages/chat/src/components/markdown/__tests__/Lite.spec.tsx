/**
 * @jest-environment jsdom
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import type { MessagePartsHost } from '../../../react/host';
import { createMessagePartsHost } from '../../../__fixtures__/partsHost';
import { MessagePartsHostProvider } from '../../../react/host';
import { initEnglish } from '../../../__fixtures__/i18n';
import MarkdownErrorBoundary from '../Boundary';
import MarkdownLite from '../Lite';

beforeAll(initEnglish);

beforeAll(() => {
  window.IntersectionObserver = class {
    observe() {}
    disconnect() {}
  } as unknown as typeof IntersectionObserver;
});

const under = (overrides: Partial<MessagePartsHost>, children: React.ReactNode) => (
  <MessagePartsHostProvider host={createMessagePartsHost(overrides)}>
    {children}
  </MessagePartsHostProvider>
);

describe('MarkdownLite', () => {
  it('draws emphasis, superscript and a GitHub table', () => {
    const { container } = render(
      under({}, <MarkdownLite content={'**bold** x^2^\n\n| a | b |\n| - | - |\n| 1 | 2 |\n'} />),
    );
    expect(screen.getByText('bold').tagName).toBe('STRONG');
    expect(container.querySelector('sup')).toHaveTextContent('2');
    expect(container.querySelector('.markdown-table-wrapper table')).not.toBeNull();
  });

  it('keeps single-tilde approximations and ranges unstruck while striking double tildes', () => {
    const { container } = render(
      under({}, <MarkdownLite content="about ~50% of ~200 rows, 20~60 or 30~50, ~~old~~" />),
    );
    expect(container.querySelector('sub')).toBeNull();
    expect(container.querySelectorAll('del')).toHaveLength(1);
    expect(container.querySelector('del')).toHaveTextContent('old');
    expect(container).toHaveTextContent('about ∼50% of ∼200 rows, 20∼60 or 30∼50, old');
  });

  it('renders bare line breaks without doubling a following newline', () => {
    const { container } = render(under({}, <MarkdownLite content={'line1<br />\nline2'} />));
    expect(container.querySelector('p')?.innerHTML).toBe('line1<br>line2');
  });

  it('hands its fences to the host as executable, unless the card turns execution off', () => {
    const renderCodeBlock = jest.fn(() => <div data-testid="block" />);
    const text = '```python\nprint(1)\n```\n';
    const { rerender, unmount } = render(
      under({ renderCodeBlock }, <MarkdownLite content={text} />),
    );
    expect(renderCodeBlock).toHaveBeenLastCalledWith(expect.objectContaining({ executable: true }));

    rerender(under({ renderCodeBlock }, <MarkdownLite content={text} codeExecution={false} />));
    expect(renderCodeBlock).toHaveBeenLastCalledWith(
      expect.objectContaining({ executable: false }),
    );
    unmount();
  });

  it('draws nothing for empty content', () => {
    const { container } = render(under({}, <MarkdownLite />));
    expect(container).toBeEmptyDOMElement();
  });
});

describe('MarkdownErrorBoundary', () => {
  const Throws = ({ fail }: { fail: boolean }) => {
    if (fail) {
      throw new Error('a plugin threw');
    }
    return <span data-testid="rich">rich</span>;
  };

  let quiet: jest.SpyInstance;
  beforeEach(() => {
    quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => quiet.mockRestore());

  it('draws the same text with the base plugins when its tree throws, and tells the host', () => {
    const onBoundaryError = jest.fn();
    render(
      under(
        { onBoundaryError },
        <MarkdownErrorBoundary content="**still** readable">
          <Throws fail={true} />
        </MarkdownErrorBoundary>,
      ),
    );
    expect(screen.queryByTestId('rich')).not.toBeInTheDocument();
    expect(screen.getByText('still').tagName).toBe('STRONG');
    expect(onBoundaryError).toHaveBeenCalledWith(
      'markdown',
      expect.objectContaining({ message: 'a plugin threw' }),
    );
  });

  it('keeps single-tilde ranges unstruck in fallback rendering', () => {
    const { container } = render(
      under(
        {},
        <MarkdownErrorBoundary content="20~60 and 30~50 with ~~old~~">
          <Throws fail={true} />
        </MarkdownErrorBoundary>,
      ),
    );
    expect(container.querySelector('sub')).toBeNull();
    expect(container.querySelectorAll('del')).toHaveLength(1);
    expect(container.querySelector('del')).toHaveTextContent('old');
  });

  it('recovers without running the break plugin again', () => {
    const { container } = render(
      under(
        {},
        <MarkdownErrorBoundary content="first<br>second">
          <Throws fail={true} />
        </MarkdownErrorBoundary>,
      ),
    );
    expect(container.querySelector('br')).toBeNull();
    expect(container).toHaveTextContent('first<br>second');
  });

  it('needs no host callback to recover', () => {
    render(
      under(
        {},
        <MarkdownErrorBoundary content="plain fallback">
          <Throws fail={true} />
        </MarkdownErrorBoundary>,
      ),
    );
    expect(screen.getByText('plain fallback')).toBeInTheDocument();
  });

  it('tries the full tree again once the content changes', () => {
    const tree = (content: string, fail: boolean) =>
      under(
        {},
        <MarkdownErrorBoundary content={content}>
          <Throws fail={fail} />
        </MarkdownErrorBoundary>,
      );
    const { rerender } = render(tree('first', true));
    expect(screen.getByText('first')).toBeInTheDocument();

    rerender(tree('second', false));
    expect(screen.getByTestId('rich')).toBeInTheDocument();
  });

  it('keeps a fallback’s code blocks from running where execution is off', () => {
    const renderCodeBlock = jest.fn(() => <div data-testid="block" />);
    render(
      under(
        { renderCodeBlock },
        <MarkdownErrorBoundary content={'```python\nprint(1)\n```\n'} codeExecution={false}>
          <Throws fail={true} />
        </MarkdownErrorBoundary>,
      ),
    );
    expect(renderCodeBlock).toHaveBeenCalledWith(expect.objectContaining({ executable: false }));
  });
});
