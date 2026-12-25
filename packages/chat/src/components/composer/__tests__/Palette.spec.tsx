/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { PaletteEntryView, PaletteSources } from '../../../react/palette';
import type { ComposerHost } from '../../../react/input';
import type { ComposerPaletteProps } from '../Palette';
import { emptyPaletteSources } from '../../../react/palette';
import { ComposerHostProvider } from '../../../react/input';
import { NO_HOST_BINDINGS } from '../../../core/shortcuts';
import ComposerPalette from '../Palette';

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '/apps/chat',
}));

/**
 * Keyboard and list contract of the package palette. The app host supplies real rows; here the
 * host is a fixture, and the list is the unwindowed fallback so every row is mounted.
 */

const entry = (
  over: Partial<PaletteEntryView> & Pick<PaletteEntryView, 'key'>,
): PaletteEntryView => ({
  itemType: 'tool',
  itemId: over.key,
  label: over.key,
  icon: null,
  section: 'tool',
  active: false,
  onSelect: jest.fn(),
  ...over,
});

const sources: PaletteSources = {
  ...emptyPaletteSources(),
  attachEntries: [
    {
      id: 'local:provider',
      label: 'Upload to Provider',
      primary: true,
      icon: null,
      onSelect: jest.fn(),
    },
  ],
};

const hostWith = (palette: PaletteSources): ComposerHost => ({
  useComposerBindings: () => NO_HOST_BINDINGS,
  useShortcutDisplay: () => '',
  useShortcutAriaKey: () => undefined,
  usePaletteSources: () => palette,
});

const host = hostWith(sources);

const renderPalette = (
  props: Partial<ComposerPaletteProps> = {},
  withHost: ComposerHost = host,
) => {
  const anchor = document.createElement('div');
  const field = document.createElement('textarea');
  field.dataset.testid = 'text-input';
  anchor.appendChild(field);
  document.body.appendChild(anchor);
  const view = render(
    <ComposerHostProvider host={withHost}>
      <ComposerPalette
        index={0}
        conversationId="convo-1"
        conversation={null}
        files={new Map()}
        setFiles={jest.fn()}
        setFilesLoading={jest.fn()}
        canAttach
        entries={[entry({ key: 'web_search', label: 'Web Search' })]}
        anchorRef={{ current: anchor }}
        {...props}
      />
    </ComposerHostProvider>,
  );
  fireEvent.click(screen.getByTestId('composer-palette-button'));
  return { ...view, anchor, field };
};

describe('ComposerPalette', () => {
  beforeEach(() => {
    document.body.replaceChildren();
    document.body.appendChild(document.createElement('main'));
  });

  it('names the grid and moves the active row with the arrows', () => {
    renderPalette();
    const input = screen.getByTestId('composer-palette-search');
    const grid = screen.getByRole('grid', { name: 'com_ui_composer_palette' });

    expect(input).toHaveAttribute('role', 'combobox');
    expect(input).toHaveAttribute('aria-expanded', 'true');
    expect(input).toHaveAttribute('aria-controls', grid.id);
    expect(input.getAttribute('aria-activedescendant')).toBeTruthy();
    expect(
      document.getElementById(input.getAttribute('aria-activedescendant') ?? ''),
    ).toHaveTextContent('Upload to Provider');

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(document.querySelector('[aria-selected="true"]')).toHaveTextContent('Web Search');

    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(document.querySelector('[aria-selected="true"]')).toHaveTextContent(
      'Upload to Provider',
    );
  });

  it('loads saved image thumbnails under the deployment base', () => {
    const filename = 'photo.png';
    const filepath = `/images/user/${filename}`;
    renderPalette(
      {},
      hostWith({
        ...sources,
        recentFiles: [
          {
            user: 'user',
            file_id: 'saved-image',
            filename,
            filepath,
            type: 'image/png',
            bytes: 128,
            embedded: false,
            object: 'file',
            usage: 0,
          },
        ],
      }),
    );

    expect(
      screen.getByText(filename).closest('[role="row"]')?.querySelector('img'),
    ).toHaveAttribute('src', `/apps/chat${filepath}`);
  });

  it('chooses the active row on Enter and says when a search matches nothing', () => {
    const onSelect = jest.fn();
    renderPalette({
      canAttach: false,
      entries: [entry({ key: 'only', label: 'Only Tool', onSelect })],
    });
    const input = screen.getByTestId('composer-palette-search');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledTimes(1);

    fireEvent.change(input, { target: { value: 'nothing matches this' } });
    expect(screen.getByRole('status')).toHaveTextContent('com_ui_composer_no_results');
    expect(input).toHaveAttribute('aria-expanded', 'true');
  });

  it('returns focus to the message field on Escape', async () => {
    const { field } = renderPalette();
    const input = screen.getByTestId('composer-palette-search');
    fireEvent.keyDown(input, { key: 'Escape' });

    await waitFor(() =>
      expect(screen.queryByTestId('composer-palette-search')).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(document.activeElement).toBe(field));
  });

  it('leaves focus on the text field a press outside moved it to', async () => {
    /* On the page before the palette opens: focus on an element added later leaves it open. */
    const other = document.createElement('input');
    document.body.appendChild(other);
    const { field } = renderPalette();
    await screen.findByTestId('composer-palette-search');

    /* The press as a browser orders it: the popover is dismissed on the press itself, and the
       field takes focus afterwards. */
    const pointer = new MouseEvent('pointerdown', { bubbles: true, cancelable: true });
    Object.defineProperty(pointer, 'pointerType', { value: 'mouse' });
    act(() => {
      other.dispatchEvent(pointer);
    });
    fireEvent.mouseDown(other);
    act(() => other.focus());
    fireEvent.click(other);

    await waitFor(() =>
      expect(screen.queryByTestId('composer-palette-search')).not.toBeInTheDocument(),
    );
    await act(() => new Promise((resolve) => window.requestAnimationFrame(resolve)));
    expect(document.activeElement).toBe(other);
    expect(document.activeElement).not.toBe(field);
  });

  it('leaves the keys of an IME composition to the composition', () => {
    const picked = jest.fn();
    renderPalette({
      canAttach: false,
      entries: [
        entry({ key: 'a', label: 'Alpha' }),
        entry({ key: 'b', label: 'Bravo', onSelect: picked }),
      ],
    });
    const input = screen.getByTestId('composer-palette-search');
    const active = () => document.querySelector('[aria-selected="true"]');

    fireEvent.keyDown(input, { key: 'ArrowDown', isComposing: true });
    expect(active()).toHaveTextContent('Alpha');
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    expect(picked).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(active()).toHaveTextContent('Bravo');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(picked).toHaveBeenCalledTimes(1);
  });

  describe('without a windowed list', () => {
    const tools = Array.from({ length: 20 }, (_, i) =>
      entry({ key: `tool-${i}`, label: `Tool ${i}` }),
    );
    const scrolled: Element[] = [];

    beforeEach(() => {
      scrolled.length = 0;
      HTMLElement.prototype.scrollIntoView = jest.fn(function scrollIntoView(this: Element) {
        scrolled.push(this);
      });
    });

    afterEach(() => {
      Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
    });

    it('bounds a long list and scrolls the active row into view', () => {
      renderPalette({ canAttach: false, entries: tools });
      const grid = screen.getByRole('grid', { name: 'com_ui_composer_palette' });
      expect(grid.style.height).toBe('300px');
      expect(grid).toHaveClass('overflow-y-auto');

      fireEvent.keyDown(screen.getByTestId('composer-palette-search'), { key: 'ArrowDown' });
      const active = document.querySelector('[aria-selected="true"]');
      expect(active).toHaveTextContent('Tool 1');
      expect(scrolled).toContain(active);
    });

    it('lists a long section whole when the host has no dialog for it', () => {
      const skills = Array.from({ length: 8 }, (_, i) =>
        entry({ key: `skill-${i}`, label: `Skill ${i}`, section: 'skill' }),
      );
      renderPalette({ canAttach: false, entries: skills });

      expect(document.querySelectorAll('[data-row-key^="skill-"]')).toHaveLength(8);
      expect(screen.queryByRole('button', { name: /show_all/ })).not.toBeInTheDocument();
    });

    it('draws no favorite control and ignores the shortcut where the host stores none', () => {
      const toggleFavorite = jest.fn();
      renderPalette(
        { canAttach: false },
        hostWith({ ...sources, favorites: false, toggleFavorite }),
      );
      const search = screen.getByTestId('composer-palette-search');
      /* fireEvent returns false when the key was cancelled, which would swallow the browser's own
         bookmark shortcut. */
      expect(fireEvent.keyDown(search, { key: 'd', ctrlKey: true })).toBe(true);
      expect(fireEvent.keyDown(search, { key: 'd', metaKey: true })).toBe(true);

      expect(screen.queryByRole('button', { name: 'com_ui_favorite' })).not.toBeInTheDocument();
      expect(toggleFavorite).not.toHaveBeenCalled();
      expect(screen.getByText('com_ui_composer_palette_help_basic')).toBeInTheDocument();
    });

    it('draws the star and takes the shortcut where the host stores favorites', () => {
      const toggleFavorite = jest.fn();
      renderPalette(
        { canAttach: false },
        hostWith({ ...sources, favorites: true, toggleFavorite }),
      );
      const search = screen.getByTestId('composer-palette-search');
      expect(fireEvent.keyDown(search, { key: 'd', ctrlKey: true })).toBe(false);
      expect(fireEvent.keyDown(search, { key: 'd', metaKey: true })).toBe(false);

      expect(screen.getByRole('button', { name: 'com_ui_favorite' })).toBeInTheDocument();
      expect(toggleFavorite).toHaveBeenCalledTimes(2);
      expect(screen.getByText('com_ui_composer_palette_help')).toBeInTheDocument();
    });

    it('draws a pin toggle only on rows the host can pin, and stores the flipped pin', () => {
      const onPinChange = jest.fn();
      const onSelect = jest.fn();
      const memory = (pinned: boolean) =>
        entry({ key: 'memory', label: 'Memory', pinned, onPinChange, onSelect });
      const skill = entry({ key: 'skill-a', label: 'Skill A', section: 'skill' });
      const { rerender, anchor } = renderPalette({
        canAttach: false,
        entries: [memory(false), skill],
      });

      const pin = screen.getByRole('button', { name: 'com_ui_pin_var' });
      expect(pin).toHaveAttribute('aria-pressed', 'false');
      expect(pin.closest('[data-row-key]')).toHaveAttribute('data-row-key', 'memory');
      fireEvent.click(pin);
      expect(onPinChange).toHaveBeenCalledWith(true);

      rerender(
        <ComposerHostProvider host={host}>
          <ComposerPalette
            index={0}
            conversationId="convo-1"
            conversation={null}
            files={new Map()}
            setFiles={jest.fn()}
            setFilesLoading={jest.fn()}
            canAttach={false}
            entries={[memory(true), skill]}
            anchorRef={{ current: anchor }}
          />
        </ComposerHostProvider>,
      );
      const pressed = screen.getByRole('button', { name: 'com_ui_pin_var' });
      expect(pressed).toHaveAttribute('aria-pressed', 'true');
      fireEvent.click(pressed);
      expect(onPinChange).toHaveBeenLastCalledWith(false);
      /* Storing the pin neither turns the tool on nor off. */
      expect(onSelect).not.toHaveBeenCalled();
    });

    it('draws a section pin on its header, kept while every row of it is a favorite', () => {
      const onPinChange = jest.fn();
      const server = entry({ key: 'mcp:github', label: 'Github', section: 'mcp' });
      renderPalette(
        { canAttach: false, entries: [server] },
        hostWith({
          ...sources,
          favorites: true,
          favoriteKeys: new Set(['mcp:github']),
          catalogs: ['mcp'],
          pins: { mcp: { pinned: false, onPinChange } },
        }),
      );

      const header = screen.getByRole('columnheader', { name: 'com_ui_composer_mcp' });
      const pin = screen.getByRole('button', { name: 'com_ui_pin_var' });
      expect(pin.closest('[role="row"]')).toBe(header.closest('[role="row"]'));
      expect(pin).toHaveAttribute('aria-pressed', 'false');
      fireEvent.click(pin);
      expect(onPinChange).toHaveBeenCalledWith(true);
      expect(server.onSelect).not.toHaveBeenCalled();

      /* A search drops a section none of whose own rows match, pin and all. */
      fireEvent.change(screen.getByTestId('composer-palette-search'), {
        target: { value: 'git' },
      });
      expect(
        screen.queryByRole('columnheader', { name: 'com_ui_composer_mcp' }),
      ).not.toBeInTheDocument();
    });

    it('draws no section header for a section the host does not pin once its rows are favorites', () => {
      renderPalette(
        {
          canAttach: false,
          entries: [entry({ key: 'mcp:github', label: 'Github', section: 'mcp' })],
        },
        hostWith({ ...sources, favorites: true, favoriteKeys: new Set(['mcp:github']) }),
      );

      expect(
        screen.queryByRole('columnheader', { name: 'com_ui_composer_mcp' }),
      ).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'com_ui_pin_var' })).not.toBeInTheDocument();
    });

    it('keeps the cap and the Show all button where the host has the dialog', () => {
      const skills = Array.from({ length: 8 }, (_, i) =>
        entry({ key: `skill-${i}`, label: `Skill ${i}`, section: 'skill' }),
      );
      renderPalette(
        { canAttach: false, entries: skills },
        hostWith({ ...sources, catalogs: ['skill'] }),
      );

      expect(document.querySelectorAll('[data-row-key^="skill-"]')).toHaveLength(5);
      expect(
        screen.getByRole('button', { name: 'com_ui_composer_show_all_label' }),
      ).toBeInTheDocument();
    });
  });

  describe('truncated entry descriptions', () => {
    const LONG_DESCRIPTION =
      'Allows searching the university website, directory, and course catalog across departments';

    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      act(() => {
        jest.runOnlyPendingTimers();
      });
      jest.useRealTimers();
    });

    const settle = (ms: number) =>
      act(async () => {
        jest.advanceTimersByTime(ms);
      });

    const setOverflow = (el: HTMLElement, truncated: boolean) => {
      Object.defineProperty(el, 'clientWidth', { value: 200, configurable: true });
      Object.defineProperty(el, 'scrollWidth', {
        value: truncated ? 420 : 120,
        configurable: true,
      });
      Object.defineProperty(el, 'clientHeight', { value: 16, configurable: true });
      Object.defineProperty(el, 'scrollHeight', { value: 16, configurable: true });
    };

    it('reveals truncated descriptions on hover without adding a tab stop or swallowing clicks', async () => {
      const onSelect = jest.fn();
      renderPalette({
        canAttach: false,
        entries: [
          entry({
            key: 'mcp:uni-search',
            itemType: 'mcp',
            section: 'mcp',
            label: 'Uni Search',
            description: LONG_DESCRIPTION,
            onSelect,
          }),
        ],
      });

      const desc = screen.getByText(LONG_DESCRIPTION);
      expect(desc).not.toHaveAttribute('tabindex');

      setOverflow(desc, false);
      fireEvent.mouseEnter(desc);
      fireEvent.mouseMove(desc, { screenX: 20, screenY: 20 });
      await settle(1000);
      expect(screen.queryByRole('tooltip')).toBeNull();

      fireEvent.mouseLeave(desc);
      setOverflow(desc, true);
      fireEvent.mouseEnter(desc);
      fireEvent.mouseMove(desc, { screenX: 40, screenY: 40 });
      await settle(600);
      expect(screen.getByRole('tooltip')).toHaveTextContent(LONG_DESCRIPTION);

      fireEvent.click(desc);
      expect(onSelect).toHaveBeenCalledTimes(1);
    });

    it('wraps descriptions to two lines with taller rows on mobile viewports', () => {
      const originalMatchMedia = window.matchMedia;
      window.matchMedia = jest.fn((query: string) => ({
        matches: query.includes('max-width: 767px'),
        media: query,
        onchange: null,
        addListener: jest.fn(),
        removeListener: jest.fn(),
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
        dispatchEvent: jest.fn(),
      })) as unknown as typeof window.matchMedia;

      try {
        renderPalette({
          canAttach: false,
          entries: [
            entry({
              key: 'mcp:uni-search',
              itemType: 'mcp',
              section: 'mcp',
              label: 'Uni Search',
              description: LONG_DESCRIPTION,
            }),
          ],
        });

        const desc = screen.getByText(LONG_DESCRIPTION);
        expect(desc).toHaveClass('line-clamp-2', 'whitespace-normal');
        expect(desc.closest('[role="row"]')).toHaveStyle({ height: '62px' });
      } finally {
        window.matchMedia = originalMatchMedia;
      }
    });
  });

  describe('upload disclosure collapse interruption and reduced motion', () => {
    const multiAttachHost = hostWith({
      ...emptyPaletteSources(),
      attachEntries: [
        {
          id: 'local:provider',
          label: 'Upload to Provider',
          primary: true,
          icon: null,
          onSelect: jest.fn(),
        },
        {
          id: 'local:search',
          label: 'Upload for File Search',
          primary: false,
          icon: null,
          onSelect: jest.fn(),
        },
      ],
    });

    const originalMatchMedia = window.matchMedia;

    afterEach(() => {
      window.matchMedia = originalMatchMedia;
      jest.useRealTimers();
    });

    it('cancels an in-flight collapse when reopened before the row fade finishes', () => {
      jest.useFakeTimers();
      renderPalette({}, multiAttachHost);

      const moreRow = () => document.querySelector('[data-row-key="attach:more"]') as HTMLElement;
      expect(screen.queryByText('Upload for File Search')).not.toBeInTheDocument();

      fireEvent.click(moreRow());
      expect(screen.getByText('Upload for File Search')).toBeInTheDocument();

      // Begin collapsing (110ms fade-out)
      fireEvent.click(moreRow());
      const departingRow = document.querySelector('[data-row-key="local:search"]');
      expect(departingRow).toHaveClass('animate-composer-palette-row-out');

      // Interrupt mid-collapse to reopen
      act(() => {
        jest.advanceTimersByTime(40);
      });
      fireEvent.click(moreRow());

      // Advance well past the original 110ms collapse timer
      act(() => {
        jest.advanceTimersByTime(200);
      });

      expect(screen.getByText('Upload for File Search')).toBeInTheDocument();
      expect(document.querySelector('[data-row-key="local:search"]')).not.toHaveClass(
        'animate-composer-palette-row-out',
      );
      expect(document.querySelector('.composer-palette-rows')).toBeNull();
      expect(document.querySelector('.composer-palette-instant')).toBeNull();
    });

    it('collapses secondary upload options immediately under prefers-reduced-motion', () => {
      window.matchMedia = jest.fn((query: string) => ({
        matches: query.includes('prefers-reduced-motion'),
        media: query,
        onchange: null,
        addListener: jest.fn(),
        removeListener: jest.fn(),
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
        dispatchEvent: jest.fn(),
      })) as unknown as typeof window.matchMedia;

      renderPalette({}, multiAttachHost);
      const moreRow = () => document.querySelector('[data-row-key="attach:more"]') as HTMLElement;

      fireEvent.click(moreRow());
      expect(screen.getByText('Upload for File Search')).toBeInTheDocument();

      fireEvent.click(moreRow());
      expect(screen.queryByText('Upload for File Search')).not.toBeInTheDocument();
      expect(document.querySelector('.animate-composer-palette-row-out')).toBeNull();
    });
  });
});
