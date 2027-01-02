import { useState } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { OGDialog, OGDialogContent, OGDialogTitle } from './OriginalDialog';
import ControlCombobox from './ControlCombobox';

type CapturedObserver = {
  callback: ResizeObserverCallback;
  target: Element | null;
  disconnect: jest.Mock;
};

const observers: CapturedObserver[] = [];

class CapturingResizeObserver {
  callback: ResizeObserverCallback;
  target: Element | null = null;
  disconnect = jest.fn();

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    observers.push(this);
  }

  observe(target: Element) {
    this.target = target;
  }

  unobserve = jest.fn();
}

const originalResizeObserver = window.ResizeObserver;

beforeEach(() => {
  observers.length = 0;
  (window as unknown as { ResizeObserver: typeof CapturingResizeObserver }).ResizeObserver =
    CapturingResizeObserver;
});

afterEach(() => {
  (window as unknown as { ResizeObserver: typeof ResizeObserver }).ResizeObserver =
    originalResizeObserver;
});

const items = [
  { label: 'Option A', value: 'a' },
  { label: 'Option B', value: 'b' },
];

const renderCombobox = (initialButtonWidth: number, isCollapsed = false) => {
  const offsetWidthSpy = jest
    .spyOn(HTMLElement.prototype, 'offsetWidth', 'get')
    .mockReturnValue(initialButtonWidth);

  const utils = render(
    <ControlCombobox
      selectedValue="a"
      displayValue="Option A"
      items={items}
      setValue={() => undefined}
      ariaLabel="Test combobox"
      isCollapsed={isCollapsed}
      showCarat
    />,
  );

  return { ...utils, offsetWidthSpy };
};

const getPopoverWidth = () => {
  const popover = document.querySelector('.animate-popover') as HTMLElement | null;
  return popover?.style.width ?? null;
};

const openPopover = () => {
  const trigger = screen.getByRole('combobox');
  act(() => {
    trigger.click();
  });
};

describe('ControlCombobox popover sizing', () => {
  it('updates the popover width when the trigger resizes after mount (regression: agent select dropdown rendering at narrow width)', () => {
    const { offsetWidthSpy } = renderCombobox(26);
    openPopover();
    expect(getPopoverWidth()).toBe('26px');

    const observer = observers[0];
    expect(observer).toBeDefined();
    expect(observer.target).not.toBeNull();

    offsetWidthSpy.mockReturnValue(275);

    act(() => {
      observer.callback(
        [
          {
            target: observer.target as Element,
            contentRect: { width: 275 } as DOMRectReadOnly,
            borderBoxSize: [{ inlineSize: 275, blockSize: 36 }],
            contentBoxSize: [{ inlineSize: 275, blockSize: 36 }],
            devicePixelContentBoxSize: [{ inlineSize: 275, blockSize: 36 }],
          } as unknown as ResizeObserverEntry,
        ],
        observer as unknown as ResizeObserver,
      );
    });

    expect(getPopoverWidth()).toBe('275px');
  });

  it('disconnects the ResizeObserver on unmount', () => {
    const { unmount } = renderCombobox(275);
    openPopover();
    const observer = observers[0];
    expect(observer).toBeDefined();
    unmount();
    expect(observer.disconnect).toHaveBeenCalledTimes(1);
  });

  it('does not observe the trigger button when isCollapsed is true', () => {
    renderCombobox(275, true);
    const triggerObservers = observers.filter(
      (o) => (o.target as HTMLElement | null)?.tagName === 'BUTTON',
    );
    expect(triggerObservers).toHaveLength(0);
  });

  it('falls back to synchronous offsetWidth when ResizeObserver is unavailable', () => {
    (window as unknown as { ResizeObserver: typeof ResizeObserver | undefined }).ResizeObserver =
      undefined;

    renderCombobox(275);
    openPopover();

    expect(getPopoverWidth()).toBe('275px');
    const triggerObservers = observers.filter(
      (o) => (o.target as HTMLElement | null)?.tagName === 'BUTTON',
    );
    expect(triggerObservers).toHaveLength(0);
  });

  it('uses button.offsetWidth when borderBoxSize is unavailable', () => {
    const { offsetWidthSpy } = renderCombobox(26);
    openPopover();
    expect(getPopoverWidth()).toBe('26px');

    const observer = observers[0];
    expect(observer).toBeDefined();

    offsetWidthSpy.mockReturnValue(275);

    act(() => {
      observer.callback(
        [
          {
            target: observer.target as Element,
            contentRect: { width: 251 } as DOMRectReadOnly,
            borderBoxSize: undefined,
            contentBoxSize: undefined,
            devicePixelContentBoxSize: undefined,
          } as unknown as ResizeObserverEntry,
        ],
        observer as unknown as ResizeObserver,
      );
    });

    expect(getPopoverWidth()).toBe('275px');
  });

  it('ignores zero-width resize entries', () => {
    renderCombobox(275);
    openPopover();
    expect(getPopoverWidth()).toBe('275px');

    const observer = observers[0];
    expect(observer).toBeDefined();

    act(() => {
      observer.callback(
        [
          {
            target: observer.target as Element,
            contentRect: { width: 0 } as DOMRectReadOnly,
            borderBoxSize: [{ inlineSize: 0, blockSize: 0 }],
            contentBoxSize: [{ inlineSize: 0, blockSize: 0 }],
            devicePixelContentBoxSize: [{ inlineSize: 0, blockSize: 0 }],
          } as unknown as ResizeObserverEntry,
        ],
        observer as unknown as ResizeObserver,
      );
    });

    expect(getPopoverWidth()).toBe('275px');
  });

  it('filters listed options when the search field is typed in', () => {
    render(
      <ControlCombobox
        selectedValue="a"
        displayValue="Option A"
        items={items}
        setValue={() => undefined}
        ariaLabel="Test combobox"
        searchPlaceholder="Search projects"
        isCollapsed={false}
        showCarat
      />,
    );
    openPopover();

    const search = screen.getByPlaceholderText('Search projects');
    fireEvent.change(search, { target: { value: 'Option B' } });

    expect(screen.getByRole('option', { name: 'Option B' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Option A' })).not.toBeInTheDocument();
  });
});

describe('ControlCombobox dropdown caps', () => {
  const manyItems = Array.from({ length: 15 }, (_, index) => ({
    label: `Agent ${index + 1}`,
    value: `agent-${index + 1}`,
  }));

  const renderCapped = (
    overrides: { popoverMaxHeight?: number; unsearchedLimit?: number; selectedValue?: string } = {},
  ) =>
    render(
      <ControlCombobox
        selectedValue={overrides.selectedValue ?? 'agent-1'}
        displayValue="Agent 1"
        items={manyItems}
        setValue={() => undefined}
        ariaLabel="Test combobox"
        searchPlaceholder="Search agents"
        isCollapsed={false}
        showCarat
        popoverMaxHeight={480}
        unsearchedLimit={10}
        {...overrides}
      />,
    );

  it('lists at most unsearchedLimit options while the search field is empty', () => {
    renderCapped();
    openPopover();
    expect(screen.getAllByRole('option')[0]).toHaveAttribute('aria-setsize', '10');
    expect(screen.queryByRole('option', { name: 'Agent 11' })).not.toBeInTheDocument();
  });

  it('ranks empty keys before capping and treats a space as a search', async () => {
    render(
      <ControlCombobox
        selectedValue="missing"
        items={[
          { value: 'a', label: 'Alpha' },
          { value: 'b', label: 'Beta Team' },
          { value: 'c', label: '' },
          { value: '', label: 'Default' },
        ]}
        setValue={() => undefined}
        ariaLabel="Agent"
        searchPlaceholder="Search agents"
        isCollapsed={false}
        unsearchedLimit={2}
      />,
    );
    await act(async () => openPopover());
    const labels = () => screen.getAllByRole('option').map((option) => option.textContent);
    expect(labels()).toEqual(['Default', '']);

    await act(async () => {
      fireEvent.change(screen.getByPlaceholderText('Search agents'), { target: { value: ' ' } });
    });
    expect(labels()).toEqual(['Beta Team']);
  });

  it('lifts the cap while searching so options past the cut stay reachable', () => {
    renderCapped();
    openPopover();
    fireEvent.change(screen.getByPlaceholderText('Search agents'), {
      target: { value: 'Agent 15' },
    });
    expect(screen.getByRole('option', { name: 'Agent 15' })).toBeInTheDocument();
  });

  it('clears a completed search when the select popover closes, retaining the chosen agent', async () => {
    function Picker() {
      const [selected, setSelected] = useState('agent-1');
      return (
        <ControlCombobox
          selectedValue={selected}
          items={manyItems}
          setValue={setSelected}
          ariaLabel="Test combobox"
          searchPlaceholder="Search agents"
          isCollapsed={false}
          unsearchedLimit={10}
        />
      );
    }
    render(<Picker />);
    openPopover();
    fireEvent.change(screen.getByPlaceholderText('Search agents'), {
      target: { value: 'Agent 15' },
    });
    fireEvent.click(screen.getByRole('option', { name: 'Agent 15' }));
    const trigger = screen.getByRole('combobox', { name: 'Test combobox' });
    await waitFor(() => expect(trigger).toHaveAttribute('aria-expanded', 'false'));
    expect(trigger).toHaveTextContent('agent-15');
    fireEvent.click(trigger);
    await waitFor(() => expect(screen.getByPlaceholderText('Search agents')).toHaveValue(''));
    expect(screen.getAllByRole('option')[0]).toHaveAttribute('aria-setsize', '10');
    expect(screen.getByRole('option', { name: 'Agent 15' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });

  it('keeps the selected option in the capped list when it ranks past the cut', () => {
    renderCapped({ selectedValue: 'agent-15' });
    openPopover();
    /** SelectRenderer windowing renders only the visible slice in jsdom, so
     * the cap is read off aria-setsize rather than the option count. */
    expect(screen.getAllByRole('option')[0]).toHaveAttribute('aria-setsize', '10');
    expect(screen.getByRole('option', { name: 'Agent 15' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.queryByRole('option', { name: 'Agent 10' })).not.toBeInTheDocument();
  });

  it('caps the popover at popoverMaxHeight with the list as the scrolling region', () => {
    renderCapped();
    openPopover();
    const popover = document.querySelector('.animate-popover') as HTMLElement;
    expect(popover.style.maxHeight).toBe('min(30rem, var(--popover-available-height, 30rem))');
    expect(popover.className).toContain('flex-col');
    const scroller = popover.querySelector('div.overflow-auto');
    expect(scroller?.className).toContain('flex-1');
    expect(scroller?.className).toContain('min-h-0');
  });

  it('keeps the fixed list cap (300px at 100% scale) for consumers that pass neither prop', () => {
    renderCapped({ popoverMaxHeight: undefined, unsearchedLimit: undefined });
    openPopover();
    const popover = document.querySelector('.animate-popover') as HTMLElement;
    expect(popover.style.maxHeight).toBe('');
    const scroller = popover.querySelector('div.overflow-auto');
    expect(scroller?.className).toContain('max-h-[18.75rem]');
    expect(screen.getAllByRole('option')[0]).toHaveAttribute('aria-setsize', '15');
  });
});

describe('ControlCombobox portal placement', () => {
  const renderInDialog = (portal: boolean) =>
    render(
      <OGDialog open>
        <OGDialogContent>
          <OGDialogTitle>Change project</OGDialogTitle>
          <ControlCombobox
            selectedValue="a"
            displayValue="Option A"
            items={items}
            setValue={() => undefined}
            ariaLabel="Test combobox"
            searchPlaceholder="Search projects"
            isCollapsed={false}
            showCarat
            portal={portal}
          />
        </OGDialogContent>
      </OGDialog>,
    );

  it('portals to the document by default so existing dialogs keep their current placement', () => {
    renderInDialog(true);
    openPopover();

    const dialog = screen.getByRole('dialog', { name: 'Change project' });
    expect(dialog.contains(screen.getByPlaceholderText('Search projects'))).toBe(false);
  });

  it('keeps the popover inside the dialog when portal is false, so its search field stays typeable', () => {
    renderInDialog(false);
    openPopover();

    const dialog = screen.getByRole('dialog', { name: 'Change project' });
    const search = screen.getByPlaceholderText('Search projects');
    expect(dialog.contains(search)).toBe(true);

    fireEvent.change(search, { target: { value: 'Option B' } });
    expect(screen.getByRole('option', { name: 'Option B' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Option A' })).not.toBeInTheDocument();
  });
  it('portals into the dialog outside a clipping scroll region', () => {
    function Harness() {
      const [container, setContainer] = useState<HTMLDivElement | null>(null);
      return (
        <OGDialog open>
          <OGDialogContent ref={setContainer}>
            <OGDialogTitle>Change project</OGDialogTitle>
            <div data-testid="scroller" className="overflow-auto">
              <ControlCombobox
                selectedValue="a"
                items={items}
                setValue={() => undefined}
                ariaLabel="Test combobox"
                searchPlaceholder="Search projects"
                isCollapsed={false}
                portalElement={container}
              />
            </div>
          </OGDialogContent>
        </OGDialog>
      );
    }
    render(<Harness />);
    openPopover();
    const search = screen.getByPlaceholderText('Search projects');
    expect(screen.getByRole('dialog', { name: 'Change project' }).contains(search)).toBe(true);
    expect(screen.getByTestId('scroller').contains(search)).toBe(false);
    fireEvent.change(search, { target: { value: 'Option B' } });
    expect(screen.getByRole('option', { name: 'Option B' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Option A' })).not.toBeInTheDocument();
  });
});

describe('ControlCombobox search actions', () => {
  it('keeps string-label search and selection with custom two-line options', async () => {
    const onSelect = jest.fn();
    render(
      <ControlCombobox
        selectedValue=""
        items={[
          { value: 'a', label: 'Assistant Engineering A123' },
          { value: 'b', label: 'Support Finance A456' },
        ]}
        renderOption={({ value }) => (
          <span>
            <span>{value === 'a' ? 'Assistant' : 'Support'}</span>
            <small>{value === 'a' ? 'Engineering' : 'Finance'}</small>
          </span>
        )}
        optionHeight={52}
        setValue={onSelect}
        ariaLabel="Test combobox"
        searchPlaceholder="Search bots"
        isCollapsed={false}
      />,
    );
    openPopover();
    fireEvent.change(screen.getByPlaceholderText('Search bots'), { target: { value: 'A456' } });
    const option = await screen.findByRole('option', { name: /Support/ });
    expect(screen.queryByRole('option', { name: /Assistant/ })).not.toBeInTheDocument();
    expect(option).toHaveStyle({ height: '52px' });
    fireEvent.click(option);
    expect(onSelect).toHaveBeenCalledWith('b');
  });

  it('renders an actionable filter beside search without selecting an option', () => {
    const onFilter = jest.fn();
    const onSelect = jest.fn();
    render(
      <ControlCombobox
        selectedValue="a"
        items={items}
        setValue={onSelect}
        ariaLabel="Test combobox"
        isCollapsed={false}
        searchActions={<button onClick={onFilter}>My agents</button>}
      />,
    );
    openPopover();
    fireEvent.click(screen.getByRole('button', { name: 'My agents' }));
    expect(onFilter).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.getByRole('combobox', { name: 'Test combobox' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });
});

describe('ControlCombobox search input accessible label', () => {
  it('associates an explicit label with the search input that persists when a value is entered', () => {
    render(
      <ControlCombobox
        selectedValue="a"
        displayValue="Option A"
        items={items}
        setValue={() => undefined}
        ariaLabel="Agent"
        searchPlaceholder="Search agents by name"
        isCollapsed={false}
      />,
    );
    expect(screen.queryByLabelText('Search agents by name')).not.toBeInTheDocument();
    openPopover();

    const search = screen.getByLabelText('Search agents by name');
    expect(search).toBe(screen.getByRole('combobox', { name: 'Search agents by name' }));
    expect(search).toHaveAttribute('placeholder', 'Search agents by name');

    fireEvent.change(search, { target: { value: 'Option B' } });
    expect(search).toHaveValue('Option B');
    expect(screen.getByRole('combobox', { name: 'Search agents by name' })).toBe(search);

    fireEvent.click(screen.getByRole('option', { name: 'Option B' }));
    expect(screen.queryByLabelText('Search agents by name')).not.toBeInTheDocument();
  });

  it('uses searchAriaLabel when provided and falls back to the localized search label when omitted', () => {
    const { rerender } = render(
      <ControlCombobox
        selectedValue="a"
        displayValue="Option A"
        items={items}
        setValue={() => undefined}
        ariaLabel="Version"
        isCollapsed={false}
      />,
    );
    openPopover();

    const fallbackSearch = screen.getByLabelText('com_ui_search');
    expect(fallbackSearch).toBe(screen.getByRole('combobox', { name: 'com_ui_search' }));

    rerender(
      <ControlCombobox
        selectedValue="a"
        displayValue="Option A"
        items={items}
        setValue={() => undefined}
        ariaLabel="Category"
        searchPlaceholder="Search categories..."
        searchAriaLabel="Filter agent categories"
        isCollapsed={false}
      />,
    );

    const customSearch = screen.getByLabelText('Filter agent categories');
    expect(customSearch).toHaveAttribute('placeholder', 'Search categories...');
  });

  it('uses ariaLabelledBy and ariaRequired on the trigger while preserving the popover dialog name', () => {
    render(
      <div>
        <label id="category-label" htmlFor="category-selector">
          Category <span aria-hidden="true">*</span>
        </label>
        <ControlCombobox
          selectId="category-selector"
          selectedValue="a"
          displayValue="Option A"
          items={items}
          setValue={() => undefined}
          ariaLabel="Agent's category selector"
          ariaLabelledBy="category-label"
          ariaRequired={true}
          isCollapsed={false}
        />
      </div>,
    );

    const trigger = screen.getByRole('combobox', { name: 'Category' });
    expect(trigger).toHaveAttribute('id', 'category-selector');
    expect(trigger).toHaveAttribute('aria-required', 'true');
    const label = document.querySelector('label[for="category-selector"]') as HTMLLabelElement;
    expect(label.control).toBe(trigger);

    act(() => {
      trigger.click();
    });
    expect(screen.getByRole('dialog', { name: "Agent's category selector" })).toBeInTheDocument();
  });
});

describe('ControlCombobox long labels', () => {
  const long = 'A project name long enough that the trigger and its option row both truncate it';

  const renderLong = (renderOption?: (item: { label?: string }) => React.ReactNode) =>
    render(
      <ControlCombobox
        selectedValue="a"
        displayValue={long}
        items={[{ label: long, value: 'a', icon: <svg data-testid="option-icon" /> }]}
        renderOption={renderOption}
        setValue={() => undefined}
        ariaLabel="Test combobox"
        SelectIcon={<svg data-testid="trigger-icon" />}
        isCollapsed={false}
        showCarat
      />,
    );

  it('keeps the trigger icon and caret at their size beside a truncated label', () => {
    renderLong();

    const trigger = screen.getByRole('combobox');
    expect(screen.getByTestId('trigger-icon').parentElement).toHaveClass('shrink-0');
    expect(trigger.querySelector('.lucide-chevron-down')).toHaveClass('shrink-0');
  });

  it('keeps an option icon at its size beside a truncated label', () => {
    renderLong();
    openPopover();

    expect(screen.getByTestId('option-icon').parentElement).toHaveClass('shrink-0');
  });

  it('gives a truncated option label its full text as a title', () => {
    renderLong();
    openPopover();

    expect(within(screen.getByRole('option')).getByText(long)).toHaveAttribute('title', long);
  });

  it('leaves the title of a custom option to its renderer', () => {
    renderLong(({ label }) => <span data-testid="custom">{label}</span>);
    openPopover();

    expect(screen.getByTestId('custom').parentElement).not.toHaveAttribute('title');
  });
});
