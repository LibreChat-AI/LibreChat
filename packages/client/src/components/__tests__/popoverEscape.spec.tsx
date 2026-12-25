import React, { useState } from 'react';
import * as Ariakit from '@ariakit/react';
import userEvent from '@testing-library/user-event';
import { act, render, screen, waitFor } from '@testing-library/react';
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from '../Collapsible';
import { OGDialog, OGDialogTitle, OGDialogContent } from '../OriginalDialog';
import { InputCombobox } from '../InputCombobox';
import ControlCombobox from '../ControlCombobox';
import DropdownPopup from '../DropdownPopup';
import MultiSelect from '../MultiSelect';
import Dropdown from '../Dropdown';

type User = ReturnType<typeof userEvent.setup>;

/** `user-event` resolves its own copy of `@testing-library/dom`, so Ariakit's animation-frame
 *  updates would land outside `act` without these wrappers. */
const press = (user: User, keys: string) =>
  act(async () => {
    await user.keyboard(keys);
  });
const click = (user: User, element: HTMLElement) =>
  act(async () => {
    await user.click(element);
  });

function InDialog({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(true);
  return (
    <OGDialog open={open} onOpenChange={setOpen}>
      <OGDialogContent>
        <OGDialogTitle>Edit</OGDialogTitle>
        {children}
      </OGDialogContent>
    </OGDialog>
  );
}

const options = [
  { value: 'alpha', label: 'Alpha' },
  { value: 'beta', label: 'Beta' },
];

function DropdownExample({ searchable = false }: { searchable?: boolean }) {
  const [value, setValue] = useState('alpha');
  return (
    <InDialog>
      <Dropdown
        value={value}
        onChange={setValue}
        options={options}
        ariaLabel="Model"
        searchable={searchable}
        searchPlaceholder="Search models"
      />
    </InDialog>
  );
}

/** Dialogs render the list in place or portal it into an element inside themselves (the agent
 *  pickers); a list portaled to the body sits outside the focus trap and is never used there. */
function ControlComboboxExample({ target }: { target: 'in place' | 'into the dialog' }) {
  const [value, setValue] = useState('alpha');
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  return (
    <InDialog>
      <ControlCombobox
        selectedValue={value}
        setValue={setValue}
        items={options}
        ariaLabel="Agent"
        searchPlaceholder="Search agents"
        isCollapsed={false}
        portal={target === 'into the dialog'}
        portalElement={host}
      />
      <div ref={setHost} />
    </InDialog>
  );
}

function InputComboboxExample() {
  const [value, setValue] = useState('');
  return (
    <InDialog>
      <InputCombobox
        label="Variable"
        placeholder="Pick a value"
        options={['Alpha', 'Beta']}
        value={value}
        onChange={setValue}
        onBlur={() => undefined}
      />
    </InDialog>
  );
}

function MultiSelectExample({ search = false }: { search?: boolean }) {
  const [values, setValues] = useState<string[]>([]);
  return (
    <InDialog>
      <MultiSelect
        label="Agents"
        items={['alpha', 'beta']}
        selectedValues={values}
        setSelectedValues={setValues}
        searchPlaceholder={search ? 'Filter agents' : undefined}
      />
    </InDialog>
  );
}

function MenuExample({ hideOnEscape }: { hideOnEscape?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <DropdownPopup
      menuId="row-menu"
      isOpen={open}
      setIsOpen={setOpen}
      hideOnEscape={hideOnEscape}
      trigger={<Ariakit.MenuButton>Actions</Ariakit.MenuButton>}
      items={[{ label: 'Details' }, { label: 'Delete' }]}
    />
  );
}

async function openMenu(user: User) {
  const trigger = screen.getByRole('button', { name: 'Actions' });
  act(() => trigger.focus());
  await press(user, '{ArrowDown}');
  await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Details' })).toHaveFocus());
  return trigger;
}

/** Second Escape: the popover is gone, so the key is the dialog's again. */
async function expectDialogClosesNext(user: User) {
  expect(screen.getByRole('dialog', { name: 'Edit' })).toBeInTheDocument();
  await press(user, '{Escape}');
  await waitFor(() =>
    expect(screen.queryByRole('dialog', { name: 'Edit' })).not.toBeInTheDocument(),
  );
}

describe('Ariakit popovers inside a dialog', () => {
  /** Ariakit restores focus only to an element it considers visible, which it reads from
   *  `getClientRects`; jsdom has no layout and returns none. */
  beforeEach(() => {
    jest
      .spyOn(HTMLElement.prototype, 'getClientRects')
      .mockImplementation(() => [new DOMRect(0, 0, 10, 10)] as unknown as DOMRectList);
  });

  it('Dropdown: the first Escape closes the list, the second the dialog', async () => {
    const user = userEvent.setup();
    render(<DropdownExample />);
    const trigger = screen.getByRole('combobox', { name: /Model/ });
    await click(user, trigger);
    const listbox = await screen.findByRole('listbox');
    await waitFor(() => expect(listbox).toHaveFocus());

    await press(user, '{Escape}');
    await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveFocus());
    await expectDialogClosesNext(user);
  });

  it('searchable Dropdown: Escape in the search field closes the list', async () => {
    const user = userEvent.setup();
    render(<DropdownExample searchable={true} />);
    const trigger = screen.getByRole('combobox', { name: /Model/ });
    await click(user, trigger);
    const search = await screen.findByRole('combobox', { name: 'Search models' });
    await waitFor(() => expect(search).toHaveFocus());

    await press(user, '{Escape}');
    await waitFor(() =>
      expect(screen.queryByRole('combobox', { name: 'Search models' })).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(trigger).toHaveFocus());
    await expectDialogClosesNext(user);
  });

  it.each(['in place', 'into the dialog'] as const)(
    'ControlCombobox (%s): the first Escape closes the list, the second the dialog',
    async (target) => {
      const user = userEvent.setup();
      render(<ControlComboboxExample target={target} />);
      const trigger = screen.getByRole('combobox', { name: 'Agent' });
      await click(user, trigger);
      const search = await screen.findByPlaceholderText('Search agents');
      await waitFor(() => expect(search).toHaveFocus());
      await press(user, 'al');
      expect(search).toHaveValue('al');

      await press(user, '{Escape}');
      await waitFor(() => expect(search).not.toBeVisible());
      expect(trigger).toHaveAttribute('aria-expanded', 'false');
      await expectDialogClosesNext(user);
    },
  );

  it('InputCombobox: Escape closes the suggestions and keeps the typed value', async () => {
    const user = userEvent.setup();
    render(<InputComboboxExample />);
    const input = screen.getByRole('combobox', { name: 'Variable' });
    /** The list opens on keyboard focus only. */
    await press(user, '{Tab}');
    if (!input.matches(':focus')) {
      await press(user, '{Tab}');
    }
    expect(input).toHaveFocus();
    await act(async () => {
      await user.type(input, 'Al');
    });
    expect(await screen.findByRole('listbox')).toBeInTheDocument();

    await press(user, '{Escape}');
    await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument());
    expect(input).toHaveValue('Al');
    expect(input).toHaveFocus();
    await expectDialogClosesNext(user);
  });

  it.each([false, true])(
    'MultiSelect (search %s): the first Escape closes the list, the second the dialog',
    async (search) => {
      const user = userEvent.setup();
      render(<MultiSelectExample search={search} />);
      const trigger = screen.getByRole('combobox', { name: /Agents/ });
      await click(user, trigger);
      const popover = await screen.findByRole('dialog', { name: 'Agents' });
      if (search) {
        const field = screen.getByRole('textbox', { name: 'Filter agents' });
        act(() => field.focus());
        await press(user, 'al');
        expect(field).toHaveValue('al');
      }
      await waitFor(() => expect(popover).toContainElement(document.activeElement as HTMLElement));

      await press(user, '{Escape}');
      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: 'Agents' })).not.toBeInTheDocument(),
      );
      await waitFor(() => expect(trigger).toHaveFocus());
      await expectDialogClosesNext(user);
    },
  );

  it('DropdownPopup: the first Escape closes the menu, the second the dialog', async () => {
    const user = userEvent.setup();
    render(
      <InDialog>
        <MenuExample />
      </InDialog>,
    );
    const trigger = await openMenu(user);

    await press(user, '{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveFocus());
    await expectDialogClosesNext(user);
  });

  /** A dialog that answers the key after the menu finds no open menu any more. Only the mark tells
   *  it to stay open. jsdom does not render between two listeners, so the mark is checked here. */
  it.each([
    { hideOnEscape: undefined, handled: true },
    { hideOnEscape: false, handled: false },
  ])(
    'DropdownPopup with hideOnEscape $hideOnEscape marks its Escape handled: $handled',
    async ({ hideOnEscape, handled }) => {
      const user = userEvent.setup();
      render(<MenuExample hideOnEscape={hideOnEscape} />);
      await openMenu(user);
      const seen: boolean[] = [];
      const listen = (event: KeyboardEvent) => seen.push(event.defaultPrevented);
      window.addEventListener('keydown', listen);
      await press(user, '{Escape}');
      window.removeEventListener('keydown', listen);

      expect(seen).toEqual([handled]);
      await waitFor(() => expect(screen.queryAllByRole('menu')).toHaveLength(handled ? 0 : 1));
    },
  );

  it('leaves Escape to the dialog while focus is inside an expanded collapsible section', async () => {
    const user = userEvent.setup();
    render(
      <InDialog>
        <Collapsible defaultOpen={true}>
          <CollapsibleTrigger>Workspace</CollapsibleTrigger>
          <CollapsibleContent>
            <button type="button">Connect</button>
          </CollapsibleContent>
        </Collapsible>
      </InDialog>,
    );
    expect(screen.getByRole('button', { name: 'Workspace' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    act(() => screen.getByRole('button', { name: 'Connect' }).focus());
    await expectDialogClosesNext(user);
  });

  /** "Show all files" and the like keep the focus after unfolding, and declare no popup. */
  it('leaves Escape to the dialog while focus is on a button that unfolded a list', async () => {
    const user = userEvent.setup();
    render(
      <InDialog>
        <button type="button" aria-expanded={true}>
          Show less
        </button>
      </InDialog>,
    );
    act(() => screen.getByRole('button', { name: 'Show less' }).focus());
    expect(screen.getByRole('button', { name: 'Show less' })).toHaveFocus();
    await expectDialogClosesNext(user);
  });
});
