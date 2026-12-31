/**
 * @jest-environment jsdom
 */
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { CommandListProps, ComposerHost } from '../../../../react/input';
import type { ChatMentionSource } from '../../../../react/mentions';
import type { MentionPopoverProps } from '../Mention';
import { emptyPaletteSources } from '../../../../react/palette';
import { ComposerHostProvider } from '../../../../react/input';
import { NO_HOST_BINDINGS } from '../../../../core/shortcuts';
import MentionPopover from '../Mention';

/**
 * The `@` popover's keyboard contract, exercised through the plain list a host without a windowed
 * list gets: the input is a combobox pointing at the active option, arrows wrap and are no-ops on
 * an empty list (issue #13929), Enter and Tab on no matches close and refocus the textarea, and an
 * option can list another source in place.
 */

const PLACEHOLDER = 'Mention a model';

const makeTextarea = (initial = '@') => {
  const textarea = document.createElement('textarea');
  textarea.value = initial;
  document.body.appendChild(textarea);
  return { current: textarea } as React.MutableRefObject<HTMLTextAreaElement | null>;
};

const pick = jest.fn<ReturnType<ChatMentionSource['pick']>, [{ id: string }]>();

const source = (names: string[], over: Partial<ChatMentionSource> = {}): ChatMentionSource => ({
  id: names.join(),
  search: (query) =>
    names
      .filter((name) => name.toLowerCase().includes(query.toLowerCase()))
      .map((name) => ({ id: name.toLowerCase(), label: name })),
  pick,
  ...over,
});

const sources = [source(['Alpha', 'Beta'])];

const scrollIntoView = jest.fn();
const lastScrolled = () => scrollIntoView.mock.contexts[scrollIntoView.mock.contexts.length - 1];

beforeAll(() => {
  Element.prototype.scrollIntoView = scrollIntoView;
});

beforeEach(() => {
  document.body.innerHTML = '';
  scrollIntoView.mockClear();
  pick.mockReset();
});

const renderMention = (props: Partial<MentionPopoverProps> = {}, host?: ComposerHost) => {
  const textAreaRef = makeTextarea('@');
  const onClose = jest.fn();
  const ui = (
    <MentionPopover
      textAreaRef={textAreaRef}
      placeholder={PLACEHOLDER}
      sources={sources}
      onClose={onClose}
      {...props}
    />
  );
  const utils = render(host ? <ComposerHostProvider host={host}>{ui}</ComposerHostProvider> : ui);
  return { textAreaRef, onClose, ...utils };
};

const input = () => screen.getByRole('combobox');
const activeId = () => input().getAttribute('aria-activedescendant');

describe('MentionPopover through the plain list', () => {
  it.each([
    ['mention', '+'],
    ['add-convo', '@'],
  ] as const)('keeps %s identity and search with the custom %s trigger', (mode, commandChar) => {
    const textAreaRef = makeTextarea(commandChar + 'Alp');
    renderMention({ mode, commandChar, textAreaRef });

    expect(input()).toHaveValue('Alp');
    expect(screen.getByRole('option')).toHaveTextContent('Alpha');
    expect(activeId()).toBe(mode + '-item-0');
    expect(textAreaRef.current?.value).toBe('');
  });

  it('exposes the input as a combobox controlling a listbox of options', () => {
    renderMention();

    const listbox = screen.getByRole('listbox', { name: PLACEHOLDER });
    expect(input()).toHaveAttribute('aria-controls', listbox.id);
    expect(input()).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getAllByRole('option')).toHaveLength(2);
    expect(activeId()).toBe('mention-item-0');
    expect(document.getElementById('mention-item-0')).toHaveAttribute('aria-selected', 'true');
    expect(document.getElementById('mention-item-1')).toHaveAttribute('aria-selected', 'false');
  });

  it('moves the active option with ArrowDown/ArrowUp, wraps, and scrolls it into view', () => {
    renderMention();

    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    expect(activeId()).toBe('mention-item-1');
    expect(document.getElementById('mention-item-1')).toHaveAttribute('aria-selected', 'true');
    expect(lastScrolled()).toBe(document.getElementById('mention-item-1'));

    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    expect(activeId()).toBe('mention-item-0');

    fireEvent.keyDown(input(), { key: 'ArrowUp' });
    expect(activeId()).toBe('mention-item-1');
    expect(lastScrolled()).toBe(document.getElementById('mention-item-1'));
  });

  it('keeps navigation working after filtering to zero matches and back', () => {
    renderMention();

    fireEvent.change(input(), { target: { value: 'zzz' } });
    expect(screen.queryByRole('option')).toBeNull();
    expect(input()).toHaveAttribute('aria-expanded', 'false');
    expect(input()).not.toHaveAttribute('aria-activedescendant');

    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    fireEvent.keyDown(input(), { key: 'ArrowUp' });

    fireEvent.change(input(), { target: { value: '' } });
    expect(screen.getAllByRole('option')).toHaveLength(2);

    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    expect(activeId()).toBe('mention-item-1');
  });

  it.each(['Enter', 'Tab'])(
    'closes and refocuses the textarea when %s is pressed with no matches',
    (key) => {
      const { textAreaRef, onClose } = renderMention();

      fireEvent.change(input(), { target: { value: 'zzz' } });
      const notPrevented = fireEvent.keyDown(input(), { key });

      expect(notPrevented).toBe(false);
      expect(onClose).toHaveBeenCalled();
      expect(document.activeElement).toBe(textAreaRef.current);
    },
  );

  it('closes on Escape and returns focus to the textarea', () => {
    const { textAreaRef, onClose } = renderMention();

    fireEvent.keyDown(input(), { key: 'Escape' });

    expect(onClose).toHaveBeenCalled();
    expect(document.activeElement).toBe(textAreaRef.current);
  });

  it('selects the active option on Enter', () => {
    const { onClose } = renderMention();

    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    const notPrevented = fireEvent.keyDown(input(), { key: 'Enter' });

    expect(notPrevented).toBe(false);
    expect(pick).toHaveBeenCalledWith({ id: 'beta', label: 'Beta' });
    expect(onClose).toHaveBeenCalled();
  });

  it('lists another source in place of the first when a pick opens it', () => {
    const open = source(['gpt-a', 'gpt-b']);
    const { onClose } = renderMention({
      sources: [source(['OpenAI'], { pick: () => ({ open }) })],
    });

    fireEvent.change(input(), { target: { value: 'open' } });
    const notPrevented = fireEvent.keyDown(input(), { key: 'Tab' });

    expect(notPrevented).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    expect(input()).toHaveValue('');
    expect(input()).toHaveFocus();
    expect(screen.getAllByRole('option').map((el) => el.textContent)).toEqual(['gpt-a', 'gpt-b']);
    expect(activeId()).toBe('mention-item-0');

    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(pick).toHaveBeenCalledWith({ id: 'gpt-a', label: 'gpt-a' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('writes the text a pick inserts in place of the command', () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    Object.assign(document, { queryCommandSupported: () => false });
    pick.mockReturnValue({ insert: '@file(a)' });
    const { textAreaRef } = renderMention();

    fireEvent.click(screen.getByText('Alpha'));

    expect(textAreaRef.current).toHaveValue('@file(a) ');
    expect(textAreaRef.current).toHaveFocus();
  });

  it('shows options that arrive while it is open', () => {
    const { rerender, textAreaRef, onClose } = renderMention({
      sources: [source([])],
      isLoading: true,
    });
    expect(screen.queryByRole('option')).toBeNull();

    rerender(
      <MentionPopover
        textAreaRef={textAreaRef}
        placeholder={PLACEHOLDER}
        sources={sources}
        onClose={onClose}
      />,
    );
    expect(screen.getAllByRole('option')).toHaveLength(2);
  });

  it('asks for the icons of drawn rows only', () => {
    const icon = jest.fn(({ id }: { id: string }) => <i data-testid={id} />);
    const host: ComposerHost = {
      useComposerBindings: () => NO_HOST_BINDINGS,
      useShortcutDisplay: () => '',
      useShortcutAriaKey: () => undefined,
      renderCommandList: ({ renderRow }) => renderRow({ index: 0, key: '0', style: {} }),
    };
    renderMention({ sources: [source(['Alpha', 'Beta'], { icon })] }, host);

    expect(screen.getByTestId('alpha')).toBeInTheDocument();
    expect(icon.mock.calls.every(([{ id }]) => id === 'alpha')).toBe(true);
  });

  it('closes once focus leaves the input, without pulling focus back', () => {
    jest.useFakeTimers();
    try {
      const { onClose, textAreaRef } = renderMention();

      fireEvent.blur(input());
      expect(onClose).not.toHaveBeenCalled();
      act(() => {
        jest.advanceTimersByTime(150);
      });

      expect(onClose).toHaveBeenCalledTimes(1);
      expect(document.activeElement).not.toBe(textAreaRef.current);
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps the popover open when a click on an option follows the blur', () => {
    jest.useFakeTimers();
    try {
      const { onClose } = renderMention({
        sources: [source(['OpenAI'], { pick: () => ({ open: source(['gpt-a']) }) })],
      });

      fireEvent.blur(input());
      fireEvent.click(document.getElementById('mention-item-0') as HTMLElement);
      act(() => {
        jest.runAllTimers();
      });

      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByRole('option')).toHaveTextContent('gpt-a');
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('MentionPopover through a host list', () => {
  it('renders its rows through the host windowed list', () => {
    const renderCommandList = jest.fn(({ count, renderRow }: CommandListProps) => (
      <div data-testid="host-list">
        {Array.from({ length: count }, (_, index) =>
          renderRow({ index, key: `${index}`, style: { height: 44 } }),
        )}
      </div>
    ));
    const host: ComposerHost = {
      useComposerBindings: () => NO_HOST_BINDINGS,
      useShortcutDisplay: () => '',
      useShortcutAriaKey: () => undefined,
      usePaletteSources: emptyPaletteSources,
      renderCommandList,
    };
    renderMention({}, host);

    expect(renderCommandList).toHaveBeenLastCalledWith(
      expect.objectContaining({ count: 2, activeIndex: 0 }),
    );
    expect(screen.getByTestId('host-list')).toBeInTheDocument();
    expect(screen.getByRole('listbox')).toContainElement(screen.getByTestId('host-list'));

    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    expect(renderCommandList).toHaveBeenLastCalledWith(
      expect.objectContaining({ count: 2, activeIndex: 1 }),
    );
    expect(activeId()).toBe('mention-item-1');
  });
});
