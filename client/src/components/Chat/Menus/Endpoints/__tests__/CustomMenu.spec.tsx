import React from 'react';
import userEvent from '@testing-library/user-event';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CustomMenu, CustomMenuItem } from '../CustomMenu';

jest.mock('~/utils', () => ({ cn: (...values: unknown[]) => values.filter(Boolean).join(' ') }));

const labels = { trigger: 'Choices', model: 'Model' };

it.each(['pointer', 'keyboard'])('reports menu opening by %s and closing', async (interaction) => {
  const onOpenChange = jest.fn();
  render(
    <CustomMenu trigger={<button>{labels.trigger}</button>} onOpenChange={onOpenChange}>
      <CustomMenuItem>{labels.model}</CustomMenuItem>
    </CustomMenu>,
  );
  expect(onOpenChange).not.toHaveBeenCalled();
  const trigger = screen.getByRole('button', { name: 'Choices' });
  if (interaction === 'keyboard') {
    trigger.focus();
    await userEvent.keyboard('{Enter}');
  } else {
    await userEvent.click(trigger);
  }
  const menu = await screen.findByRole('menu');
  expect(onOpenChange).toHaveBeenLastCalledWith(true);
  fireEvent.keyDown(menu, { key: 'Escape', code: 'Escape' });
  await waitFor(() => expect(onOpenChange).toHaveBeenLastCalledWith(false));
});

describe('popoverClassName', () => {
  const open = async (popoverClassName?: string) => {
    render(
      <CustomMenu trigger={<button>{labels.trigger}</button>} popoverClassName={popoverClassName}>
        <CustomMenu label="Provider">
          <CustomMenuItem>{labels.model}</CustomMenuItem>
        </CustomMenu>
      </CustomMenu>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Choices' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Provider' }));
    await screen.findByRole('menuitem', { name: 'Model' });
    return screen.getAllByRole('menu');
  };

  /** One opt-in on the root has to reach the list that opens from it as well, or the
   *  two panels of one selector would be drawn with different edges. */
  it('reaches the menu and the submenu opened from it', async () => {
    const menus = await open('border-border-medium');

    expect(menus).toHaveLength(2);
    for (const menu of menus) {
      expect(menu).toHaveClass('border-border-medium');
    }
  });

  it('adds nothing when no class is given', async () => {
    const menus = await open();

    expect(menus).toHaveLength(2);
    for (const menu of menus) {
      expect(menu).toHaveClass('border-border-menu');
      expect(menu).not.toHaveClass('border-border-medium');
    }
  });
});

it.each([
  { name: 'with an explicit input id', input: <input id="provider-search" placeholder=" " /> },
  { name: 'with an auto-generated input id', input: <input placeholder=" " /> },
])(
  'programmatically associates comboboxLabel with the searchable combobox input ($name)',
  async ({ input }) => {
    render(
      <CustomMenu
        trigger={<button>{labels.trigger}</button>}
        combobox={input}
        comboboxLabel="Search models..."
        onSearch={jest.fn()}
      >
        <CustomMenuItem>{labels.model}</CustomMenuItem>
      </CustomMenu>,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Choices' }));

    const search = await screen.findByLabelText('Search models...', { selector: 'input' });
    expect(search).toBe(screen.getByRole('combobox', { name: 'Search models...' }));

    await userEvent.type(search, 'gpt');
    expect(search).toHaveValue('gpt');
    expect(screen.getByRole('combobox', { name: 'Search models...' })).toBe(search);
  },
);

/** An option can neither expand nor open a submenu, so a list whose rows do is a tree. */
it('exposes rows that open a submenu as expandable tree items', async () => {
  render(
    <CustomMenu
      trigger={<button>{labels.trigger}</button>}
      onSearch={jest.fn()}
      listRole="tree"
      combobox={<input />}
    >
      <CustomMenu label="Provider" onSearch={jest.fn()} combobox={<input />}>
        <CustomMenuItem>{labels.model}</CustomMenuItem>
      </CustomMenu>
    </CustomMenu>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Choices' }));

  const row = await screen.findByRole('treeitem', { name: 'Provider' });
  expect(row).toHaveAttribute('aria-expanded', 'false');
  await userEvent.click(row);

  expect(await screen.findByRole('option', { name: 'Model' })).toBeInTheDocument();
  expect(row).toHaveAttribute('aria-expanded', 'true');
});
