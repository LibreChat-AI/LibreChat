import { useState } from 'react';
import { AxiosError } from 'axios';
import { createStore, Provider } from 'jotai';
import userEvent from '@testing-library/user-event';
import { dataService } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ContextType } from 'react';
import type { Marked, MarkLink } from '../../bridge';
import { AuthContext } from '~/hooks/AuthContext';
import Layer from '../Layer';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      saveArtifactMarkup: jest.fn(),
      keepArtifactNotes: jest.fn(),
    },
  };
});

const save = jest.mocked(dataService.saveArtifactMarkup);
const keep = jest.mocked(dataService.keepArtifactNotes);
const onKept = jest.fn();
const onAsk = jest.fn();
const onClose = jest.fn();
const fit = jest.fn();
let answers: Record<string, Record<string, unknown> | undefined>;
let tell: (answer: Marked) => void;

/** The page, which answers what a test has it answer. */
function connect(stage: HTMLElement): MarkLink {
  return {
    fit,
    stage,
    listen: (listener) => {
      tell = listener;
      return () => undefined;
    },
    send: ({ id, params }) => {
      const answer = answers[String(params?.ask)];
      if (answer && id !== undefined) {
        void Promise.resolve().then(() => act(() => tell({ id, params: answer })));
      }
    },
  };
}

interface HostProps {
  canEdit: boolean;
  canKeep: boolean;
  hidesNames?: boolean;
}

function Host({ canEdit, canKeep, hidesNames }: HostProps) {
  const [link, setLink] = useState<MarkLink | null>(null);
  return (
    <>
      <div ref={(stage) => stage && setLink((current) => current ?? connect(stage))} />
      {link && (
        <Layer
          link={link}
          version={3}
          title="Sales"
          artifactId="one"
          canEdit={canEdit}
          hidesNames={hidesNames}
          onAsk={onAsk}
          onKept={canKeep ? onKept : undefined}
          onClose={onClose}
        />
      )}
    </>
  );
}

const store = () => createStore();
type Session = ContextType<typeof AuthContext>;
/** Only what is read of it. */
const signedIn = (id: string) => ({ user: { id } }) as Session;

async function open({
  canEdit = true,
  canKeep = false,
  hidesNames = false,
  atoms = store(),
  account = 'ana',
} = {}) {
  const client = new QueryClient({ logger: { log: () => {}, warn: () => {}, error: () => {} } });
  const page = (isHidden: boolean) => (
    <QueryClientProvider client={client}>
      <Provider store={atoms}>
        <AuthContext.Provider value={signedIn(account)}>
          <Host canEdit={canEdit} canKeep={canKeep} hidesNames={isHidden} />
        </AuthContext.Provider>
      </Provider>
    </QueryClientProvider>
  );
  const view = render(page(hidesNames));
  await waitFor(() => expect(screen.getByTestId('exhibit-sketch')).toHaveClass('touch-none'));
  /** Somebody turns names on the artifact off or on. */
  return { ...view, hide: (isHidden: boolean) => view.rerender(page(isHidden)) };
}
const press = (name: string) => userEvent.click(screen.getByRole('button', { name }));
const note = (number: number) => screen.getByRole('textbox', { name: `Note for mark ${number}` });

/** Draws from one point to another, in pixels of a page of 800 by 600. */
function draw([x, y]: [number, number], ...to: [number, number][]) {
  const sketch = screen.getByTestId('exhibit-sketch');
  const at = (clientX: number, clientY: number) => ({
    clientX,
    clientY,
    pointerId: 1,
    isPrimary: true,
    button: 0,
  });
  fireEvent.pointerDown(sketch, at(x, y));
  to.forEach(([toX, toY]) => fireEvent.pointerMove(sketch, at(toX, toY)));
  fireEvent.pointerUp(sketch, at(...(to[to.length - 1] ?? [x, y])));
}

beforeAll(() => {
  /** jsdom has no layout, and takes pointer events for plain ones. */
  Object.defineProperties(HTMLElement.prototype, {
    clientWidth: { configurable: true, get: () => 800 },
    clientHeight: { configurable: true, get: () => 600 },
  });
  Element.prototype.setPointerCapture = () => undefined;
  class Pointer extends MouseEvent {
    readonly pointerId: number;
    readonly isPrimary: boolean;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 0;
      this.isPrimary = init.isPrimary ?? false;
    }
  }
  Object.defineProperty(window, 'PointerEvent', { configurable: true, value: Pointer });
});

beforeEach(() => {
  jest
    .spyOn(SVGElement.prototype, 'getBoundingClientRect')
    .mockReturnValue(new DOMRect(0, 0, 800, 600));
  answers = {
    start: { page: 0, part: 0 },
    look: { page: 0, part: 0, isInPart: false, element: { name: 'h1', text: 'Sales' } },
    places: { places: [{ name: 'button#buy', text: 'Buy' }] },
    show: { page: 40, part: 0, x: 0.5, y: 0.5, element: { name: 'button#buy', text: 'Buy' } },
  };
  save.mockResolvedValue({ markupId: 'mk_0123456789abcdef' });
});

it('shows a note at its place on the page, and the one of the chosen mark', async () => {
  await open();
  const page = within(screen.getByTestId('exhibit-sketch'));
  await press('Point');
  draw([200, 200]);
  await userEvent.type(note(1), 'Name the plants');
  await press('Box');
  draw([300, 300], [500, 400]);
  await userEvent.type(note(2), 'With returns?');
  expect(page.getByText('Name the plants')).toBeInTheDocument();
  expect(page.getByText('With returns?')).toBeInTheDocument();
  await userEvent.click(note(1));
  await userEvent.click(screen.getByRole('button', { name: /^Mark 1/ }));
  expect(page.queryByText('With returns?')).not.toBeInTheDocument();
});

it('gives a line its number when the pen comes off the page', async () => {
  await open();
  await press('Pen');
  const sketch = screen.getByTestId('exhibit-sketch');
  const at = (clientX: number) => ({
    clientX,
    clientY: 90,
    pointerId: 1,
    isPrimary: true,
    button: 0,
  });
  fireEvent.pointerDown(sketch, at(60));
  fireEvent.pointerMove(sketch, at(200));
  const outline = () => sketch.querySelector('[data-ink]')?.getAttribute('d');
  const live = outline();
  expect(live).toMatch(/^M/);
  expect(sketch.querySelector('[data-mark]')).toBeNull();
  fireEvent.pointerUp(sketch, at(200));
  expect(sketch.querySelector('[data-mark="1"]')).not.toBeNull();
  expect(outline()).not.toBe(live);
});

it('puts the notes into a message, and only the places of the marks on the server', async () => {
  await open();
  await press('Box');
  draw([80, 60], [400, 300]);
  await userEvent.type(note(1), 'Make this bigger');
  await press('Point');
  draw([720, 540]);
  await screen.findByRole('button', { name: /^Mark 2: Point Sales/ });
  await press('Add to message');

  await waitFor(() => expect(onAsk).toHaveBeenCalled());
  expect(onAsk.mock.calls).toEqual([
    [
      'Change the artifact "Sales" (version 3) where I marked it:\n' +
        '1. Make this bigger\n2. Marked without a note\n\n(markup mk_0123456789abcdef)',
    ],
  ]);
  const element = { name: 'h1', text: 'Sales' };
  expect(save.mock.calls).toEqual([
    [
      'one',
      3,
      {
        size: [800, 600],
        marks: [
          { type: 'box', box: [100, 100, 400, 400], element },
          { type: 'pin', box: [900, 900, 0, 0], element },
        ],
      },
    ],
  ]);
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('asks only to look for whoever may not change the artifact', async () => {
  await open({ canEdit: false });
  draw([80, 60], [90, 90], [200, 200]);
  await press('Add to message');
  await waitFor(() => expect(onAsk).toHaveBeenCalled());
  expect(onAsk.mock.calls[0][0]).toMatch(/^Look at the artifact "Sales"/);
});

it('works without drawing: a place is chosen from a list, and moved with the keys', async () => {
  await open();
  await press('Note on a place');
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Buy' }));
  const item = await screen.findByRole('button', { name: /^Mark 1: Point Buy/ });
  expect(note(1)).toHaveFocus();
  item.focus();
  await userEvent.keyboard('{ArrowRight}{Shift>}{ArrowDown}{/Shift}');
  await press('Add to message');
  await waitFor(() => expect(save).toHaveBeenCalled());
  expect(save.mock.calls[0][2].marks[0].box).toEqual([510, 550, 0, 0]);
});

it('takes marks back, and removes one', async () => {
  await open();
  draw([80, 60], [200, 200], [80, 200]);
  draw([300, 60], [500, 200], [300, 200]);
  expect(screen.getAllByRole('listitem')).toHaveLength(2);
  await press('Undo');
  expect(screen.getAllByRole('listitem')).toHaveLength(1);
  await press('Redo');
  await press('Remove mark 1');
  expect(screen.getAllByRole('listitem')).toHaveLength(1);
  /** Where the button was there is nothing left that could have the focus. */
  expect(screen.getByRole('dialog', { name: 'Mark for the agent' })).toHaveFocus();
});

it('is no mark when somebody only clicks', async () => {
  await open();
  draw([80, 60], [81, 61]);
  expect(screen.queryByRole('listitem')).toBeNull();
});

it('asks before the marks are lost, and not without one', async () => {
  await open();
  await press('Close');
  expect(onClose).toHaveBeenCalledTimes(1);
  onClose.mockClear();
  draw([80, 60], [200, 200]);
  screen.getByRole('textbox').focus();
  await userEvent.keyboard('{Escape}');
  const question = await screen.findByText('Your marks are not in a message yet.');
  expect(question).toBeInTheDocument();
  expect(onClose).not.toHaveBeenCalled();
  await press('Cancel');
  expect(screen.getAllByRole('listitem')).toHaveLength(1);
});

it('says when the marks could not be saved, and keeps them', async () => {
  save.mockRejectedValueOnce(new Error('offline'));
  await open();
  draw([80, 60], [200, 200]);
  await press('Add to message');
  expect(await screen.findByText('The marks could not be saved. Try again.')).toBeVisible();
  expect(onAsk).not.toHaveBeenCalled();
  expect(screen.getAllByRole('listitem')).toHaveLength(1);
});

it('has the marks again after the page was loaded once more', async () => {
  const atoms = store();
  const { unmount } = await open({ atoms });
  draw([80, 60], [200, 200]);
  await userEvent.type(note(1), 'Here');
  unmount();
  await open({ atoms });
  expect(note(1)).toHaveValue('Here');
});

it('does not show them to another account in the same tab', async () => {
  const atoms = store();
  const { unmount } = await open({ atoms });
  draw([80, 60], [200, 200]);
  await userEvent.type(note(1), 'For my eyes');
  unmount();
  await open({ atoms, account: 'ben' });
  expect(screen.queryByRole('textbox')).toBeNull();
});

it('changes nothing while the marks are on their way', async () => {
  let arrive: (answer: { markupId: string }) => void = () => undefined;
  save.mockReturnValueOnce(new Promise((resolve) => (arrive = resolve)));
  await open();
  draw([80, 60], [200, 200]);
  await userEvent.type(note(1), 'Bigger');
  await press('Add to message');
  await waitFor(() => expect(note(1)).toHaveAttribute('readonly'));
  await userEvent.type(note(1), ' and red');
  await press('Remove mark 1');
  await press('Undo');
  draw([300, 60], [400, 200]);
  expect(screen.getAllByRole('listitem')).toHaveLength(1);
  expect(note(1)).toHaveValue('Bigger');
  await act(async () => arrive({ markupId: 'mk_0123456789abcdef' }));
  await waitFor(() => expect(onAsk).toHaveBeenCalledTimes(1));
  expect(onAsk.mock.calls[0][0]).toContain('1. Bigger\n');
});

it('can be changed again when sending has failed', async () => {
  save.mockRejectedValueOnce(new Error('offline'));
  await open();
  draw([80, 60], [200, 200]);
  await press('Add to message');
  await waitFor(() => expect(note(1)).not.toHaveAttribute('readonly'));
  await userEvent.type(note(1), 'Bigger');
  expect(note(1)).toHaveValue('Bigger');
});

it('takes the page out of reach while drawing, and gives it back for clicks', async () => {
  const { unmount } = await open();
  expect(fit).toHaveBeenLastCalledWith({ width: 800, height: 600, scale: 1, isInert: true });
  await press('Click and scroll the page');
  expect(fit).toHaveBeenLastCalledWith({ width: 800, height: 600, scale: 1, isInert: false });
  expect(screen.getByTestId('exhibit-sketch')).toHaveClass('pointer-events-none');
  unmount();
  expect(fit).toHaveBeenLastCalledWith(null);
});

it('moves the marks with the page, and hides them until it stands still', async () => {
  await open();
  await press('Point');
  draw([400, 300]);
  const badge = () => screen.getByTestId('exhibit-sketch').querySelector('[data-mark]');
  expect(badge()).toHaveAttribute('transform', 'translate(400 300)');
  act(() => tell({ params: { isMoving: true } }));
  expect(screen.getByTestId('exhibit-sketch').parentElement).toHaveClass('invisible');
  act(() => tell({ params: { page: 100, part: 0, isMoving: false } }));
  expect(screen.getByTestId('exhibit-sketch').parentElement).not.toHaveClass('invisible');
  expect(badge()?.getAttribute('transform')).toMatch(/^translate\(400 200(\.0+\d)?\)$/);
});

it('works on a text or a picture, which is scrolled before the first mark', async () => {
  answers = { start: { isPlain: true }, look: { isPlain: true } };
  await open();
  const use = screen.getByRole('button', { name: 'Click and scroll the page' });
  await userEvent.click(use);
  expect(fit).toHaveBeenLastCalledWith(expect.objectContaining({ isInert: false }));
  await press('Point');
  draw([400, 300]);
  expect(use).toHaveAttribute('aria-disabled', 'true');
  await userEvent.click(use);
  expect(fit).toHaveBeenLastCalledWith(expect.objectContaining({ isInert: true }));
  await press('Add to message');
  await waitFor(() => expect(save).toHaveBeenCalled());
  expect(save.mock.calls[0][2].marks).toEqual([{ type: 'pin', box: [500, 500, 0, 0] }]);
});

it('takes no more marks than the server', async () => {
  await open();
  await press('Point');
  for (let i = 0; i < 31; i++) {
    draw([10 + i * 20, 300]);
  }
  expect(within(screen.getByRole('list')).getAllByRole('listitem')).toHaveLength(30);
  expect(screen.getByText('30 marks are the most a drawing can have.')).toBeVisible();
});

describe('keeping the notes on the artifact', () => {
  it('keeps them with their places and nothing that the page has said', async () => {
    answers.start = { page: 101, part: 0 };
    answers.look = { page: 101, part: 50, isInPart: true, element: { name: 'h1', text: 'Sales' } };
    keep.mockResolvedValue({ notes: [] });
    await open({ canKeep: true });
    await press('Box');
    draw([80, 60], [400, 300]);
    await userEvent.type(note(1), ' Bigger ');
    await screen.findByRole('button', { name: /^Mark 1: Box Sales/ });
    act(() => tell({ params: { page: 101, part: 50, isMoving: false } }));
    draw([80, 60], [400, 300]);
    await screen.findByRole('button', { name: /^Mark 2: Box Sales/ });
    await press('Keep on artifact');
    await waitFor(() => expect(onKept).toHaveBeenCalledTimes(1));
    const box = {
      type: 'box',
      points: [
        [100, 100],
        [500, 500],
      ],
      isInPart: true,
    };
    expect(keep.mock.calls).toEqual([
      [
        'one',
        3,
        {
          isNamed: true,
          size: [800, 600],
          marks: [
            { ...box, scroll: 104, note: 'Bigger' },
            { ...box, scroll: 152 },
          ],
        },
      ],
    ]);
    expect(onAsk).not.toHaveBeenCalled();
    expect(screen.queryByRole('listitem')).toBeNull();
  });

  it('says only roughly where a place is that the page has named', async () => {
    answers.show = { page: 0, part: 0, x: 0.4321, y: 0.9876, element: { name: 'button' } };
    keep.mockResolvedValue({ notes: [] });
    await open({ canKeep: true });
    await press('Note on a place');
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Buy' }));
    await press('Keep on artifact');
    await waitFor(() => expect(keep).toHaveBeenCalled());
    expect(keep.mock.calls[0][2].marks[0].points).toEqual([[406, 969]]);
  });

  it('says which mark is too far down the page, and keeps the drawing', async () => {
    answers.start = { page: 32_760, part: 0 };
    keep.mockResolvedValue({ notes: [] });
    await open({ canKeep: true });
    draw([80, 60], [200, 200]);
    expect(screen.getByRole('button', { name: 'Keep on artifact' })).toBeEnabled();
    act(() => tell({ params: { page: 32_770, part: 0, isMoving: false } }));
    draw([300, 60], [400, 200]);
    expect(await screen.findByText(/Mark 2 is too far down the page/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Keep on artifact' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Add to message' })).toBeEnabled();
    await press('Remove mark 2');
    await press('Keep on artifact');
    await waitFor(() => expect(onKept).toHaveBeenCalledTimes(1));
    expect(keep.mock.calls[0][2].marks.map(({ scroll }) => scroll)).toEqual([32_760]);
  });

  it('is not there for whoever may not, and says who reads it for whoever may', async () => {
    const { unmount } = await open();
    expect(screen.queryByRole('button', { name: 'Keep on artifact' })).toBeNull();
    expect(screen.queryByText(/with your name/)).toBeNull();
    unmount();
    await open({ canKeep: true });
    expect(screen.getByText(/with your name/)).toBeVisible();
  });

  it('keeps them only as the person was told, and asks again when that has changed', async () => {
    const { hide } = await open({ canKeep: true, hidesNames: true });
    expect(screen.getByText(/without your name/)).toBeVisible();
    draw([80, 60], [200, 200]);
    /** Names are turned on meanwhile, which nobody notices while they draw. */
    hide(false);
    expect(screen.getByText(/without your name/)).toBeVisible();
    keep.mockRejectedValueOnce(
      Object.assign(new AxiosError('changed'), {
        response: { status: 409, data: { error: { code: 'names_changed' } } },
      }),
    );
    await press('Keep on artifact');
    expect(await screen.findByText(/Nothing was kept yet.*with your name/)).toBeVisible();
    expect(keep.mock.calls[0][2].isNamed).toBe(false);
    expect(onKept).not.toHaveBeenCalled();
    keep.mockResolvedValue({ notes: [] });
    await press('Keep on artifact');
    await waitFor(() => expect(onKept).toHaveBeenCalledTimes(1));
    expect(keep.mock.calls[1][2].isNamed).toBe(true);
  });

  it('says what holds now to somebody who has not begun', async () => {
    const { hide } = await open({ canKeep: true });
    hide(true);
    expect(screen.getByText(/without your name/)).toBeVisible();
    keep.mockResolvedValue({ notes: [] });
    draw([80, 60], [200, 200]);
    await press('Keep on artifact');
    await waitFor(() => expect(keep).toHaveBeenCalled());
    expect(keep.mock.calls[0][2].isNamed).toBe(false);
  });

  it('changes nothing while they are on their way', async () => {
    keep.mockReturnValueOnce(new Promise(() => undefined));
    await open({ canKeep: true });
    draw([80, 60], [200, 200]);
    await press('Keep on artifact');
    await waitFor(() => expect(note(1)).toHaveAttribute('readonly'));
    expect(screen.getByRole('button', { name: 'Add to message' })).toBeDisabled();
  });

  it('has the marks still when they could not be kept', async () => {
    keep.mockRejectedValueOnce(
      Object.assign(new AxiosError('full'), {
        response: { status: 409, data: { error: { code: 'notes_full' } } },
      }),
    );
    await open({ canKeep: true });
    draw([80, 60], [200, 200]);
    await press('Keep on artifact');
    expect(await screen.findByText(/too many notes/)).toBeVisible();
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    expect(onKept).not.toHaveBeenCalled();
  });
});
