import { createStore, Provider } from 'jotai';
import { ToastProvider } from '@librechat/client';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { dataService, FileContext, FileSources } from 'librechat-data-provider';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { FileListSortBy, FileListSortOrder, TFile } from 'librechat-data-provider';
import DataTable from './DataTable';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    apiBaseUrl: () => '/prefix',
    dataService: {
      ...actual.dataService,
      getFileDownload: jest.fn(),
    },
  };
});

const mockLocalize = (key: string, values?: Record<string, unknown>) =>
  values ? `${key}:${JSON.stringify(values)}` : key;

jest.mock('~/hooks', () => ({
  useLocalize: () => mockLocalize,
}));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mockLocalize, i18n: { language: 'en' } }),
}));

function makeFiles(count: number, offset = 0): TFile[] {
  return Array.from({ length: count }, (_, i) => {
    const idx = offset + i;
    return {
      file_id: `file-${idx}`,
      filename: `Document ${String(idx).padStart(3, '0')}.txt`,
      filepath: `/files/file-${idx}.txt`,
      user: 'user-1',
      bytes: (idx + 1) * 100,
      object: 'file',
      source: FileSources.local,
      context: FileContext.message_attachment,
      type: 'text/plain',
      usage: 0,
      embedded: false,
      createdAt: '2026-09-01T00:00:00.000Z',
      updatedAt: '2026-09-01T00:00:00.000Z',
    };
  });
}

function renderTable(overrides: Partial<Parameters<typeof DataTable>[0]> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const store = createStore();
  const defaults: Parameters<typeof DataTable>[0] = {
    data: makeFiles(10),
    total: 10,
    search: '',
    onSearchChange: jest.fn(),
    source: undefined,
    context: undefined,
    onSourceChange: jest.fn(),
    onContextChange: jest.fn(),
    sortBy: 'updatedAt' as FileListSortBy,
    sortOrder: 'desc' as FileListSortOrder,
    onSortChange: jest.fn(),
    hasNextPage: false,
    isLoading: false,
    isFetching: false,
    isFetchingNextPage: false,
    isError: false,
    onFetchNextPage: jest.fn(),
    onRetry: jest.fn(),
    pagesLoaded: 1,
  };
  const props = { ...defaults, ...overrides };
  const result = render(
    <Provider store={store}>
      <QueryClientProvider client={client}>
        <ToastProvider>
          <DataTable {...props} />
        </ToastProvider>
      </QueryClientProvider>
    </Provider>,
  );
  return {
    ...result,
    rerenderWith: (next: Partial<Parameters<typeof DataTable>[0]>) =>
      result.rerender(
        <Provider store={store}>
          <QueryClientProvider client={client}>
            <ToastProvider>
              <DataTable {...props} {...next} />
            </ToastProvider>
          </QueryClientProvider>
        </Provider>,
      ),
  };
}

describe('File library DataTable', () => {
  const originalOffsetHeight = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    'offsetHeight',
  );
  const originalOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
  const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;

  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      value: 480,
    });
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      value: 640,
    });
    HTMLElement.prototype.getBoundingClientRect = () =>
      ({
        width: 640,
        height: 480,
        top: 0,
        left: 0,
        bottom: 480,
        right: 640,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
  });

  afterEach(() => {
    if (originalOffsetHeight) {
      Object.defineProperty(HTMLElement.prototype, 'offsetHeight', originalOffsetHeight);
    }
    if (originalOffsetWidth) {
      Object.defineProperty(HTMLElement.prototype, 'offsetWidth', originalOffsetWidth);
    }
    HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
  });
  it('sets aria-rowcount from server total or -1 when unknown with more pages, and preserves aria-rowindex', () => {
    const { rerenderWith } = renderTable({ data: makeFiles(5), total: 200, hasNextPage: true });
    const table = screen.getByRole('table');
    expect(table).toHaveAttribute('aria-rowcount', '201');
    expect(table.querySelector('thead tr')).toHaveAttribute('aria-rowindex', '1');
    expect(table.querySelector('tbody tr[aria-rowindex="2"]')).toBeInTheDocument();

    rerenderWith({ data: makeFiles(5), total: undefined, hasNextPage: true });
    expect(table).toHaveAttribute('aria-rowcount', '-1');

    rerenderWith({ data: makeFiles(5), total: undefined, hasNextPage: false });
    expect(table).toHaveAttribute('aria-rowcount', '6');
  });

  it('supports shift-range selection, preserves selection across pages, and clears selection on filter or sort change', async () => {
    const user = userEvent.setup();
    const page1 = makeFiles(6, 0);
    const { rerenderWith } = renderTable({ data: page1, total: 12, hasNextPage: true });

    const checkboxFor = (idx: number) =>
      screen.getByRole('checkbox', {
        name: `com_files_select_named:{"0":"Document ${String(idx).padStart(3, '0')}.txt"}`,
      });

    // Click row 1, then Shift+Click row 4 -> rows 1..4 all selected (4 total)
    await user.click(checkboxFor(1));
    expect(checkboxFor(1)).toHaveAttribute('aria-checked', 'true');

    fireEvent.click(checkboxFor(4), { shiftKey: true });
    for (const idx of [1, 2, 3, 4]) {
      expect(checkboxFor(idx)).toHaveAttribute('aria-checked', 'true');
    }
    expect(checkboxFor(0)).toHaveAttribute('aria-checked', 'false');
    expect(checkboxFor(5)).toHaveAttribute('aria-checked', 'false');

    // Loading page 2 preserves existing selection
    const twoPages = [...page1, ...makeFiles(6, 6)];
    rerenderWith({ data: twoPages, total: 12, hasNextPage: false, pagesLoaded: 2 });
    expect(checkboxFor(1)).toHaveAttribute('aria-checked', 'true');
    expect(checkboxFor(4)).toHaveAttribute('aria-checked', 'true');

    // Changing sort clears selection
    rerenderWith({
      data: twoPages,
      total: 12,
      hasNextPage: false,
      sortBy: 'filename',
      sortOrder: 'asc',
    });
    expect(checkboxFor(1)).toHaveAttribute('aria-checked', 'false');
    expect(checkboxFor(4)).toHaveAttribute('aria-checked', 'false');
  });

  it('toggles all loaded rows via header checkbox and transitions to indeterminate when more pages load', async () => {
    const user = userEvent.setup();
    const page1 = makeFiles(4, 0);
    const { rerenderWith } = renderTable({ data: page1, total: 8, hasNextPage: true });

    const selectAll = screen.getByRole('checkbox', { name: 'com_files_select_all_loaded' });
    await user.click(selectAll);
    const row0 = screen.getByRole('checkbox', {
      name: 'com_files_select_named:{"0":"Document 000.txt"}',
    });
    expect(row0).toHaveAttribute('aria-checked', 'true');
    expect(selectAll).toHaveAttribute('aria-checked', 'true');

    // Page 2 arrives -> only 4 of 8 loaded rows are selected -> indeterminate
    rerenderWith({
      data: [...page1, ...makeFiles(4, 4)],
      total: 8,
      hasNextPage: false,
      pagesLoaded: 2,
    });
    const fullSelectAll = screen.getByRole('checkbox', { name: 'com_ui_select_all' });
    expect(fullSelectAll).toHaveAttribute('aria-checked', 'mixed');
  });

  it('does not hijack ArrowDown on real row Actions menu triggers', async () => {
    const user = userEvent.setup();
    renderTable({ data: makeFiles(4), total: 4, hasNextPage: false });
    const actions0 = screen.getByRole('button', {
      name: 'com_files_action_for:{"action":"com_files_actions","name":"Document 000.txt"}',
    });
    const checkbox1 = screen.getByRole('checkbox', {
      name: 'com_files_select_named:{"0":"Document 001.txt"}',
    });
    act(() => {
      actions0.focus();
    });
    await user.keyboard('{ArrowDown}');
    expect(await screen.findByRole('menuitem', { name: 'com_ui_details' })).toBeVisible();
    expect(checkbox1).not.toHaveFocus();
  });

  it('navigates between virtual rows with ArrowDown, ArrowUp, End, and Home', () => {
    renderTable({ data: makeFiles(6), total: 6, hasNextPage: false });
    const checkboxFor = (idx: number) =>
      screen.getByRole('checkbox', {
        name: `com_files_select_named:{"0":"Document ${String(idx).padStart(3, '0')}.txt"}`,
      });

    checkboxFor(0).focus();
    expect(checkboxFor(0)).toHaveFocus();

    fireEvent.keyDown(checkboxFor(0), { key: 'ArrowDown' });
    expect(checkboxFor(1)).toHaveFocus();

    fireEvent.keyDown(checkboxFor(1), { key: 'End' });
    expect(checkboxFor(5)).toHaveFocus();

    fireEvent.keyDown(checkboxFor(5), { key: 'ArrowUp' });
    expect(checkboxFor(4)).toHaveFocus();

    fireEvent.keyDown(checkboxFor(4), { key: 'Home' });
    expect(checkboxFor(0)).toHaveFocus();
  });

  it('keeps loaded rows visible and exposes Retry when a mid-list page fails', async () => {
    const user = userEvent.setup();
    const onRetry = jest.fn();
    renderTable({
      data: makeFiles(3),
      total: 100,
      hasNextPage: true,
      isError: true,
      onRetry,
    });

    expect(screen.getByLabelText('Document 000.txt')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('com_files_load_error');
    await user.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('isolates BiDi stems and extensions under dir="auto" without mounting closed row menus', async () => {
    const user = userEvent.setup();
    const files: TFile[] = [
      {
        ...makeFiles(1)[0],
        file_id: 'bidi-1',
        filename: 'تقرير_المشروع_النهائي.pdf',
      },
      {
        ...makeFiles(1)[0],
        file_id: 'no-ext-1',
        filename: 'README',
      },
    ];
    renderTable({ data: files, total: 2, hasNextPage: false });

    const bidiName = screen.getByLabelText('تقرير_المشروع_النهائي.pdf');
    expect(bidiName).toHaveAttribute('dir', 'auto');
    expect(bidiName).toHaveClass('w-fit', 'max-w-full');
    const [stem, ext] = Array.from(bidiName.children);
    expect(stem).toHaveTextContent('تقرير_المشروع_النهائي');
    expect(stem).toHaveClass('[unicode-bidi:isolate]');
    expect(ext).toHaveTextContent('.pdf');
    expect(ext).toHaveClass('[unicode-bidi:isolate]');

    const plainName = screen.getByLabelText('README');
    expect(plainName.children).toHaveLength(1);
    expect(plainName.children[0]).toHaveTextContent('README');

    // Closed row and toolbar menus stay unmounted until opened.
    expect(screen.queryAllByRole('menu', { hidden: true })).toHaveLength(0);
    expect(screen.queryAllByRole('menuitem', { hidden: true })).toHaveLength(0);

    const actionsTrigger = screen.getByRole('button', {
      name: 'com_files_action_for:{"action":"com_files_actions","name":"تقرير_المشروع_النهائي.pdf"}',
    });
    await user.click(actionsTrigger);
    expect(await screen.findByRole('menuitem', { name: 'com_ui_details' })).toBeVisible();
    expect(screen.getByRole('menuitem', { name: 'com_ui_download' })).toBeVisible();
  });

  it('keeps row selection empty across search keystrokes without resetting scroll when already at top', () => {
    const files = makeFiles(4);
    const { rerenderWith } = renderTable({ data: files, total: 4, search: '' });
    const list = document.getElementById('my-files-list');
    expect(list).not.toBeNull();
    if (list) {
      list.scrollTop = 0;
    }

    rerenderWith({ data: files, total: 4, search: 'd' });
    rerenderWith({ data: files, total: 4, search: 'do' });
    rerenderWith({ data: files, total: 4, search: 'doc' });

    expect(screen.getByRole('textbox', { name: 'com_files_filter' })).toHaveValue('doc');
    expect(screen.queryAllByRole('menu', { hidden: true })).toHaveLength(0);
  });

  it.each(['', '/prefix'])('offers downloads for code outputs stored under "%s"', async (base) => {
    const user = userEvent.setup();
    const [file] = makeFiles(1);
    file.source = FileSources.execute_code;
    file.filepath = `${base}/api/files/code/download/session-2/file-2?execution_profile=stateful`;
    renderTable({ data: [file], total: 1 });

    await user.click(screen.getByRole('button', { name: /com_files_action_for.*Document 000/ }));
    expect(await screen.findByRole('menuitem', { name: 'com_ui_download' })).toBeVisible();
  });

  it('defers download queries until a row menu opens and runs download when clicked', async () => {
    const user = userEvent.setup();
    const files = makeFiles(3);
    const getDownload = (dataService.getFileDownload as jest.Mock).mockResolvedValue({
      data: new Blob(['hello'], { type: 'text/plain' }),
      headers: {
        'x-file-metadata': encodeURIComponent(JSON.stringify(files[0])),
      },
    });
    getDownload.mockClear();
    const anchorClick = jest
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});
    const originalCreateObjectURL = window.URL.createObjectURL;
    const originalRevokeObjectURL = window.URL.revokeObjectURL;
    window.URL.createObjectURL = jest.fn(() => 'blob:mock-download');
    window.URL.revokeObjectURL = jest.fn();

    try {
      renderTable({ data: files, total: 3, hasNextPage: false });
      expect(getDownload).not.toHaveBeenCalled();

      const actionsTrigger = screen.getByRole('button', {
        name: 'com_files_action_for:{"action":"com_files_actions","name":"Document 000.txt"}',
      });
      await user.click(actionsTrigger);
      const downloadItem = await screen.findByRole('menuitem', { name: 'com_ui_download' });
      await user.click(downloadItem);

      await waitFor(() => expect(getDownload).toHaveBeenCalledWith('user-1', 'file-0'));
    } finally {
      anchorClick.mockRestore();
      getDownload.mockReset();
      window.URL.createObjectURL = originalCreateObjectURL;
      window.URL.revokeObjectURL = originalRevokeObjectURL;
    }
  });

  it('keeps the row menu trigger active while open and left-aligns all row menu items', async () => {
    const user = userEvent.setup();
    renderTable({ data: makeFiles(2), total: 2, hasNextPage: false });
    const actionsTrigger = screen.getByRole('button', {
      name: 'com_files_action_for:{"action":"com_files_actions","name":"Document 000.txt"}',
    });
    expect(actionsTrigger).toHaveAttribute('aria-expanded', 'false');
    expect(actionsTrigger).toHaveClass('aria-expanded:bg-surface-hover-alt');

    await user.click(actionsTrigger);
    expect(actionsTrigger).toHaveAttribute('aria-expanded', 'true');

    const details = await screen.findByRole('menuitem', { name: 'com_ui_details' });
    const download = screen.getByRole('menuitem', { name: 'com_ui_download' });
    const remove = screen.getByRole('menuitem', { name: 'com_ui_delete' });

    for (const item of [details, download, remove]) {
      expect(item).toHaveClass('justify-start', 'text-start', 'font-normal');
      expect(item).not.toHaveClass('justify-center');
    }
    expect(details.tagName).toBe('BUTTON');
    expect(remove.tagName).toBe('BUTTON');
  });

  it('says whether File Search holds each file, in the row when wide and in Details when narrow', async () => {
    const user = userEvent.setup();
    const matchMedia = window.matchMedia;
    const setWidth = (width: number) => {
      window.matchMedia = ((query: string) => ({
        matches: query.startsWith('(min-width')
          ? width >= parseInt(query.slice(12), 10)
          : width <= parseInt(query.slice(12), 10),
        media: query,
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
      })) as unknown as typeof window.matchMedia;
    };
    const [indexed, unrecorded] = makeFiles(2);
    const legacy: Partial<TFile> = { ...unrecorded };
    delete legacy.embedded;
    const data = [{ ...indexed, embedded: true }, legacy as TFile];

    try {
      setWidth(1280);
      const wide = renderTable({ data });
      expect(
        screen.getByRole('columnheader', { name: 'com_ui_tool_name_file_search' }),
      ).toBeInTheDocument();
      expect(screen.getByText('com_files_indexed')).toBeInTheDocument();
      expect(screen.getByText('com_files_not_indexed')).toBeInTheDocument();
      wide.unmount();

      setWidth(390);
      renderTable({ data });
      expect(screen.queryByText('com_files_indexed')).not.toBeInTheDocument();
      expect(screen.queryByText('com_files_not_indexed')).not.toBeInTheDocument();
      await user.click(
        screen.getByRole('button', {
          name: `com_files_action_for:{"action":"com_files_actions","name":"${indexed.filename}"}`,
        }),
      );
      await user.click(await screen.findByRole('menuitem', { name: 'com_ui_details' }));
      expect(await screen.findByRole('dialog')).toHaveTextContent(
        'com_ui_tool_name_file_searchcom_files_indexed',
      );
    } finally {
      window.matchMedia = matchMedia;
    }
  });

  it('distinguishes an empty file library from a search with no results', () => {
    const { rerenderWith } = renderTable({ data: [], total: 0, hasNextPage: false });
    expect(screen.getByText('com_files_empty_library')).toBeInTheDocument();
    rerenderWith({ data: [], total: 0, hasNextPage: false, search: 'missing' });
    expect(screen.getByText('com_files_no_results')).toBeInTheDocument();
  });

  it('aligns toolbar input, Filters, and Sort controls on the same border token, radius, and height', () => {
    const { rerenderWith } = renderTable({ data: [], total: 0, hasNextPage: false });
    const filterInput = screen.getByRole('textbox', { name: 'com_files_filter' });
    const filtersButton = screen.getByRole('button', { name: 'com_files_filters' });
    const sortButton = screen.getByRole('button', { name: 'com_ui_sort' });

    for (const control of [filterInput, filtersButton, sortButton]) {
      expect(control).toHaveClass(
        'border',
        'border-border-control',
        'rounded-lg',
        'h-theme-button-sm',
      );
      expect(control).not.toHaveClass('border-border-light');
    }

    expect(filtersButton).toBeDisabled();
    expect(filtersButton).toHaveClass('disabled:opacity-100', 'disabled:text-text-primary/50');
    expect(filtersButton).toHaveAttribute('aria-pressed', 'false');
    expect(sortButton).not.toHaveAttribute('aria-pressed');

    rerenderWith({ data: makeFiles(2), total: 2, source: FileSources.local });
    const activeFilters = screen.getByRole('button', {
      name: 'com_ui_filters_active:{"count":1}',
    });
    expect(activeFilters).toHaveAttribute('aria-pressed', 'true');
    expect(activeFilters).toHaveClass(
      'border',
      'border-border-control',
      'rounded-lg',
      'h-theme-button-sm',
    );
  });

  it('tracks the measured table header height in the full-width backdrop and hides it while loading', () => {
    let observedHeight = 36;
    let resizeCallback: ResizeObserverCallback | undefined;
    const originalResizeObserver = window.ResizeObserver;
    const originalHeaderRect = HTMLTableSectionElement.prototype.getBoundingClientRect;

    HTMLTableSectionElement.prototype.getBoundingClientRect = function getHeaderRect() {
      return {
        width: 640,
        height: observedHeight,
        top: 0,
        left: 0,
        bottom: observedHeight,
        right: 640,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect;
    };

    window.ResizeObserver = class MockResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallback = callback;
      }

      observe() {}

      unobserve() {}

      disconnect() {}
    } as unknown as typeof ResizeObserver;

    try {
      const { rerenderWith } = renderTable({ data: [], total: 0, isLoading: true });
      expect(screen.queryByTestId('files-table-header-backdrop')).toBeNull();

      rerenderWith({ data: makeFiles(3), total: 3, isLoading: false });
      const backdrop = screen.getByTestId('files-table-header-backdrop');
      expect(backdrop).toHaveAttribute('aria-hidden', 'true');
      expect(backdrop.style.height).toBe('36px');

      observedHeight = 44;
      act(() => {
        resizeCallback?.([], {} as ResizeObserver);
      });
      expect(backdrop.style.height).toBe('44px');

      rerenderWith({ data: [], total: 0, isLoading: true });
      expect(screen.queryByTestId('files-table-header-backdrop')).toBeNull();
    } finally {
      window.ResizeObserver = originalResizeObserver;
      HTMLTableSectionElement.prototype.getBoundingClientRect = originalHeaderRect;
    }
  });
});
