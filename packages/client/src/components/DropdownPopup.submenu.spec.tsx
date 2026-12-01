import React, { useState } from 'react';
import * as Ariakit from '@ariakit/react';
import userEvent from '@testing-library/user-event';
import { act, render, screen, waitFor } from '@testing-library/react';
import type * as t from '~/common';
import { OGDialog, OGDialogTitle, OGDialogContent } from './OriginalDialog';
import DropdownPopup from './DropdownPopup';

/** `user-event` resolves its own copy of `@testing-library/dom`, so Ariakit's animation-frame
 *  updates would land outside `act` without this wrapper. */
const press = (user: ReturnType<typeof userEvent.setup>, keys: string) =>
  act(async () => {
    await user.keyboard(keys);
  });

const pick = jest.fn();
const items: t.MenuItemProps[] = [
  { label: 'Rename', onClick: jest.fn() },
  {
    label: 'Move',
    subItems: [
      { label: 'Alpha', onClick: pick },
      { label: 'Beta', onClick: jest.fn() },
    ],
  },
];

function Menu({ portal }: { portal: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <DropdownPopup
      menuId="move-menu"
      portal={portal}
      isOpen={open}
      setIsOpen={setOpen}
      trigger={<Ariakit.MenuButton>Options</Ariakit.MenuButton>}
      items={items}
    />
  );
}

function InDialog() {
  const [open, setOpen] = useState(true);
  return (
    <OGDialog open={open} onOpenChange={setOpen}>
      <OGDialogContent>
        <OGDialogTitle>Edit</OGDialogTitle>
        <Menu portal={false} />
      </OGDialogContent>
    </OGDialog>
  );
}

/** Opens the menu from its trigger with the keyboard and moves focus into the submenu. */
const openSubmenu = async (user: ReturnType<typeof userEvent.setup>) => {
  const trigger = screen.getByRole('button', { name: 'Options' });
  act(() => trigger.focus());
  await press(user, '{Enter}');
  await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Rename' })).toHaveFocus());
  await press(user, '{ArrowDown}');
  await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Move' })).toHaveFocus());
  await press(user, '{ArrowRight}');
  return trigger;
};

describe('DropdownPopup submenu', () => {
  /** Ariakit restores focus only to an element it considers visible, which it reads from
   *  `getClientRects`; jsdom has no layout and returns none. */
  beforeEach(() => {
    pick.mockClear();
    jest
      .spyOn(HTMLElement.prototype, 'getClientRects')
      .mockImplementation(() => [new DOMRect(0, 0, 10, 10)] as unknown as DOMRectList);
  });

  describe('inside a dialog', () => {
    it('moves focus into the submenu on ArrowRight', async () => {
      const user = userEvent.setup();
      render(<InDialog />);
      await openSubmenu(user);

      await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Alpha' })).toHaveFocus());
      await press(user, '{ArrowDown}');
      await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Beta' })).toHaveFocus());
    });

    it('renders the submenu in the dialog, outside the parent menu that would clip it', async () => {
      const user = userEvent.setup();
      render(<InDialog />);
      await openSubmenu(user);

      const submenu = document.getElementById('move-menu-1');
      expect(screen.getByRole('dialog')).toContainElement(submenu);
      expect(document.getElementById('move-menu')).not.toContainElement(submenu);
    });

    it('closes the whole menu chain on Escape and leaves the dialog open', async () => {
      const user = userEvent.setup();
      render(<InDialog />);
      const trigger = await openSubmenu(user);
      await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Alpha' })).toHaveFocus());

      await press(user, '{Escape}');
      await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      await waitFor(() => expect(trigger).toHaveFocus());
      expect(trigger).toHaveAttribute('aria-expanded', 'false');

      await press(user, '{Escape}');
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    });

    it('picks a submenu item with Enter and closes the menus, not the dialog', async () => {
      const user = userEvent.setup();
      render(<InDialog />);
      await openSubmenu(user);
      await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Alpha' })).toHaveFocus());

      await press(user, '{Enter}');
      expect(pick).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
      expect(screen.getByRole('dialog')).toBeInTheDocument();
    });
  });

  it('keeps an open menu mounted when a submenu appears in its items', async () => {
    const plain: t.MenuItemProps[] = [{ label: 'Rename', onClick: jest.fn() }];
    function Growing({ entries }: { entries: t.MenuItemProps[] }) {
      const [open, setOpen] = useState(true);
      return (
        <DropdownPopup
          menuId="growing-menu"
          isOpen={open}
          setIsOpen={setOpen}
          trigger={<Ariakit.MenuButton>Options</Ariakit.MenuButton>}
          items={entries}
        />
      );
    }
    const { rerender } = render(<Growing entries={plain} />);
    const rename = await screen.findByRole('menuitem', { name: 'Rename' });

    rerender(<Growing entries={[...plain, items[1]]} />);
    expect(await screen.findByRole('menuitem', { name: 'Move' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Rename' })).toBe(rename);
  });

  it("keeps a portaled menu's submenu in that menu's portal", async () => {
    const user = userEvent.setup();
    render(<Menu portal={true} />);
    await openSubmenu(user);

    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Alpha' })).toHaveFocus());
    const portal = document.getElementById('portal/move-menu');
    expect(portal).toContainElement(document.getElementById('move-menu-1'));
  });
});
