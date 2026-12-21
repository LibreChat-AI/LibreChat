/**
 * @jest-environment jsdom
 */
import { Profiler } from 'react';
import { act, createEvent, fireEvent, render, screen, within } from '@testing-library/react';
import type { ChatMentionSource } from '../../../react/mentions';
import type { ChatComposerProps } from '../ChatComposer';
import { initEnglish } from '../../../__fixtures__/i18n';
import { ChatComposer } from '../ChatComposer';
import { createDraft } from '../draft';

beforeAll(async () => {
  await initEnglish();
  Element.prototype.scrollIntoView = jest.fn();
});

type Table = { id: string; label: string; description: string };

const rows: Table[] = [
  { id: 't1', label: 'orders', description: 'sales' },
  { id: 't2', label: 'order items', description: 'sales' },
  { id: 't3', label: 'visits', description: 'web' },
];
const find = jest.fn((query: string) =>
  rows.filter(({ label }) => label.includes(query.toLowerCase())),
);
const tables: ChatMentionSource<Table> = {
  id: 'tables',
  label: 'Tables',
  search: find,
  pick: ({ id }) => ({ insert: `@table(${id})` }),
};
const only = [tables];

const mount = (props: Partial<ChatComposerProps> = {}) => {
  const onSend = jest.fn(async () => true);
  const view = (next: Partial<ChatComposerProps> = {}) => (
    <ChatComposer ready onSend={onSend} mentions={only} {...props} {...next} />
  );
  const utils = render(view());
  return {
    onSend,
    unmount: utils.unmount,
    update: (next: Partial<ChatComposerProps>) => utils.rerender(view(next)),
  };
};

const field = () => screen.getByRole<HTMLTextAreaElement>('textbox');
/** Leaves the field holding `text`, with the caret where `|` stands or at its end. */
const type = (text: string) => {
  const at = text.indexOf('|');
  const caret = at < 0 ? text.length : at;
  const target = { value: text.replace('|', ''), selectionStart: caret, selectionEnd: caret };
  fireEvent.change(field(), { target });
};
const press = (key: string, init = {}) => fireEvent.keyDown(field(), { key, ...init });
const options = () => screen.queryAllByRole('option').map((option) => option.textContent);
const list = () => screen.queryByRole('listbox');

beforeEach(() => find.mockClear());

describe('an @ in the composer', () => {
  it('is ordinary text without sources, on a field with nothing new', () => {
    mount({ mentions: undefined });
    type('@');
    expect(list()).toBeNull();
    for (const name of field().getAttributeNames()) {
      expect(name).not.toMatch(/autocomplete|controls|activedescendant/);
    }
  });

  it('searches nothing until it is typed', () => {
    mount();
    type('compare ');
    expect(find).not.toHaveBeenCalled();
    type('compare @');
    expect(find).toHaveBeenCalledTimes(1);
    expect(options()).toEqual(['orderssales', 'order itemssales', 'visitsweb']);
    expect(screen.getByRole('group', { name: 'Tables' })).toBeInTheDocument();
  });

  it.each(['@', 'in @', '(@', 'first\n@', '比較@', '"@'])('opens after %j', (text) => {
    mount();
    type(text);
    expect(list()).toBeVisible();
  });

  it.each(['ann@', 'ann.lee+x@', 'a@@'])('stays closed after %j', (text) => {
    mount();
    type(text);
    expect(list()).toBeNull();
  });

  it('moves the active option and names it on the field', () => {
    mount();
    type('@');
    const active = () => {
      const id = field().getAttribute('aria-activedescendant');
      return screen.getByRole('option', { selected: true }).id === id ? id : null;
    };
    const first = active();
    expect(first).not.toBeNull();
    expect(field()).toHaveAttribute('aria-controls', list()?.id);
    press('ArrowDown');
    expect(active()).not.toBe(first);
    press('ArrowUp');
    expect(active()).toBe(first);
    press('ArrowUp');
    press('Enter');
    expect(field()).toHaveValue('@table(t3) ');
  });

  it('keeps searching through a space while something has that name', () => {
    mount();
    type('@');
    type('@order ');
    type('@order it');
    expect(options()).toEqual(['order itemssales']);
    type('@order it is');
    expect(list()).toBeNull();
    type('@order it');
    expect(list()).toBeNull();
  });

  it.each([
    ['a space right after it', () => type('at @ 5')],
    ['a line break', () => type('at @\n')],
    ['the caret leaving it', () => fireEvent.select(field(), { target: { selectionEnd: 0 } })],
    ['the focus leaving the field', () => fireEvent.blur(field())],
    ['an edit elsewhere', () => type('look| at @')],
    ['deleting it', () => type('at ')],
    ['Escape', () => press('Escape')],
  ])('closes on %s and leaves the text as typed', (_what, leave) => {
    mount();
    type('at @');
    expect(list()).toBeVisible();
    leave();
    expect(list()).toBeNull();
  });

  it('keeps Escape from a dialog around it only while the list is open', () => {
    const outside = jest.fn();
    render(
      <div onKeyDown={outside}>
        <ChatComposer ready onSend={jest.fn()} mentions={only} />
      </div>,
    );
    type('@');
    press('Escape');
    expect(outside).not.toHaveBeenCalled();
    press('Escape');
    expect(outside).toHaveBeenCalledTimes(1);
  });

  it('follows an edit inside what was typed', () => {
    mount();
    type('see @| now');
    type('see @ordrs| now');
    expect(options()).toEqual([]);
    type('see @orde|rs now');
    expect(options()).toEqual(['orderssales']);
    press('Enter');
    expect(field()).toHaveValue('see @table(t1) now');
  });

  it.each(['Another chat', '@visits', ''])(
    'closes when the text is replaced from outside with %j',
    (other) => {
      const draft = createDraft();
      mount({ draft });
      type('@');
      type('@or');
      expect(list()).toBeVisible();
      act(() => draft.setText(other));
      expect(list()).toBeNull();
      act(() => draft.setText('@or'));
      expect(list()).toBeNull();
    },
  );

  it('draws once for an edit, with what it finds', () => {
    const drawn = jest.fn();
    render(
      <Profiler id="composer" onRender={drawn}>
        <ChatComposer ready onSend={jest.fn()} mentions={only} />
      </Profiler>,
    );
    /* A string that is translated for the first time draws once more. */
    for (const text of ['@', '@vis', '@']) type(text);
    for (const [text, found] of Object.entries({ '@vis': 1, '@': 3 })) {
      drawn.mockClear();
      find.mockClear();
      type(text);
      expect(options()).toHaveLength(found);
      expect(drawn).toHaveBeenCalledTimes(1);
      expect(find).toHaveBeenCalledTimes(1);
    }
  });

  it('leaves keys to an input method that is composing', () => {
    const { onSend } = mount();
    type('@');
    press('Enter', { keyCode: 229 });
    expect(field()).toHaveValue('@');
    expect(list()).toBeVisible();
    expect(onSend).not.toHaveBeenCalled();
  });

  it('sends as usual when nothing has that name', async () => {
    const { onSend } = mount();
    type('@timestamp');
    type('why is @');
    type('why is @timestamp');
    expect(screen.getByRole('status')).toHaveTextContent('No results found');
    await act(async () => void press('Enter'));
    expect(onSend).toHaveBeenCalledWith('why is @timestamp');
  });

  it('searches again when a source changes, not when only the array does', () => {
    const { update } = mount();
    type('@vis');
    type('@');
    find.mockClear();
    update({ mentions: [tables] });
    expect(find).not.toHaveBeenCalled();
    const loaded = jest.fn(() => [{ id: 't4', label: 'clicks', description: 'web' }]);
    update({ mentions: [{ ...tables, search: loaded }] });
    expect(loaded).toHaveBeenCalledWith('', expect.any(AbortSignal));
    expect(options()).toEqual(['clicksweb']);
  });

  it('keeps the field when the first source arrives while the reader types', () => {
    const { update } = mount({ mentions: [] });
    const before = field();
    before.focus();
    type('count ');
    update({ mentions: only });
    expect(field()).toBe(before);
    expect(field()).toHaveFocus();
    type('count @');
    expect(list()).toBeVisible();
  });
});

/** Writes over the selection and reports it as typed, as a browser does and jsdom does not. */
function execCommand(_command: string, _ui?: boolean, insert = ''): boolean {
  const target = document.activeElement;
  if (!(target instanceof HTMLTextAreaElement)) return false;
  target.setRangeText(insert, target.selectionStart, target.selectionEnd, 'end');
  fireEvent.input(target);
  return true;
}

describe('Enter while a search runs and nothing is there to pick', () => {
  /** A source that answers when told to, and otherwise never. */
  const remote = () => {
    const asked: Array<{ query: string; answer: (found: readonly Table[]) => Promise<void> }> = [];
    const search = (query: string) =>
      new Promise<readonly Table[]>((resolve) => {
        asked.push({ query, answer: (found) => act(async () => resolve(found)) });
      });
    return { asked, mentions: [{ ...tables, search }] };
  };
  const wait = (ms: number) => act(async () => void jest.advanceTimersByTime(ms));

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('sends the message once when no source ever answers', async () => {
    const { onSend } = mount({ mentions: remote().mentions });
    type('why is @');
    type('why is @timestamp');
    press('Enter');
    /* The last letter's key comes up after Enter went down, which moves no caret. */
    fireEvent.select(field());
    fireEvent.keyUp(field(), { key: 'p' });
    press('Enter');
    await wait(999);
    expect(onSend).not.toHaveBeenCalled();
    await wait(1);
    expect(onSend).toHaveBeenCalledWith('why is @timestamp');
    expect(field()).toHaveValue('');
    await wait(5000);
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('sends it once nothing matches, also when pressed before the source was asked', async () => {
    const { asked, mentions } = remote();
    const { onSend } = mount({ mentions });
    type('why is @');
    await asked[0].answer(rows);
    type('why is @timestamp');
    expect(asked).toHaveLength(1);
    press('Enter');
    await wait(150);
    expect(asked[1].query).toBe('timestamp');
    expect(onSend).not.toHaveBeenCalled();
    await asked[1].answer([]);
    expect(onSend).toHaveBeenCalledWith('why is @timestamp');
    await wait(5000);
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('shows options that come first, and picks and sends nothing by itself', async () => {
    const { asked, mentions } = remote();
    const { onSend } = mount({ mentions });
    type('@');
    press('Enter');
    await asked[0].answer(rows);
    await wait(5000);
    expect(options()).toHaveLength(3);
    expect(field()).toHaveValue('@');
    expect(onSend).not.toHaveBeenCalled();
    press('Enter');
    expect(field()).toHaveValue('@table(t1) ');
  });

  it('picks what is shown already, whatever else is searched', () => {
    const { mentions } = remote();
    mount({ mentions: [{ ...mentions[0], id: 'slow' }, tables] });
    type('@');
    type('@vis');
    press('Enter');
    expect(field()).toHaveValue('@table(t3) ');
  });

  it.each([
    ['typing', () => type('see @orde')],
    ['Escape', () => press('Escape')],
    [
      'the caret moving',
      () => {
        field().setSelectionRange(5, 5);
        fireEvent.select(field());
        fireEvent.keyUp(field());
      },
    ],
    [
      'selecting backwards from the caret',
      () => {
        field().setSelectionRange(7, 8, 'backward');
        fireEvent.select(field());
        fireEvent.keyUp(field());
      },
    ],
  ])('is forgotten by %s', async (_what, change) => {
    const { onSend } = mount({ mentions: remote().mentions });
    type('see @');
    type('see @ord');
    press('Enter');
    change();
    await wait(5000);
    expect(onSend).not.toHaveBeenCalled();
  });

  it('is forgotten when another chat takes the place of this one', async () => {
    const draft = createDraft();
    const { onSend, unmount } = mount({ draft, mentions: remote().mentions });
    type('see @');
    press('Enter');
    unmount();
    const other = mount({ draft, mentions: remote().mentions });
    await wait(5000);
    expect(onSend).not.toHaveBeenCalled();
    expect(other.onSend).not.toHaveBeenCalled();
    expect(field()).toHaveValue('see @');
  });

  it('is forgotten when the text is replaced, and sends at once when the reader leaves', async () => {
    const draft = createDraft();
    const { onSend } = mount({ draft, mentions: remote().mentions });
    type('see @');
    press('Enter');
    act(() => draft.setText('Another text'));
    await wait(5000);
    expect(onSend).not.toHaveBeenCalled();

    type('and @');
    press('Enter');
    await act(async () => void fireEvent.blur(field()));
    expect(onSend).toHaveBeenCalledWith('and @');
    await wait(5000);
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('sends once and stops nothing when Send is clicked', async () => {
    const onStop = jest.fn();
    const onSend = jest.fn(() => new Promise<boolean>(() => undefined));
    mount({ mentions: remote().mentions, onSend, onStop });
    type('see @');
    press('Enter');
    const send = screen.getByTestId('composer-send-button');
    fireEvent.mouseDown(send);
    await act(async () => void fireEvent.blur(field()));
    expect(onSend).toHaveBeenCalledWith('see @');

    /* Stop is a button of its own, so the click that began on Send is not one on Stop. */
    expect(screen.getByTestId('composer-stop-button')).not.toBe(send);
    expect(send).not.toBeInTheDocument();
    fireEvent.mouseUp(screen.getByTestId('composer-stop-button'));
    fireEvent.click(send);
    await wait(5000);
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onStop).not.toHaveBeenCalled();
  });

  it.each([
    ['Shift+Enter', { shiftKey: true }, {}],
    ['Enter where it does not send', {}, { enterToSend: false }],
  ])('leaves %s to break the line', async (_key, init, props) => {
    const { onSend } = mount({ mentions: remote().mentions, ...props });
    type('@');
    const broken = createEvent.keyDown(field(), { key: 'Enter', ...init });
    fireEvent(field(), broken);
    expect(broken.defaultPrevented).toBe(false);
    await wait(5000);
    expect(onSend).not.toHaveBeenCalled();
  });
});

describe.each([
  ['the composer writes it', undefined],
  ['the browser writes it', execCommand],
])('what a pick can do when %s', (_who, command) => {
  beforeEach(() => Object.assign(document, { execCommand: command }));
  afterEach(() => Object.assign(document, { execCommand: undefined }));

  it('writes the pick between what is on both sides and goes on from there', async () => {
    const { onSend } = mount();
    type('compare @| with last week');
    type('compare @vi| with last week');
    expect(options()).toEqual(['visitsweb']);
    find.mockClear();
    press('Enter');
    expect(find).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
    expect(field()).toHaveValue('compare @table(t3) with last week');
    expect(field().selectionStart).toBe('compare @table(t3)'.length);
    expect(list()).toBeNull();

    type('compare @table(t3) and @| with last week');
    type('compare @table(t3) and @orders| with last week');
    press('Tab');
    expect(field()).toHaveValue('compare @table(t3) and @table(t1) with last week');
    await act(async () => void press('Enter'));
    expect(onSend).toHaveBeenCalledWith('compare @table(t3) and @table(t1) with last week');
  });

  it('puts a space after a pick that ends the message', () => {
    mount();
    type('@');
    fireEvent.click(screen.getByRole('option', { name: /visits/ }));
    expect(field()).toHaveValue('@table(t3) ');
    expect(field()).toHaveFocus();
  });

  it('runs an action and takes what was typed out of the message', () => {
    const choose = jest.fn();
    const models: ChatMentionSource = {
      id: 'models',
      search: () => [{ id: 'm1', label: 'Large' }],
      pick: ({ id }) => choose(id),
    };
    mount({ mentions: [models] });
    type('ask @| this');
    type('ask @lar| this');
    press('Enter');
    expect(choose).toHaveBeenCalledWith('m1');
    expect(field()).toHaveValue('ask  this');
  });

  it('leaves alone a message its action replaced', () => {
    const draft = createDraft();
    const template: ChatMentionSource = {
      id: 'templates',
      search: () => [{ id: 'p1', label: 'Weekly' }],
      pick: () => draft.setText('Compare this week with the last'),
    };
    mount({ draft, mentions: [template] });
    type('use @');
    press('Enter');
    expect(field()).toHaveValue('Compare this week with the last');
    expect(list()).toBeNull();
  });

  it('opens a further list with an empty query', () => {
    const databases: ChatMentionSource = {
      id: 'databases',
      label: 'Databases',
      search: () => [{ id: 'd1', label: 'sales' }],
      pick: () => ({ open: tables }),
    };
    mount({ mentions: [databases] });
    type('sum @');
    type('sum @sa');
    press('Enter');
    expect(field()).toHaveValue('sum @');
    expect(screen.getByRole('group', { name: 'Tables' })).toBeInTheDocument();
    expect(options()).toHaveLength(3);
    type('sum @vis');
    press('Enter');
    expect(field()).toHaveValue('sum @table(t3) ');
    type('sum @table(t3) @');
    expect(screen.getByRole('group', { name: 'Databases' })).toBeInTheDocument();
  });

  it('draws an icon for the options on screen only', () => {
    const icon = jest.fn(({ id }: Table) => <i data-testid={id} />);
    mount({ mentions: [{ ...tables, icon, limit: 1 }] });
    type('@');
    expect(screen.getByTestId('t1')).toBeInTheDocument();
    expect(new Set(icon.mock.calls.map(([option]) => option.id))).toEqual(new Set(['t1']));
  });
});

it('gives the lists of two composers on a page ids of their own', () => {
  render(
    <>
      <section aria-label="left">
        <ChatComposer ready onSend={jest.fn()} mentions={only} />
      </section>
      <section aria-label="right">
        <ChatComposer ready onSend={jest.fn()} mentions={only} />
      </section>
    </>,
  );
  for (const side of ['left', 'right']) {
    const box = within(screen.getByRole('region', { name: side })).getByRole('textbox');
    fireEvent.change(box, { target: { value: '@' } });
  }
  const ids = screen.getAllByRole('option').map(({ id }) => id);
  expect(ids).toHaveLength(6);
  expect(new Set(ids).size).toBe(6);
});
