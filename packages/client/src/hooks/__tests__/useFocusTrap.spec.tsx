import React, { useRef, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import userEvent from '@testing-library/user-event';
import { act, render, screen, waitFor } from '@testing-library/react';
import DropdownPopup from '~/components/DropdownPopup';
import useFocusTrap from '../useFocusTrap';

type User = ReturnType<typeof userEvent.setup>;

/** `user-event` resolves its own copy of `@testing-library/dom`, so Ariakit's animation-frame
 *  updates would land outside `act` without this wrapper. */
const press = (user: User, keys: string) =>
  act(async () => {
    await user.keyboard(keys);
  });

/** Ariakit's deferred Escape hide waits two animation frames; this outlasts several. */
const flushAnimationFrames = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });

/** A menu rendered inside the trap rather than portaled out of it, as a dialog layer renders
 *  the session sheet's workspace menus. */
function Attach() {
  const [open, setOpen] = useState(false);
  return (
    <DropdownPopup
      menuId="attach-menu"
      portal={false}
      unmountOnHide={true}
      isOpen={open}
      setIsOpen={setOpen}
      trigger={<Ariakit.MenuButton>Attach workspace</Ariakit.MenuButton>}
      items={[{ label: 'Attach shared', onClick: jest.fn() }]}
    />
  );
}

/** An expanded disclosure, such as a session row showing its details, declares no popup. */
function Details() {
  const [open, setOpen] = useState(true);
  return (
    <button type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
      Details
    </button>
  );
}

function Sheet({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref, true, onClose);
  return (
    <div ref={ref} role="dialog" aria-modal="true" aria-label="Session">
      <button type="button">Close</button>
      <Attach />
      <Details />
    </div>
  );
}

describe('useFocusTrap', () => {
  /** Ariakit restores focus only to an element it considers visible, which it reads from
   *  `getClientRects`; jsdom has no layout and returns none. */
  beforeEach(() => {
    jest
      .spyOn(HTMLElement.prototype, 'getClientRects')
      .mockImplementation(() => [new DOMRect(0, 0, 10, 10)] as unknown as DOMRectList);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('leaves Escape in a menu inside the trap to the menu, then closes on the next one', async () => {
    const user = userEvent.setup();
    const onClose = jest.fn();
    render(<Sheet onClose={onClose} />);
    const trigger = screen.getByRole('button', { name: 'Attach workspace' });
    act(() => trigger.focus());
    await press(user, '{ArrowDown}');
    await waitFor(() =>
      expect(screen.getByRole('menuitem', { name: 'Attach shared' })).toHaveFocus(),
    );
    await flushAnimationFrames();

    await press(user, '{Escape}');
    await flushAnimationFrames();

    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    await press(user, '{Escape}');

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on Escape from an expanded disclosure, which opens no popup', async () => {
    const user = userEvent.setup();
    const onClose = jest.fn();
    render(<Sheet onClose={onClose} />);
    act(() => screen.getByRole('button', { name: 'Details' }).focus());

    await press(user, '{Escape}');

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on Escape from a plain control', async () => {
    const user = userEvent.setup();
    const onClose = jest.fn();
    render(<Sheet onClose={onClose} />);
    act(() => screen.getByRole('button', { name: 'Close' }).focus());

    await press(user, '{Escape}');

    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
