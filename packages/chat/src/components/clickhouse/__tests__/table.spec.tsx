/**
 * @jest-environment jsdom
 */
import * as Dialog from '@radix-ui/react-dialog';
import { ThemeProvider } from '@librechat/client';
import userEvent from '@testing-library/user-event';
import { ClickUIProvider } from '@clickhouse/click-ui';
import { createEvent, fireEvent, render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { initEnglish } from '../../../__fixtures__/i18n';
import { Table } from '../Table';

const rows = [
  { region: 'North', orders: 120 },
  { region: 'South', orders: 80 },
];

beforeAll(async () => {
  await initEnglish();
  global.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

beforeEach(() => {
  keys.length = 0;
  /* The grid draws its cells once it knows its size, which jsdom does not measure. */
  const box = new DOMRect(0, 0, 600, 200);
  jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(box);
});

afterEach(() => jest.restoreAllMocks());

const show = (children: ReactElement) =>
  render(
    <ThemeProvider initialTheme="dark">
      <ClickUIProvider theme="dark">{children}</ClickUIProvider>
    </ThemeProvider>,
  );

/** What the host around the table is told of each key: its name, and whether it was cancelled. */
const keys: string[] = [];

const Between = () => (
  <div
    onKeyDown={({ key, defaultPrevented }) =>
      keys.push(`${key} ${defaultPrevented ? 'cancelled' : 'open'}`)
    }
  >
    <button type="button">Before</button>
    <Table rows={rows} />
    <button type="button">After</button>
  </div>
);

/** The cell the reader is on. */
const current = () => document.querySelector('[data-focused="true"]')?.textContent;

async function enter(): Promise<HTMLElement> {
  await screen.findByText('North');
  screen.getByRole('button', { name: 'Before' }).focus();
  await userEvent.tab();
  const grid = document.activeElement;
  if (!(grid instanceof HTMLElement)) throw new Error('Nothing has the focus');
  expect(grid).toContainElement(screen.getByText('North'));
  return grid;
}

it('is one stop for Tab, in both directions', async () => {
  show(<Between />);
  await enter();
  keys.length = 0;
  await userEvent.tab();
  expect(screen.getByRole('button', { name: 'After' })).toHaveFocus();
  expect(keys).toEqual(['Tab open']);
  await userEvent.tab({ shift: true });
  expect(document.activeElement).toContainElement(screen.getByText('North'));
  await userEvent.tab({ shift: true });
  expect(screen.getByRole('button', { name: 'Before' })).toHaveFocus();
});

it('keeps the arrow keys and the other keys to itself', async () => {
  show(<Between />);
  const grid = await enter();
  expect(current()).toBe('North');
  await userEvent.keyboard('{ArrowDown}');
  expect(current()).toBe('South');
  expect(grid).toHaveFocus();
  const key = createEvent.keyDown(grid, { key: 'PageDown' });
  fireEvent(grid, key);
  expect(key.defaultPrevented).toBe(true);
});

it('leaves the focus to the dialog around it', async () => {
  show(
    <>
      <button type="button">Behind</button>
      <Dialog.Root open>
        <Dialog.Content aria-describedby={undefined}>
          <Dialog.Title>Result</Dialog.Title>
          <button type="button">Before</button>
          <Table rows={rows} />
        </Dialog.Content>
      </Dialog.Root>
    </>,
  );
  const grid = await enter();
  await userEvent.tab();
  expect(screen.getByRole('button', { name: 'Before' })).toHaveFocus();
  await userEvent.tab({ shift: true });
  expect(grid).toHaveFocus();
});

it('shows nested object columns, varying keys and empty-object fallback', async () => {
  const { rerender } = show(
    <Table
      rows={[
        { meta: { region: 'eu' }, tags: { env: 'prod' } },
        { meta: { region: 'us' }, extra: 2 },
      ]}
    />,
  );
  expect(await screen.findByText('meta')).toBeInTheDocument();
  expect(screen.getByText('{"region":"eu"}')).toBeInTheDocument();
  expect(screen.getByText('{"env":"prod"}')).toBeInTheDocument();
  expect(screen.getByText('extra')).toBeInTheDocument();

  rerender(
    <ThemeProvider initialTheme="dark">
      <ClickUIProvider theme="dark">
        <Table rows={[{}]} />
      </ClickUIProvider>
    </ThemeProvider>,
  );
  expect(screen.getByText('Query returned no rows.')).toBeInTheDocument();
});

it('caps height, numbers page 2 from 51, and keeps Tab/Arrow working on page 2', async () => {
  const many = Array.from({ length: 52 }, (_, i) => ({ id: i + 1, meta: { row: i + 1 } }));
  show(
    <div>
      <button type="button">Before</button>
      <Table rows={many} />
      <button type="button">After</button>
    </div>,
  );
  await screen.findByText('{"row":1}');
  const gridBox = screen
    .getByTestId('grid-outer-element')
    .closest('[style*="height"]') as HTMLElement;
  expect(parseFloat(gridBox.style.height)).toBeLessThanOrEqual(400);

  fireEvent.click(screen.getByTestId('next-btn'));
  expect(await screen.findByTestId('header-cell-51-x')).toHaveTextContent('51');
  expect(screen.getByTestId('header-cell-52-x')).toHaveTextContent('52');
  expect(screen.getByText('{"row":51}')).toBeInTheDocument();
  expect(screen.getByText('{"row":52}')).toBeInTheDocument();

  screen.getByRole('button', { name: 'Before' }).focus();
  await userEvent.tab();
  expect(current()).toBe('51');
  await userEvent.keyboard('{ArrowUp}');
  expect(current()).toBe('51');
  await userEvent.keyboard('{ArrowDown}{ArrowRight}');
  expect(current()).toBe('{"row":52}');
  await userEvent.tab();
  expect(screen.getByTestId('prev-btn')).toHaveFocus();
});
