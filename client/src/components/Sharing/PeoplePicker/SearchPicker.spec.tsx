import React from 'react';
import userEvent from '@testing-library/user-event';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { OGDialog, OGDialogContent, OGDialogTitle } from '@librechat/client';
import { SearchPicker } from './SearchPicker';

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
const alice = { key: 'alice', value: 'alice', name: 'Alice' };
const noOptions: Array<typeof alice> = [];

function page({ options = [alice], query = 'al', loading = false } = {}) {
  const pick = jest.fn();
  function Harness() {
    const [open, setOpen] = React.useState(true);
    const [value, setValue] = React.useState(query);
    return (
      <OGDialog open={open} onOpenChange={setOpen}>
        <OGDialogContent aria-describedby={undefined}>
          <OGDialogTitle>{'People'}</OGDialogTitle>
          <div data-testid="clipping-container" style={{ overflow: 'hidden', maxHeight: 80 }}>
            <SearchPicker
              label="Search people"
              options={options}
              renderOptions={(option) => <div>{option.name}</div>}
              query={value}
              onQueryChange={setValue}
              onPick={pick}
              isLoading={loading}
            />
          </div>
          <button type="button">{'Other field'}</button>
        </OGDialogContent>
      </OGDialog>
    );
  }
  render(<Harness />);
  return { pick, user: userEvent.setup() };
}

test('portals outside the clipping container and selects with the mouse without closing the modal', async () => {
  const { user, pick } = page();
  const input = screen.getByRole('combobox');
  await user.click(input);
  const option = await screen.findByRole('option', { name: 'Alice' });
  const list = screen.getByRole('listbox');
  expect(screen.getByTestId('clipping-container')).not.toContainElement(list);
  expect(list).toHaveClass('popover-ui');
  expect(list).toHaveAttribute('data-variant', 'field');
  expect(list).toHaveStyle({ pointerEvents: 'auto' });
  await user.hover(option);
  expect(input).toHaveFocus();
  await user.click(option);
  expect(pick).toHaveBeenCalledWith(alice);
  expect(input).toHaveFocus();
  await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument());
  expect(screen.getByRole('dialog')).toBeInTheDocument();
});

test.each(['wheel', 'touchMove'] as const)(
  'lets %s scroll the portaled list instead of the modal scroll lock cancelling it',
  async (gesture) => {
    const { user } = page();
    await user.click(screen.getByRole('combobox'));
    await screen.findByRole('option', { name: 'Alice' });
    const list = screen.getByRole('listbox');
    expect(fireEvent[gesture](list)).toBe(true);
  },
);

test('selects a portaled option with the keyboard while keeping virtual focus in the input', async () => {
  const { user, pick } = page();
  const input = screen.getByRole('combobox');
  await user.click(input);
  await screen.findByRole('option', { name: 'Alice' });
  await user.keyboard('{ArrowDown}');
  expect(input).toHaveFocus();
  expect(input).toHaveAttribute('aria-activedescendant');
  await user.keyboard('{Enter}');
  expect(pick).toHaveBeenCalledWith(alice);
  expect(screen.getByRole('dialog')).toBeInTheDocument();
});

test('Escape dismisses the list and clears the search first, and the modal on the next press', async () => {
  const { user } = page();
  const input = screen.getByRole('combobox');
  await user.click(input);
  await screen.findByRole('listbox');
  expect(input).toHaveValue('al');
  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument());
  expect(input).toHaveValue('');
  expect(input).toHaveFocus();
  expect(input).toHaveAttribute('aria-expanded', 'false');
  expect(screen.getByRole('dialog')).toBeInTheDocument();
  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
});

test.each([
  { query: 'zz', loading: false, text: 'com_ui_no_results_found' },
  { query: '', loading: true, text: null },
])(
  'keeps loading and empty results in the same bounded portaled list: %j',
  async ({ query, loading, text }) => {
    const { user } = page({ options: [], query, loading });
    await user.click(screen.getByRole('combobox'));
    const list = await screen.findByRole('listbox');
    expect(screen.getByTestId('clipping-container')).not.toContainElement(list);
    expect(list).toHaveClass('popover-ui');
    expect(list).toHaveAttribute('data-variant', 'field');
    if (text) expect(screen.getByText(text)).toBeInTheDocument();
  },
);

test('clicking another field dismisses only the list', async () => {
  const { user, pick } = page();
  const input = screen.getByRole('combobox');
  await user.click(input);
  await screen.findByRole('listbox');
  await user.click(screen.getByRole('button', { name: 'Other field' }));
  await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument());
  expect(screen.getByRole('dialog')).toBeInTheDocument();
  expect(pick).not.toHaveBeenCalled();
});

test('outside a dialog, Escape clears the search and is marked handled for the container', async () => {
  const onQueryChange = jest.fn();
  render(
    <SearchPicker
      label="Search people"
      options={[alice]}
      renderOptions={(option) => <div>{option.name}</div>}
      query="al"
      onQueryChange={onQueryChange}
      onPick={jest.fn()}
    />,
  );
  const user = userEvent.setup();
  const input = screen.getByRole('combobox');
  await user.click(input);
  await screen.findByRole('listbox');
  const handled: boolean[] = [];
  const container = (event: KeyboardEvent) => handled.push(event.defaultPrevented);
  document.addEventListener('keydown', container);
  await user.keyboard('{Escape}');
  document.removeEventListener('keydown', container);
  await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument());
  expect(input).toHaveValue('');
  expect(onQueryChange).toHaveBeenLastCalledWith('');
  expect(handled).toEqual([true]);
});

test('a host re-render while the query is debouncing still delivers the typed query', async () => {
  const delivered = jest.fn();
  const picker = (revision: number) => (
    <SearchPicker
      label={`Search people ${revision}`}
      options={noOptions}
      renderOptions={(option) => <div>{option.name}</div>}
      query=""
      onQueryChange={(query) => delivered(query)}
      onPick={jest.fn()}
    />
  );
  const { rerender } = render(picker(0));
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'Test User B' } });
  rerender(picker(1));
  await waitFor(() => expect(delivered).toHaveBeenCalledWith('Test User B'));
  expect(delivered).toHaveBeenCalledTimes(1);
});

test('unmounting while the query is debouncing drops it', async () => {
  const delivered = jest.fn();
  const { unmount } = render(
    <SearchPicker
      label="Search people"
      options={noOptions}
      renderOptions={(option) => <div>{option.name}</div>}
      query=""
      onQueryChange={delivered}
      onPick={jest.fn()}
    />,
  );
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'Test User B' } });
  unmount();
  await new Promise((resolve) => setTimeout(resolve, 700));
  expect(delivered).not.toHaveBeenCalled();
});
