import { useState } from 'react';
import { createStore, Provider } from 'jotai';
import { Dialog, DialogPanel } from '@headlessui/react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { OGDialog, OGDialogContent, OGDialogTitle, SecretInput } from '@librechat/client';
import type { ReactNode } from 'react';
import { useAway } from '../focus';

function Artifact() {
  return useAway() ? <div /> : <iframe title="Artifact" tabIndex={0} />;
}

function Question({
  name,
  onClose,
  children,
}: {
  name: string;
  onClose: () => void;
  children?: ReactNode;
}) {
  return (
    <OGDialog open onOpenChange={onClose}>
      <OGDialogContent aria-describedby={undefined}>
        <OGDialogTitle>{name}</OGDialogTitle>
        <input aria-label={`${name} text`} />
        {children}
      </OGDialogContent>
    </OGDialog>
  );
}

const press = (name: string) =>
  fireEvent.keyDown(screen.getByLabelText(`${name} text`), { key: 'Escape' });
const release = (name: string, key = 'Escape') =>
  fireEvent.keyUp(screen.getByLabelText(`${name} text`), { key });
const wait = (ms: number) => act(() => jest.advanceTimersByTimeAsync(ms));
const artifact = () => screen.queryByTitle('Artifact');
const stop = (event: Event) => event.stopPropagation();
/** As in a browser, where the focus of a frame is no `focusin` for the page around it. */
const focusArtifact = () => {
  window.addEventListener('focusin', stop, true);
  window.addEventListener('focusout', stop, true);
  act(() => artifact()?.focus());
  window.removeEventListener('focusin', stop, true);
  window.removeEventListener('focusout', stop, true);
  expect(artifact()).toHaveFocus();
};

beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
});

describe('a field for a secret', () => {
  function Fields({ isOpen, isVisible = true }: { isOpen: boolean; isVisible?: boolean }) {
    const [value, setValue] = useState('');
    return (
      <>
        <Artifact />
        <input aria-label="Text" />
        {isOpen && (
          <div hidden={!isVisible}>
            <SecretInput
              aria-label="Key"
              value={value}
              onChange={({ target }) => setValue(target.value)}
            />
            <input aria-label="Password" type="password" />
          </div>
        )}
      </>
    );
  }

  it.each(['Key', 'Password'])('keeps the artifact away until it is gone: %s', async (name) => {
    const { rerender } = render(<Fields isOpen />);
    expect(artifact()).not.toBeNull();
    act(() => screen.getByLabelText(name).focus());
    expect(artifact()).toBeNull();

    act(() => screen.getByLabelText('Text').focus());
    await wait(1_000);
    expect(artifact()).toBeNull();

    rerender(<Fields isOpen={false} />);
    await wait(0);
    expect(artifact()).not.toBeNull();
  });

  it('counts also while its value is shown, and on its buttons', async () => {
    render(<Fields isOpen />);
    act(() => screen.getByLabelText('Key').focus());
    const show = screen.getByRole('button', { name: 'Show secret' });
    act(() => show.focus());
    fireEvent.click(show);
    expect(screen.getByLabelText('Key')).toHaveAttribute('type', 'text');
    await wait(1_000);
    expect(artifact()).toBeNull();
  });

  it('counts when it was shown before anyone went to it', () => {
    render(<Fields isOpen />);
    fireEvent.click(screen.getByRole('button', { name: 'Show secret' }));
    expect(artifact()).not.toBeNull();
    act(() => screen.getByLabelText('Key').focus());
    expect(artifact()).toBeNull();
  });

  it('counts when it had the focus before the artifact opened', () => {
    render(<input aria-label="Before" type="password" />);
    act(() => screen.getByLabelText('Before').focus());
    render(<Artifact />);
    expect(artifact()).toBeNull();
  });

  it('closes the artifacts of every store', () => {
    render(<Fields isOpen />);
    render(
      <Provider store={createStore()}>
        <Artifact />
      </Provider>,
    );
    expect(screen.getAllByTitle('Artifact')).toHaveLength(2);
    act(() => screen.getByLabelText('Key').focus());
    expect(artifact()).toBeNull();
  });

  it('is forgotten when no artifact was there while it went', () => {
    const first = render(<Fields isOpen />);
    act(() => screen.getByLabelText('Key').focus());
    first.unmount();
    let renders = 0;
    const Watched = () => {
      renders += useAway() ? 1 : 0;
      return null;
    };
    render(<Watched />);
    expect(renders).toBe(0);
  });

  it('leaves the artifact alone for any other field', async () => {
    render(<Fields isOpen />);
    act(() => screen.getByLabelText('Text').focus());
    await wait(1_000);
    expect(artifact()).not.toBeNull();
  });
});

describe('a dialog in front of an artifact', () => {
  /** Headless UI and Ariakit set `inert`, which jsdom does not turn into an attribute. */
  it('is known by `inert` around the artifact too', async () => {
    const page = (isCovered: boolean) => (
      <>
        <div {...(isCovered && { inert: '' })}>
          <Artifact />
        </div>
        <div role="dialog">
          <input aria-label="Text" />
        </div>
      </>
    );
    const { rerender } = render(page(false));
    const text = screen.getByLabelText('Text');
    act(() => text.focus());
    focusArtifact();
    await wait(50);
    expect(artifact()).toHaveFocus();

    rerender(page(true));
    act(() => text.focus());
    focusArtifact();
    await wait(50);
    expect(text).toHaveFocus();
  });

  it('gets the focus back when nothing has it, and closes the artifact only if that goes on', async () => {
    render(<Artifact />);
    render(<Question name="First" onClose={jest.fn()} />);
    const text = screen.getByLabelText('First text');
    act(() => text.focus());
    for (let time = 0; time < 5; time++) {
      act(() => text.blur());
      expect(document.body).toHaveFocus();
      await wait(600);
      expect(text).toHaveFocus();
    }
    expect(artifact()).not.toBeNull();
    for (let time = 0; time < 4; time++) {
      act(() => text.blur());
      await wait(50);
    }
    expect(artifact()).toBeNull();
    expect(text).toHaveFocus();
  });

  it('hides the loss of the focus from what listens for it', () => {
    const onBlur = jest.fn();
    render(<Artifact />);
    window.addEventListener('blur', onBlur, true);
    focusArtifact();
    fireEvent.blur(window);
    expect(onBlur).toHaveBeenCalledTimes(1);
    act(() => artifact()?.blur());
    onBlur.mockClear();

    render(<Question name="First" onClose={jest.fn()} />);
    focusArtifact();
    onBlur.mockClear();
    fireEvent.blur(window);
    expect(onBlur).not.toHaveBeenCalled();
    window.removeEventListener('blur', onBlur, true);
  });

  it('keeps an artifact waiting that comes after it', async () => {
    const { container } = render(<div />);
    const { unmount } = render(<Question name="First" onClose={jest.fn()} />);
    render(<Artifact />, { container });
    expect(artifact()).toBeNull();
    unmount();
    await wait(0);
    expect(artifact()).not.toBeNull();
  });

  it('shows an artifact that is in it', () => {
    render(
      <Question name="First" onClose={jest.fn()}>
        <Artifact />
      </Question>,
    );
    expect(artifact()).not.toBeNull();
  });

  it('is known from the start when it is one of Headless UI', async () => {
    const onClose = jest.fn();
    render(<Artifact />);
    render(
      <Dialog open onClose={onClose}>
        <DialogPanel>
          <input aria-label="Text" />
        </DialogPanel>
      </Dialog>,
    );
    await wait(50);
    const text = screen.getByLabelText('Text');
    act(() => text.focus());
    focusArtifact();
    fireEvent.blur(window);
    await wait(50);
    expect(text).toHaveFocus();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('gets the focus back, where it was', async () => {
    render(<Artifact />);
    render(<Question name="First" onClose={jest.fn()} />);
    const text = screen.getByLabelText('First text');
    act(() => text.focus());
    focusArtifact();
    await wait(50);
    expect(text).toHaveFocus();
    expect(artifact()).not.toBeNull();
  });

  it('closes the artifact after the third return, until the dialog is gone', async () => {
    render(<Artifact />);
    const { unmount } = render(<Question name="First" onClose={jest.fn()} />);
    const text = screen.getByLabelText('First text');
    act(() => text.focus());
    for (let time = 0; time < 3; time++) {
      expect(artifact()).not.toBeNull();
      focusArtifact();
      await wait(50);
    }
    expect(artifact()).toBeNull();
    expect(text).toHaveFocus();
    unmount();
    await wait(0);
    expect(artifact()).not.toBeNull();
  });

  it('is no reason to take the focus from an artifact that it is not in front of', async () => {
    render(<Artifact />);
    focusArtifact();
    await wait(1_000);
    expect(artifact()).toHaveFocus();
  });

  it('leaves an Escape alone when it never lost the focus', async () => {
    const onClose = jest.fn();
    render(<Artifact />);
    render(<Question name="First" onClose={onClose} />);
    await wait(600);
    release('First');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('leaves an Escape alone when the focus came back long ago', async () => {
    const onClose = jest.fn();
    render(<Artifact />);
    render(<Question name="First" onClose={onClose} />);
    await wait(600);
    focusArtifact();
    await wait(1_100);
    release('First');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('takes an Escape that was pressed before the focus came back', async () => {
    const onClose = jest.fn();
    render(<Artifact />);
    render(<Question name="First" onClose={onClose} />);
    await wait(600);
    focusArtifact();
    await wait(50);
    release('First', 'Enter');
    expect(onClose).not.toHaveBeenCalled();
    release('First');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('takes a whole Escape once', async () => {
    const onClose = jest.fn();
    render(<Artifact />);
    render(<Question name="First" onClose={onClose} />);
    await wait(600);
    focusArtifact();
    await wait(50);
    press('First');
    release('First');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('leaves out the release of a key that was down before the dialog came', async () => {
    const onClose = jest.fn();
    render(<Artifact />);
    render(<Question name="First" onClose={onClose} />);
    focusArtifact();
    await wait(200);
    release('First');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes only the dialog in front', async () => {
    const onFirst = jest.fn();
    const onSecond = jest.fn();
    render(<Artifact />);
    render(<Question name="First" onClose={onFirst} />);
    render(<Question name="Second" onClose={onSecond} />);
    await wait(600);
    focusArtifact();
    await wait(50);
    release('Second');
    expect(onSecond).toHaveBeenCalledTimes(1);
    expect(onFirst).not.toHaveBeenCalled();
  });
});
