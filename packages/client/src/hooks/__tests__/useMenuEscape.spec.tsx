import React, { useState } from 'react';
import * as Ariakit from '@ariakit/react';
import userEvent from '@testing-library/user-event';
import { act, render, screen, waitFor } from '@testing-library/react';
import type * as t from '~/common';
import DropdownPopup from '~/components/DropdownPopup';
import useMenuEscape from '../useMenuEscape';

type User = ReturnType<typeof userEvent.setup>;
type HideOnEscape = Ariakit.MenuProps['hideOnEscape'];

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

function Submenu() {
  const submenu = Ariakit.useMenuStore();
  const handleEscape = useMenuEscape(submenu);
  return (
    <Ariakit.MenuProvider store={submenu}>
      <Ariakit.MenuItem render={<Ariakit.MenuButton />}>Move</Ariakit.MenuItem>
      <Ariakit.Menu portal={true} unmountOnHide={true} hideOnEscape={handleEscape}>
        <Ariakit.MenuItem>Alpha</Ariakit.MenuItem>
        <Ariakit.MenuItem>Beta</Ariakit.MenuItem>
      </Ariakit.Menu>
    </Ariakit.MenuProvider>
  );
}

/** A menu built on Ariakit directly, as the app's own menus outside `DropdownPopup` are. */
function DirectMenu({ hideOnEscape }: { hideOnEscape?: HideOnEscape }) {
  const menu = Ariakit.useMenuStore();
  const handleEscape = useMenuEscape(menu, hideOnEscape);
  return (
    <Ariakit.MenuProvider store={menu}>
      <Ariakit.MenuButton>Options</Ariakit.MenuButton>
      <Ariakit.Menu portal={true} unmountOnHide={true} hideOnEscape={handleEscape}>
        <Ariakit.MenuItem>Rename</Ariakit.MenuItem>
        <Submenu />
      </Ariakit.Menu>
    </Ariakit.MenuProvider>
  );
}

const items: t.MenuItemProps[] = [
  { label: 'Rename', onClick: jest.fn() },
  { label: 'Move', subItems: [{ label: 'Alpha', onClick: jest.fn() }] },
];

function Dropdown() {
  const [open, setOpen] = useState(false);
  return (
    <DropdownPopup
      menuId="options-menu"
      portal={true}
      unmountOnHide={true}
      isOpen={open}
      setIsOpen={setOpen}
      trigger={<Ariakit.MenuButton>Options</Ariakit.MenuButton>}
      items={items}
    />
  );
}

/** Opens the menu from its focused trigger and waits until the first item holds focus. */
const openFromKeyboard = async (user: User, trigger: HTMLElement) => {
  act(() => trigger.focus());
  await press(user, '{Enter}');
  await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Rename' })).toHaveFocus());
  await flushAnimationFrames();
};

/**
 * Escape, then reopen from the keyboard before the next animation frame, the window in which
 * Ariakit's deferred Escape hide used to land. Frames are held until the reopen so the timing
 * does not depend on how many timer turns `user-event` takes between the two keys.
 */
const escapeAndReopen = async (user: User, trigger: HTMLElement) => {
  const frames: FrameRequestCallback[] = [];
  const requestFrame = window.requestAnimationFrame;
  window.requestAnimationFrame = (callback) => frames.push(callback);
  try {
    await press(user, '{Escape}');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    act(() => trigger.focus());
    await press(user, '{Enter}');
  } finally {
    window.requestAnimationFrame = requestFrame;
  }
  act(() => frames.forEach((callback) => callback(performance.now())));
  await flushAnimationFrames();
};

describe('useMenuEscape', () => {
  /** Ariakit restores focus only to an element it considers visible, which it reads from
   *  `getClientRects`; jsdom has no layout and returns none. */
  beforeEach(() => {
    jest
      .spyOn(HTMLElement.prototype, 'getClientRects')
      .mockImplementation(() => [new DOMRect(0, 0, 10, 10)] as unknown as DOMRectList);
  });

  describe.each([
    ['an Ariakit menu', () => <DirectMenu />],
    ['DropdownPopup', () => <Dropdown />],
  ])('%s', (_name, renderMenu) => {
    it('stays open when reopened from the keyboard right after Escape', async () => {
      const user = userEvent.setup();
      render(renderMenu());
      const trigger = screen.getByRole('button', { name: 'Options' });
      await openFromKeyboard(user, trigger);

      await escapeAndReopen(user, trigger);

      expect(trigger).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getByRole('menuitem', { name: 'Rename' })).toHaveFocus();
    });

    it('closes the whole menu tree on Escape from a submenu, then reopens from the keyboard', async () => {
      const user = userEvent.setup();
      render(renderMenu());
      const trigger = screen.getByRole('button', { name: 'Options' });
      await openFromKeyboard(user, trigger);
      await press(user, '{ArrowDown}');
      await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Move' })).toHaveFocus());
      await press(user, '{ArrowRight}');
      await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Alpha' })).toHaveFocus());
      await flushAnimationFrames();

      await escapeAndReopen(user, trigger);

      expect(trigger).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getAllByRole('menu')).toHaveLength(1);
      expect(screen.getByRole('menuitem', { name: 'Rename' })).toHaveFocus();
    });
  });

  it('leaves the menu open when hideOnEscape declines the key', async () => {
    const user = userEvent.setup();
    const hideOnEscape = jest.fn(() => false);
    render(<DirectMenu hideOnEscape={hideOnEscape} />);
    const trigger = screen.getByRole('button', { name: 'Options' });
    await openFromKeyboard(user, trigger);

    await press(user, '{Escape}');
    await flushAnimationFrames();

    expect(hideOnEscape).toHaveBeenCalledTimes(1);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('menuitem', { name: 'Rename' })).toHaveFocus();
  });
});
