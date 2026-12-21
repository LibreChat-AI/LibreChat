import React, { useRef, useState } from 'react';
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import type { PaletteEntry } from '~/hooks/Input/usePaletteEntries';
import type { Dictation } from '~/hooks/Input/useDictation';
import Bar, { ChipModes } from '../Bar';

let mockEntries: PaletteEntry[] = [];
let mockMcpPinned = true;
const mockSetMcpPinned = jest.fn();

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, options?: Record<string, string | number>) =>
    options ? `${key}:${options['0']}` : key,
}));

jest.mock('~/Providers', () => ({
  useBadgeRowContext: () => ({
    mcpServerManager: {
      isPinned: mockMcpPinned,
      setIsPinned: mockSetMcpPinned,
      getConfigDialogProps: () => undefined,
    },
  }),
}));

jest.mock('~/hooks/Input/usePaletteEntries', () => ({
  __esModule: true,
  default: () => ({ entries: mockEntries }),
}));

jest.mock('~/hooks/Input/useToolFavorites', () => ({
  __esModule: true,
  default: () => ({ keys: new Set<string>(), toggleFavorite: jest.fn(), isFavorite: () => false }),
}));

jest.mock('~/hooks/MCP/useMCPRefresh', () => ({
  useMCPRefresh: jest.fn(),
}));

jest.mock('../Thinking', () => ({ __esModule: true, default: () => null }));
jest.mock('../../TokenUsage', () => ({ __esModule: true, default: () => null }));
jest.mock('../../Palette', () => ({ __esModule: true, default: () => null }));
jest.mock('~/components/MCP/MCPConfigDialog', () => ({ __esModule: true, default: () => null }));

describe('ChipModes', () => {
  it('keeps a portaled menu choice from reaching the composer', async () => {
    const user = userEvent.setup();
    const onComposerClick = jest.fn();
    const onSelect = jest.fn();
    render(
      <div onClick={onComposerClick}>
        <ChipModes modes={[{ id: 'high', label: 'High', active: false, onSelect }]} />
      </div>,
    );

    await user.click(screen.getByRole('button', { name: 'com_ui_mode' }));
    onComposerClick.mockClear();
    await user.click(screen.getByRole('menuitemradio', { name: 'High' }));

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onComposerClick).not.toHaveBeenCalled();
  });
});

describe('Bar tool chip order', () => {
  const widthByLabel: Record<string, number> = {
    com_ui_mcp_servers: 130,
    'Web Search': 115,
    'Run Code': 95,
    'File Search': 110,
    Skills: 75,
    Memory: 85,
    Artifacts: 95,
    'GitHub Enterprise MCP': 220,
  };
  let offsetWidthDescriptor: PropertyDescriptor | undefined;

  beforeAll(() => {
    offsetWidthDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      get(this: HTMLElement) {
        const label = this.getAttribute('aria-label');
        if (label == null) {
          return 0;
        }
        const base = widthByLabel[label] ?? 90;
        if (label === 'Artifacts' && this.textContent?.includes('Custom')) {
          return 210;
        }
        if (label === 'Artifacts' && this.textContent?.includes('Default')) {
          return 185;
        }
        return base;
      },
    });
  });

  afterAll(() => {
    if (offsetWidthDescriptor) {
      Object.defineProperty(HTMLElement.prototype, 'offsetWidth', offsetWidthDescriptor);
    } else {
      delete (HTMLElement.prototype as { offsetWidth?: number }).offsetWidth;
    }
  });

  beforeEach(() => {
    mockMcpPinned = true;
    mockEntries = [];
  });

  const idleDictation: Dictation = {
    active: false,
    transcribing: false,
    elapsed: 0,
    unavailable: null,
    startDisabled: false,
    start: jest.fn(),
    stopToComposer: jest.fn(),
    stopAndSend: jest.fn(),
    cancel: jest.fn(),
  };

  interface HarnessProps {
    pinnedBuiltins: string[];
    initialActive?: string[];
  }

  function BarHarness({ pinnedBuiltins, initialActive = [] }: HarnessProps) {
    const anchorRef = useRef<HTMLDivElement>(null);
    const [active, setActive] = useState<Set<string>>(() => new Set(initialActive));
    const [artifactMode, setArtifactMode] = useState<'default' | 'custom'>('default');

    const toggle = (id: string) => {
      setActive((prev) => {
        const next = new Set(prev);
        if (next.has(id)) {
          next.delete(id);
        } else {
          next.add(id);
        }
        return next;
      });
    };

    const pinned = new Set(pinnedBuiltins);
    const builtin = (id: string, label: string, modes?: PaletteEntry['modes']): PaletteEntry => ({
      key: `builtin:${id}`,
      itemType: 'builtin',
      itemId: id,
      label,
      icon: null,
      section: 'tool',
      active: active.has(id),
      pinned: pinned.has(id),
      onSelect: () => toggle(id),
      modes,
    });

    const artifactsActive = active.has('artifacts');
    mockEntries = [
      builtin('web_search', 'Web Search'),
      builtin('execute_code', 'Run Code'),
      builtin('file_search', 'File Search'),
      builtin('skills', 'Skills'),
      builtin('memory', 'Memory'),
      builtin(
        'artifacts',
        'Artifacts',
        artifactsActive
          ? [
              {
                id: 'default',
                label: 'Default',
                active: artifactMode === 'default',
                onSelect: () => setArtifactMode('default'),
              },
              {
                id: 'custom',
                label: 'Custom',
                active: artifactMode === 'custom',
                onSelect: () => setArtifactMode('custom'),
              },
            ]
          : undefined,
      ),
      {
        key: 'mcp:github',
        itemType: 'mcp',
        itemId: 'github',
        label: 'GitHub Enterprise MCP',
        icon: null,
        section: 'mcp',
        active: active.has('mcp:github'),
        pinned: false,
        onSelect: () => toggle('mcp:github'),
      },
    ];

    return (
      <div ref={anchorRef}>
        <button
          type="button"
          data-testid="palette-toggle-web-search"
          onClick={() => toggle('web_search')}
        />
        <button
          type="button"
          data-testid="palette-toggle-artifacts"
          onClick={() => toggle('artifacts')}
        />
        <button
          type="button"
          data-testid="palette-toggle-mcp"
          onClick={() => toggle('mcp:github')}
        />
        <Bar
          index={0}
          disabled={false}
          conversationId="new"
          conversation={null}
          files={new Map()}
          setFiles={jest.fn()}
          setFilesLoading={jest.fn()}
          canAttach={false}
          anchorRef={anchorRef}
          showTools={true}
          isSubmitting={false}
          showSpeech={false}
          speechDisabled={true}
          hasAddedConversation={false}
          actionSlot={null}
          dictation={idleDictation}
        />
      </div>
    );
  }

  const chipOrder = () =>
    screen.getAllByRole('listitem').map((item) => item.getAttribute('aria-label'));

  it('keeps pinned badge order stable when toggling Artifacts and every other pinned tool', async () => {
    const user = userEvent.setup();
    render(
      <BarHarness
        pinnedBuiltins={[
          'web_search',
          'execute_code',
          'file_search',
          'skills',
          'memory',
          'artifacts',
        ]}
      />,
    );

    const expected = [
      'com_ui_mcp_servers',
      'Web Search',
      'Run Code',
      'File Search',
      'Skills',
      'Memory',
      'Artifacts',
    ];
    expect(chipOrder()).toEqual(expected);

    /* Turning on Artifacts mounts its mode switcher and makes it the widest chip in the row. */
    await user.click(screen.getByRole('button', { name: 'Artifacts' }));
    expect(chipOrder()).toEqual(expected);

    /* Switching Artifacts modes changes the chip width again. */
    await user.click(screen.getByRole('button', { name: 'com_ui_mode_value:Default' }));
    await user.click(screen.getByRole('menuitemradio', { name: 'Custom' }));
    expect(chipOrder()).toEqual(expected);

    /* Toggling every other pinned tool on and off keeps every chip in its slot. */
    for (const label of ['Web Search', 'Run Code', 'File Search', 'Skills', 'Memory']) {
      await user.click(screen.getByRole('button', { name: label }));
      expect(chipOrder()).toEqual(expected);
      await user.click(screen.getByRole('button', { name: label }));
      expect(chipOrder()).toEqual(expected);
    }

    await user.click(screen.getByRole('button', { name: 'Artifacts' }));
    expect(chipOrder()).toEqual(expected);
  });

  it('keeps pinned badges ahead of unpinned active tools and wide MCP servers', async () => {
    const user = userEvent.setup();
    render(<BarHarness pinnedBuiltins={['file_search', 'skills', 'artifacts']} />);

    const pinned = ['com_ui_mcp_servers', 'File Search', 'Skills', 'Artifacts'];
    expect(chipOrder()).toEqual(pinned);

    /* Turning on an unpinned tool and a wider MCP server appends them without shifting pinned chips. */
    await user.click(screen.getByTestId('palette-toggle-web-search'));
    expect(chipOrder()).toEqual([...pinned, 'Web Search']);

    await user.click(screen.getByTestId('palette-toggle-mcp'));
    expect(chipOrder()).toEqual([...pinned, 'Web Search', 'GitHub Enterprise MCP']);

    /* Toggling pinned Artifacts on still keeps it in its pinned slot. */
    await user.click(screen.getByRole('button', { name: 'Artifacts' }));
    expect(chipOrder()).toEqual([...pinned, 'Web Search', 'GitHub Enterprise MCP']);

    /* Turning off unpinned tools leaves pinned badges untouched. */
    await user.click(screen.getByRole('button', { name: 'Web Search' }));
    await user.click(screen.getByRole('button', { name: 'GitHub Enterprise MCP' }));
    expect(chipOrder()).toEqual(pinned);
  });

  it('keeps unpinned active badges in stable order when no badges are pinned', async () => {
    const user = userEvent.setup();
    mockMcpPinned = false;
    render(<BarHarness pinnedBuiltins={[]} initialActive={['web_search', 'artifacts']} />);

    expect(chipOrder()).toEqual(['Web Search', 'Artifacts']);

    await user.click(screen.getByRole('button', { name: 'com_ui_mode_value:Default' }));
    await user.click(screen.getByRole('menuitemradio', { name: 'Custom' }));
    expect(chipOrder()).toEqual(['Web Search', 'Artifacts']);

    await user.click(screen.getByTestId('palette-toggle-mcp'));
    expect(chipOrder()).toEqual(['Web Search', 'Artifacts', 'GitHub Enterprise MCP']);

    await user.click(screen.getByRole('button', { name: 'Artifacts' }));
    expect(chipOrder()).toEqual(['Web Search', 'GitHub Enterprise MCP']);

    await user.click(screen.getByTestId('palette-toggle-artifacts'));
    expect(chipOrder()).toEqual(['Web Search', 'Artifacts', 'GitHub Enterprise MCP']);
  });
});
