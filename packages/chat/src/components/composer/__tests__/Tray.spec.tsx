/**
 * @jest-environment jsdom
 */
import React from 'react';
import { act, render, screen, fireEvent, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import type { ComposerItem } from '../../../react/items';
import type { ExtendedFile } from '../../../core/files';
import { initEnglish } from '../../../__fixtures__/i18n';
import Tray from '../Tray';

const mockFileRow = jest.fn();
const mockAbortUpload = jest.fn();
const mockIsPastedTextFile = jest.fn(() => false);
const mockIsPasteActionPending = jest.fn(() => false);
const mockEditPastedText = jest.fn();
const mockMovePastedTextInline = jest.fn();

/* Files keep their own component, with its own upload/delete stack; the tray's
   job is to hand it the staged map, which is what is asserted here. */
jest.mock('../files/FileRow', () => ({
  __esModule: true,
  default: (props: { files: Map<string, unknown> } & Record<string, unknown>) => {
    mockFileRow(props);
    return props.files.size > 0 ? <div data-testid="file-row">{props.files.size}</div> : null;
  },
}));

const item = (overrides: Partial<ComposerItem> = {}): ComposerItem => ({
  id: 'quote:0',
  kind: 'quote',
  label: 'the second paragraph',
  title: 'the second paragraph',
  remove: jest.fn(),
  ...overrides,
});

function renderTray(
  items: ComposerItem[],
  files: Map<string, ExtendedFile> = new Map(),
  focusComposer?: jest.Mock,
  resetKey?: string,
) {
  return render(
    <Tray
      items={items}
      files={files}
      setFiles={jest.fn()}
      setFilesLoading={jest.fn()}
      abortUpload={mockAbortUpload}
      index={0}
      isPastedTextFile={mockIsPastedTextFile}
      isPasteActionPending={mockIsPasteActionPending}
      onEditPastedText={mockEditPastedText}
      onMovePastedTextInline={mockMovePastedTextInline}
      focusComposer={focusComposer}
      resetKey={resetKey}
    />,
  );
}

describe('Tray', () => {
  beforeAll(() => initEnglish());
  beforeEach(() => jest.clearAllMocks());

  it('renders nothing when no context is staged', () => {
    const { container } = renderTray([]);
    expect(container).toBeEmptyDOMElement();
  });

  it('groups every staged kind under one labelled chip list', () => {
    renderTray(
      [
        item({ id: 'quote:0', kind: 'quote', label: 'the second paragraph' }),
        item({ id: 'skill:a', kind: 'skill', label: 'code-review' }),
      ],
      new Map([['f1', {} as ExtendedFile]]),
    );

    expect(screen.getByTestId('composer-tray')).toBeInTheDocument();
    expect(screen.getByTestId('file-row')).toBeInTheDocument();
    const chipList = screen.getByRole('list', { name: 'Staged context' });
    expect(chipList).toContainElement(screen.getByTestId('composer-chip-quote'));
    expect(chipList).toContainElement(screen.getByTestId('composer-chip-skill'));
  });

  it('labels each remove button for its own kind', () => {
    renderTray([
      item({ id: 'quote:0', kind: 'quote', label: 'excerpt' }),
      item({ id: 'skill:a', kind: 'skill', label: 'code-review' }),
    ]);

    expect(screen.getByLabelText('Remove quote')).toBeInTheDocument();
    expect(screen.getByLabelText('Remove skill')).toBeInTheDocument();
  });

  it('invokes the item own remove handler', () => {
    const remove = jest.fn();
    renderTray([item({ remove })]);
    fireEvent.click(screen.getByLabelText('Remove quote'));
    expect(remove).toHaveBeenCalledTimes(1);
  });
  it('returns focus to the composer when the last quote is dismissed', () => {
    const focusComposer = jest.fn();
    const remove = jest.fn();
    renderTray([item({ id: 'quote:0', remove })], new Map(), focusComposer);

    fireEvent.click(screen.getByLabelText('Remove quote'));
    expect(remove).toHaveBeenCalledTimes(1);
    expect(focusComposer).toHaveBeenCalledTimes(1);
  });

  it('keeps focus on the quotes while another one remains', () => {
    const focusComposer = jest.fn();
    const remove = jest.fn();
    renderTray(
      [item({ id: 'quote:0', remove }), item({ id: 'quote:1', label: 'another excerpt' })],
      new Map(),
      focusComposer,
    );

    fireEvent.click(
      within(screen.getAllByTestId('composer-chip-quote')[0]).getByLabelText('Remove quote'),
    );
    expect(remove).toHaveBeenCalledTimes(1);
    expect(focusComposer).not.toHaveBeenCalled();
  });

  it('opens for staged files even with nothing else in it', () => {
    renderTray([], new Map([['f1', {} as ExtendedFile]]));
    expect(screen.getByTestId('composer-tray')).toBeInTheDocument();
    expect(screen.getByTestId('file-row')).toBeInTheDocument();
  });

  it('forwards the upload abort and pasted-text actions to the staged file row', () => {
    renderTray([], new Map([['f1', {} as ExtendedFile]]));

    expect(mockFileRow).toHaveBeenCalledWith(
      expect.objectContaining({
        index: 0,
        abortUpload: mockAbortUpload,
        isPastedTextFile: mockIsPastedTextFile,
        isPasteActionPending: mockIsPasteActionPending,
        onEditPastedText: mockEditPastedText,
        onMovePastedTextInline: mockMovePastedTextInline,
      }),
    );
  });

  it('transitions smoothly on enter and collapse, reverses cleanly on mid-close reopen, and resets across conversations', () => {
    jest.useFakeTimers();
    const origMatchMedia = window.matchMedia;
    const origRaf = window.requestAnimationFrame;
    const origCancelRaf = window.cancelAnimationFrame;
    const frames: FrameRequestCallback[] = [];
    window.matchMedia = jest.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
      addListener: jest.fn(),
      removeListener: jest.fn(),
    })) as unknown as typeof window.matchMedia;
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = jest.fn();

    const makeProps = (items: ComposerItem[], resetKey = 'convo-1') => (
      <Tray
        items={items}
        files={new Map()}
        setFiles={jest.fn()}
        setFilesLoading={jest.fn()}
        abortUpload={mockAbortUpload}
        index={0}
        isPastedTextFile={mockIsPastedTextFile}
        isPasteActionPending={mockIsPasteActionPending}
        onEditPastedText={mockEditPastedText}
        onMovePastedTextInline={mockMovePastedTextInline}
        resetKey={resetKey}
      />
    );

    try {
      const skill = item({ id: 'skill:a', kind: 'skill', label: 'cloudflare-one-migrations' });
      const { container, rerender } = render(makeProps([]));
      expect(container).toBeEmptyDOMElement();

      // Add skill: enters at 0fr, flips to open after double-rAF
      rerender(makeProps([skill]));
      const row = container.querySelector('[data-composer-tray-chips]');
      expect(row).toHaveAttribute('data-composer-tray-chips', 'entering');
      act(() => {
        frames.shift()?.(16);
      });
      act(() => {
        frames.shift()?.(32);
      });
      expect(row).toHaveAttribute('data-composer-tray-chips', 'open');

      // Remove last skill: collapses while holding inert ghost, then re-adds mid-close
      rerender(makeProps([]));
      expect(row).toHaveAttribute('data-composer-tray-chips', 'closing');
      expect(row).toHaveAttribute('aria-hidden', 'true');
      expect(screen.queryByTestId('composer-chip-skill')).not.toBeInTheDocument();

      const skillB = item({ id: 'skill:b', kind: 'skill', label: 'code-review' });
      rerender(makeProps([skillB]));
      expect(row).toHaveAttribute('data-composer-tray-chips', 'open');
      expect(screen.getByText('code-review')).toBeInTheDocument();

      // Remove again and let fallback timer unmount cleanly
      rerender(makeProps([]));
      expect(container.querySelector('[data-composer-tray-chips]')).toHaveAttribute(
        'data-composer-tray-chips',
        'closing',
      );
      act(() => {
        jest.advanceTimersByTime(260);
      });
      expect(container).toBeEmptyDOMElement();

      // Conversation switch settles immediately without exit hold
      rerender(makeProps([skill], 'convo-1'));
      act(() => {
        frames.shift()?.(16);
        frames.shift()?.(32);
      });
      rerender(makeProps([], 'convo-2'));
      expect(container).toBeEmptyDOMElement();
    } finally {
      window.matchMedia = origMatchMedia;
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCancelRaf;
      jest.useRealTimers();
    }
  });

  it('skips enter and exit hold when prefers-reduced-motion is enabled', () => {
    const origMatchMedia = window.matchMedia;
    window.matchMedia = jest.fn().mockImplementation((query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
      addListener: jest.fn(),
      removeListener: jest.fn(),
    })) as unknown as typeof window.matchMedia;

    try {
      const skill = item({ id: 'skill:a', kind: 'skill', label: 'cloudflare-one-migrations' });
      const { container, rerender } = renderTray([]);
      rerender(
        <Tray
          items={[skill]}
          files={new Map()}
          setFiles={jest.fn()}
          setFilesLoading={jest.fn()}
          abortUpload={mockAbortUpload}
          index={0}
          isPastedTextFile={mockIsPastedTextFile}
          isPasteActionPending={mockIsPasteActionPending}
          onEditPastedText={mockEditPastedText}
          onMovePastedTextInline={mockMovePastedTextInline}
        />,
      );
      expect(container.querySelector('[data-composer-tray-chips]')).toHaveAttribute(
        'data-composer-tray-chips',
        'open',
      );

      rerender(
        <Tray
          items={[]}
          files={new Map()}
          setFiles={jest.fn()}
          setFilesLoading={jest.fn()}
          abortUpload={mockAbortUpload}
          index={0}
          isPastedTextFile={mockIsPastedTextFile}
          isPasteActionPending={mockIsPasteActionPending}
          onEditPastedText={mockEditPastedText}
          onMovePastedTextInline={mockMovePastedTextInline}
        />,
      );
      expect(container).toBeEmptyDOMElement();
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });
});
