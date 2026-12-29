import { Provider } from 'jotai';
import '@testing-library/jest-dom';
import { render, act, fireEvent, screen, within } from '@testing-library/react';
import type { TShowToast } from '~/common';
import { OGDialog, OGDialogContent } from '../OriginalDialog';
import { Button } from '../Button';
import { useToast } from '~/hooks';
import { Toaster } from '../Toast';

let show: (toast: TShowToast) => (() => void) | undefined = () => undefined;

/** Hands the hook's `showToast` to the test, so each request lands when the test says. */
function Trigger({ showDelay }: { showDelay?: number }): null {
  show = useToast(showDelay).showToast;
  return null;
}

function setup(showDelay = 0): void {
  render(
    <Provider>
      <Button>Composer</Button>
      <Trigger showDelay={showDelay} />
      <Toaster />
    </Provider>,
  );
}

function advance(ms: number): void {
  act(() => {
    jest.advanceTimersByTime(ms);
  });
}

function request(toast: TShowToast): (() => void) | undefined {
  let dismiss: (() => void) | undefined;
  act(() => {
    dismiss = show(toast);
  });
  advance(0);
  return dismiss;
}

const cards = () => within(screen.getByRole('list')).queryAllByRole('listitem');
const messages = () => cards().map((card) => card.textContent);
const card = (message: string) => cards().find((item) => item.textContent === message)!;
const region = (politeness: 'polite' | 'assertive') =>
  document.querySelector(`[aria-live="${politeness}"]`)!;

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('Toast lifetime', () => {
  test('closes after its own duration, whatever is shown after it', () => {
    setup();
    request({ message: 'First', duration: 3000 });
    advance(2000);
    request({ message: 'Second', duration: 3000 });
    expect(messages()).toEqual(['First', 'Second']);

    advance(1100);
    expect(messages()).toEqual(['Second']);
    advance(2000);
    expect(messages()).toEqual([]);
  });

  test('gives a toast that had no room its full time once there is some', () => {
    setup();
    ['One', 'Two', 'Three', 'Four'].forEach((message) => request({ message, duration: 3000 }));
    advance(3100);
    expect(messages()).toEqual(['One']);
    advance(2800);
    expect(messages()).toEqual(['One']);
    advance(200);
    expect(messages()).toEqual([]);
  });

  test.each([Infinity, 0])('stays until it is closed with a duration of %s', (duration) => {
    setup();
    request({ message: 'Too large', status: 'error', duration });
    request({ message: 'Saved', duration: 3000 });
    advance(60000);
    expect(messages()).toEqual(['Too large']);

    fireEvent.click(screen.getByRole('button', { name: 'com_ui_close' }));
    expect(messages()).toEqual([]);
  });

  test('does not run out while the pointer or focus is on a toast', () => {
    setup();
    request({ message: 'Saved', duration: 3000 });
    advance(2000);
    fireEvent.pointerMove(card('Saved'));
    advance(10000);
    act(() => card('Saved').focus());
    fireEvent.pointerLeave(screen.getByRole('region'));
    advance(10000);
    expect(messages()).toEqual(['Saved']);

    act(() => screen.getByText('Composer').focus());
    advance(900);
    expect(messages()).toEqual(['Saved']);
    advance(200);
    expect(messages()).toEqual([]);
  });

  test('gives focus back when the focused toast is closed from the keyboard', () => {
    setup();
    act(() => screen.getByText('Composer').focus());
    request({ message: 'Too large', status: 'error', duration: Infinity });
    act(() => card('Too large').focus());
    fireEvent.keyDown(card('Too large'), { key: 'Escape' });

    expect(messages()).toEqual([]);
    expect(screen.getByText('Composer')).toHaveFocus();
  });

  test('Escape closes the toast in front, even when it appeared before the others', () => {
    setup();
    request({ id: 'upload', message: 'Uploading', status: 'loading' });
    request({ message: 'Too large', status: 'error', duration: Infinity });
    request({ id: 'upload', message: 'Upload failed', status: 'error', duration: Infinity });
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(messages()).toEqual(['Too large']);

    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(messages()).toEqual([]);
  });
});

test('Escape still closes a dialog when the toast in front is not the newest one', () => {
  const onOpenChange = jest.fn();
  render(
    <Provider>
      <OGDialog open onOpenChange={onOpenChange}>
        <OGDialogContent>
          <Button>In the dialog</Button>
        </OGDialogContent>
      </OGDialog>
      <Trigger showDelay={0} />
      <Toaster />
    </Provider>,
  );
  request({ id: 'upload', message: 'Uploading', status: 'loading' });
  request({ message: 'Too large', status: 'error', duration: Infinity });
  request({ id: 'upload', message: 'Upload failed', status: 'error', duration: Infinity });
  fireEvent.keyDown(screen.getByText('In the dialog'), { key: 'Escape' });

  expect(onOpenChange).toHaveBeenCalledWith(false);
  expect(screen.queryByText('Upload failed')).not.toBeInTheDocument();
  expect(screen.getByText('Too large')).toBeInTheDocument();
});

describe('Repeated and updated toasts', () => {
  test('shows a repeated message once and restarts its time', () => {
    setup();
    request({ message: 'Saved', duration: 3000 });
    advance(2000);
    request({ message: 'Saved', duration: 3000 });
    expect(messages()).toEqual(['Saved']);

    advance(2900);
    expect(messages()).toEqual(['Saved']);
    advance(200);
    expect(messages()).toEqual([]);
  });

  test('runs out again once the caller that wanted it to stay lets go', () => {
    setup();
    const dismiss = request({ message: 'Too large', status: 'error', duration: Infinity });
    request({ message: 'Too large', status: 'error', duration: 3000 });
    advance(10000);
    expect(messages()).toEqual(['Too large']);

    act(() => dismiss?.());
    expect(messages()).toEqual(['Too large']);
    advance(3100);
    expect(messages()).toEqual([]);
  });

  test('keeps a shared message up until every caller has dismissed it', () => {
    setup();
    const first = request({ message: 'Still uploading', duration: 10000 });
    const second = request({ message: 'Still uploading', duration: 10000 });
    act(() => second?.());
    expect(messages()).toEqual(['Still uploading']);
    act(() => first?.());
    expect(messages()).toEqual([]);
  });

  test('turns a loading toast into its result, even while it is held', () => {
    setup();
    request({ id: 'copy', message: 'Duplicating', status: 'loading' });
    advance(60000);
    fireEvent.pointerMove(card('Duplicating'));
    request({ id: 'copy', message: 'Duplicated', status: 'success', duration: 3000 });
    expect(messages()).toEqual(['Duplicated']);

    fireEvent.pointerLeave(screen.getByRole('region'));
    advance(3100);
    expect(messages()).toEqual([]);
  });

  test('keeps one job loading when another with the same message finishes', () => {
    setup();
    request({ id: 'a', message: 'Duplicating', status: 'loading' });
    request({ id: 'b', message: 'Duplicating', status: 'loading' });
    expect(messages()).toEqual(['Duplicating']);

    request({ id: 'b', message: 'Duplicated', status: 'success' });
    expect(messages()).toEqual(['Duplicating', 'Duplicated']);
    request({ id: 'a', message: 'Duplicated', status: 'success' });
    expect(messages()).toEqual(['Duplicated']);
  });

  test('drops a slower request once another caller has updated it', () => {
    render(
      <Provider>
        <Trigger showDelay={500} />
        <Toaster />
      </Provider>,
    );
    const slow = show;
    render(<Trigger showDelay={0} />);
    act(() => void slow({ id: 'copy', message: 'Duplicating', status: 'loading' }));
    act(() => void show({ id: 'copy', message: 'Duplicated', status: 'success' }));
    advance(10000);
    expect(screen.queryByText('Duplicating')).not.toBeInTheDocument();
  });

  test('never shows a toast dismissed before it appeared', () => {
    setup(100);
    const dismiss = request({ message: 'Still uploading' });
    advance(50);
    act(() => dismiss?.());
    advance(1000);
    expect(messages()).toEqual([]);
  });
});

describe('Announcements', () => {
  test('reads errors assertively and the rest politely, from regions that were already there', () => {
    setup();
    const polite = region('polite');
    const assertive = region('assertive');
    request({ message: 'Memory created', status: 'success' });
    request({ message: 'Could not save', status: 'error' });
    advance(300);

    expect(polite).toHaveTextContent(/^com_ui_notification Memory created$/);
    expect(assertive).toHaveTextContent(/^com_ui_notification Could not save$/);
  });

  test('does not read a dismissed message after two cards merge', () => {
    setup();
    request({ id: 'a', message: 'Loading' });
    request({ id: 'b', message: 'Done' });
    request({ id: 'a', message: 'Done', duration: Infinity });
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_close' }));
    advance(300);
    expect(region('polite')).toBeEmptyDOMElement();
  });

  test('reads a repeated and an updated toast again', () => {
    setup();
    request({ id: 'memory', message: 'Memory deleted' });
    advance(300);
    expect(region('polite')).toHaveTextContent('Memory deleted');
    advance(1000);
    expect(region('polite')).toBeEmptyDOMElement();

    request({ message: 'Memory deleted' });
    advance(300);
    expect(region('polite')).toHaveTextContent('Memory deleted');
    request({ id: 'memory', message: 'Memory restored' });
    advance(300);
    expect(region('polite')).toHaveTextContent('Memory restored');
  });
});

describe('Toast buttons', () => {
  const pressed = jest.fn();
  beforeEach(() => pressed.mockClear());

  test('runs the action once and closes the toast', () => {
    setup();
    request({ message: 'Archived', action: { label: 'Undo', onClick: pressed } });
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));

    expect(pressed).toHaveBeenCalledTimes(1);
    expect(cards()).toEqual([]);
  });

  test('closes when the mouse slips a little during the click', () => {
    setup();
    request({ message: 'Archived', action: { label: 'Undo', onClick: pressed } });
    const undo = screen.getByRole('button', { name: 'Undo' });
    /** jsdom has neither pointer capture nor pointer coordinates. */
    Object.assign(undo, {
      setPointerCapture: () => undefined,
      hasPointerCapture: () => false,
    });
    const pointer = (type: string, clientX: number) =>
      fireEvent(undo, new MouseEvent(type, { bubbles: true, cancelable: true, clientX }));
    pointer('pointerdown', 0);
    pointer('pointermove', 5);
    pointer('pointerup', 5);
    fireEvent.click(undo);

    expect(pressed).toHaveBeenCalledTimes(1);
    expect(cards()).toEqual([]);
  });

  test('keeps an action for every chat, even when both toasts say the same', () => {
    setup();
    const undone: string[] = [];
    for (const chat of ['first', 'second']) {
      request({
        message: 'Archived',
        action: { label: 'Undo', onClick: () => undone.push(chat) },
      });
    }
    screen.getAllByRole('button', { name: 'Undo' }).forEach((button) => fireEvent.click(button));

    expect(undone.sort()).toEqual(['first', 'second']);
  });

  test('stays longer with a button, so there is time to press it', () => {
    setup();
    request({ message: 'Archived', action: { label: 'Undo', onClick: pressed } });
    advance(9000);
    expect(cards()).toHaveLength(1);
    advance(1100);
    expect(cards()).toEqual([]);
  });

  test('leaves an error up twice as long as a confirmation', () => {
    setup();
    request({ message: 'Archived', status: 'success' });
    request({ message: 'Not renamed', status: 'error' });
    advance(3200);
    expect(cards()).toHaveLength(1);
    expect(cards()[0]).toHaveTextContent('Not renamed');
    advance(3000);
    expect(cards()).toEqual([]);
  });

  test('closes without running anything on Escape', () => {
    setup();
    request({
      message: 'Uploading',
      status: 'loading',
      cancel: { label: 'Cancel', onClick: pressed },
    });
    fireEvent.keyDown(document.body, { key: 'Escape' });

    expect(cards()).toEqual([]);
    expect(pressed).not.toHaveBeenCalled();
  });

  test('gives focus back when the pressed button goes away with an update', () => {
    setup();
    act(() => screen.getByText('Composer').focus());
    request({ id: 'up', message: 'Uploading', status: 'loading', cancel: { label: 'Cancel' } });
    act(() => screen.getByRole('button', { name: 'Cancel' }).focus());
    request({ id: 'up', message: 'Uploaded', status: 'success' });

    expect(screen.getByText('Composer')).toHaveFocus();
  });

  test('gives focus back when a button is pressed while another toast stays, which then closes', () => {
    setup();
    act(() => screen.getByText('Composer').focus());
    request({ message: 'Saved' });
    request({ message: 'Archived', action: { label: 'Undo' } });
    act(() => screen.getByRole('button', { name: 'Undo' }).focus());
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));

    expect(screen.getByText('Composer')).toHaveFocus();
    advance(10000);
    expect(messages()).toEqual([]);
  });

  test('reads out the description and what the buttons offer', () => {
    setup();
    request({ message: 'Archived', description: 'It is in Settings.', action: { label: 'Undo' } });
    advance(300);
    expect(region('polite')).toHaveTextContent('Archived It is in Settings. Undo');
  });
});
