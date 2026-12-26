import React, { useState } from 'react';
import * as Ariakit from '@ariakit/react';
import userEvent from '@testing-library/user-event';
import { act, render, screen, waitFor } from '@testing-library/react';
import type * as t from '~/common';
import { OGDialog, OGDialogTitle, OGDialogContent } from './OriginalDialog';
import useHeldEscape from '~/hooks/useHeldEscape';
import DropdownPopup from './DropdownPopup';

/** `user-event` resolves its own copy of `@testing-library/dom`, so Ariakit's animation-frame
 *  updates would land outside `act` without this wrapper. */
const press = (user: ReturnType<typeof userEvent.setup>, keys: string) =>
  act(async () => {
    await user.keyboard(keys);
  });
const click = (user: ReturnType<typeof userEvent.setup>, element: HTMLElement) =>
  act(async () => {
    await user.click(element);
  });

type ExampleProps = { items: t.MenuItemProps[]; portal?: boolean; modal?: boolean };

/** The menu renders in place by default. */
function Example({ items, portal, modal }: ExampleProps) {
  const [dialog, setDialog] = useState(true);
  const [menu, setMenu] = useState(false);
  return (
    <OGDialog open={dialog} onOpenChange={setDialog}>
      <OGDialogContent>
        <OGDialogTitle>Edit</OGDialogTitle>
        <DropdownPopup
          menuId="dialog-menu"
          portal={portal}
          modal={modal}
          unmountOnHide={true}
          isOpen={menu}
          setIsOpen={setMenu}
          trigger={<Ariakit.MenuButton>Insert</Ariakit.MenuButton>}
          items={items}
        />
      </OGDialogContent>
    </OGDialog>
  );
}

const items: t.MenuItemProps[] = [
  { label: 'Repository', onClick: jest.fn() },
  { label: 'Branch', onClick: jest.fn() },
];

describe('DropdownPopup inside a dialog', () => {
  /** Ariakit restores focus only to an element it considers visible, which it reads from
   *  `getClientRects`; jsdom has no layout and returns none. */
  beforeEach(() => {
    jest
      .spyOn(HTMLElement.prototype, 'getClientRects')
      .mockImplementation(() => [new DOMRect(0, 0, 10, 10)] as unknown as DOMRectList);
  });

  it('closes the menu on the first Escape and the dialog on the second', async () => {
    const user = userEvent.setup();
    render(<Example items={items} />);
    const trigger = screen.getByRole('button', { name: 'Insert' });
    await click(user, trigger);
    const menu = await screen.findByRole('menu');
    await waitFor(() => expect(menu).toContainElement(document.activeElement as HTMLElement));

    await press(user, '{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    await press(user, '{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('closes a menu opened from the keyboard and leaves its trigger focused', async () => {
    const user = userEvent.setup();
    render(<Example items={items} />);
    const trigger = screen.getByRole('button', { name: 'Insert' });
    act(() => trigger.focus());
    await press(user, '{Enter}');
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Repository' })).toHaveFocus());

    await press(user, '{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  /** A menu that leaves the dialog's DOM is taken back by its focus trap and hidden from screen
   *  readers, so a portaled or modal one has to land inside the dialog. */
  it.each([
    ['portaled', { portal: true }],
    ['modal', { modal: true }],
  ])('gives the keyboard the rows of a %s menu', async (_name, props) => {
    const user = userEvent.setup();
    render(<Example items={items} {...props} />);
    const trigger = screen.getByRole('button', { name: 'Insert' });
    const row = (name: string) => screen.getByRole('menuitem', { name });
    act(() => trigger.focus());

    await press(user, '{Enter}');
    await waitFor(() => expect(row('Repository')).toHaveFocus());
    expect(screen.getByRole('dialog')).toContainElement(screen.getByRole('menu'));
    await press(user, '{ArrowDown}');
    await waitFor(() => expect(row('Branch')).toHaveFocus());
    await press(user, '{Home}');
    await waitFor(() => expect(row('Repository')).toHaveFocus());
    await press(user, 'b');
    await waitFor(() => expect(row('Branch')).toHaveFocus());

    await press(user, '{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveFocus());

    await press(user, '{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('keeps the submenu of a portaled menu inside the dialog', async () => {
    const onClick = jest.fn();
    const user = userEvent.setup();
    render(<Example portal items={[{ label: 'More', subItems: [{ label: 'Tag', onClick }] }]} />);
    act(() => screen.getByRole('button', { name: 'Insert' }).focus());

    await press(user, '{Enter}');
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'More' })).toHaveFocus());
    await press(user, '{ArrowRight}');
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Tag' })).toHaveFocus());
    expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement);
    await press(user, '{Enter}');

    expect(onClick).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('lets a plain Ariakit menu close on the held Escape through useHeldEscape', async () => {
    function Plain() {
      const menu = Ariakit.useMenuStore();
      useHeldEscape(menu);
      return (
        <OGDialog defaultOpen={true}>
          <OGDialogContent>
            <OGDialogTitle>Edit</OGDialogTitle>
            <Ariakit.MenuProvider store={menu}>
              <Ariakit.MenuButton>Insert</Ariakit.MenuButton>
              <Ariakit.Menu portal={false} unmountOnHide={true}>
                <Ariakit.MenuItem>Repository</Ariakit.MenuItem>
              </Ariakit.Menu>
            </Ariakit.MenuProvider>
          </OGDialogContent>
        </OGDialog>
      );
    }
    const user = userEvent.setup();
    render(<Plain />);
    await click(user, screen.getByRole('button', { name: 'Insert' }));
    const menu = await screen.findByRole('menu');
    await waitFor(() => expect(menu).toContainElement(document.activeElement as HTMLElement));

    await press(user, '{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Insert' })).toHaveFocus());

    await press(user, '{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });
});
