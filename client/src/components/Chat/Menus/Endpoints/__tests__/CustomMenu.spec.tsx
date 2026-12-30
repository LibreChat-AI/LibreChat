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
  { name: 'with an explicit input id', input: <input id="provider-search" /> },
  { name: 'with an auto-generated input id', input: <input /> },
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
    expect(screen.getByPlaceholderText('Search models...')).toBe(search);
    expect(screen.getByRole('combobox', { name: 'Search models...' })).toBe(search);
  },
);

/** Ariakit takes the keys that open a menu from the side it is placed on, so only a list
 *  placed under its button opens on ArrowDown. */
it('opens the searchable list downward from its button', async () => {
  render(
    <CustomMenu trigger={<button>{labels.trigger}</button>} onSearch={jest.fn()}>
      <CustomMenuItem>{labels.model}</CustomMenuItem>
    </CustomMenu>,
  );

  screen.getByRole('button', { name: 'Choices' }).focus();
  await userEvent.keyboard('{ArrowDown}');

  expect(await screen.findByRole('option', { name: 'Model' })).toBeInTheDocument();
});

it.each([
  { name: 'a searchable submenu', dir: 'ltr', searchable: true, into: 'Right', back: 'Left' },
  {
    name: 'a searchable submenu, right to left',
    dir: 'rtl',
    searchable: true,
    into: 'Left',
    back: 'Right',
  },
  { name: 'a plain submenu', dir: 'ltr', searchable: false, into: 'Right', back: 'Left' },
])(
  'closes $name with the arrow pointing back to its row',
  async ({ dir, searchable, into, back }) => {
    document.documentElement.dir = dir;
    render(
      <CustomMenu trigger={<button>{labels.trigger}</button>} onSearch={jest.fn()} listRole="tree">
        <CustomMenu label="Provider" onSearch={searchable ? jest.fn() : undefined}>
          <CustomMenuItem>{labels.model}</CustomMenuItem>
        </CustomMenu>
      </CustomMenu>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Choices' }));
    const row = await screen.findByRole('treeitem', { name: 'Provider' });

    await userEvent.keyboard('{ArrowDown}');
    await userEvent.keyboard(`{Arrow${into}}`);
    await waitFor(() => expect(row).toHaveAttribute('aria-expanded', 'true'));
    await userEvent.keyboard(`{Arrow${back}}`);

    await waitFor(() => expect(row).toHaveAttribute('aria-expanded', 'false'));
    /** Keyboard navigation carries on from the row the submenu belongs to. */
    await waitFor(() => expect(screen.getAllByRole('combobox')).toHaveLength(1));
    const search = screen.getByRole('combobox');
    await waitFor(() => expect(search).toHaveFocus());
    expect(search).toHaveAttribute('aria-activedescendant', row.id);
    document.documentElement.dir = '';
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

/** A real click lets Ariakit's batched store updates run before React renders again, which
 *  `act` never does, so this one clicks outside it. */
it('closes the searchable list from its own button', async () => {
  const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const act = env.IS_REACT_ACT_ENVIRONMENT;
  render(
    <CustomMenu trigger={<button type="button">{labels.trigger}</button>} onSearch={jest.fn()}>
      <CustomMenuItem>{labels.model}</CustomMenuItem>
    </CustomMenu>,
  );
  const trigger = screen.getByRole('button', { name: 'Choices' });
  env.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    trigger.click();
    await waitFor(() => expect(trigger).toHaveAttribute('aria-expanded', 'true'));
    await screen.findByRole('option', { name: 'Model' });
    trigger.click();
    await waitFor(() => expect(trigger).toHaveAttribute('aria-expanded', 'false'));
  } finally {
    env.IS_REACT_ACT_ENVIRONMENT = act;
  }
});
