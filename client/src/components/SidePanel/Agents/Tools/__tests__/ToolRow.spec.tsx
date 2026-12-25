import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { AgentItem, McpItem } from '../items/types';
import ToolRow from '../ToolRow';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

const item: McpItem = {
  kind: 'mcp',
  id: 'mcp-server',
  name: 'MCP server',
  description: '',
  iconKey: 'mcp',
  server: {
    serverName: 'mcp-server',
    tools: [],
    isConfigured: true,
    isConnected: true,
    metadata: {},
  } as never,
  toolCount: 0,
};

describe('ToolRow', () => {
  test('MCP action icons keep their color while hovered', () => {
    render(<ToolRow item={item} onInfo={jest.fn()} onRemove={jest.fn()} />);

    expect(screen.getByRole('button', { name: 'com_ui_tools_configure' })).toHaveClass(
      'hover:text-text-secondary',
    );
    expect(screen.getByRole('button', { name: 'com_ui_tools_remove' })).toHaveClass(
      'hover:text-text-secondary',
    );
  });

  test('shows the choice of an item that cannot be removed', () => {
    render(
      <ToolRow
        item={{
          kind: 'builtin',
          id: 'memory',
          name: 'com_ui_memory',
          description: 'com_agents_memory_info',
          detail: 'com_agents_memory_access_read',
          iconKey: 'memory',
        }}
        onInfo={jest.fn()}
      />,
    );

    expect(screen.getByText('com_agents_memory_access_read')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_tools_configure' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_tools_remove' })).toBeNull();
  });

  describe('MCP server description', () => {
    const LONG_DESCRIPTION =
      'Search issues, pull requests, repositories, and workflow runs across your organization';

    let resizeCallbacks: Array<() => void> = [];
    const OriginalResizeObserver = global.ResizeObserver;

    beforeEach(() => {
      jest.useFakeTimers();
      resizeCallbacks = [];
      global.ResizeObserver = class {
        private callback: ResizeObserverCallback;

        constructor(callback: ResizeObserverCallback) {
          this.callback = callback;
        }

        observe(target: Element) {
          resizeCallbacks.push(() =>
            this.callback([{ target } as ResizeObserverEntry], this as unknown as ResizeObserver),
          );
        }

        unobserve() {}

        disconnect() {}
      } as unknown as typeof ResizeObserver;
    });

    afterEach(() => {
      act(() => {
        jest.runOnlyPendingTimers();
      });
      jest.useRealTimers();
      global.ResizeObserver = OriginalResizeObserver;
    });

    const setOverflow = (el: HTMLElement, truncated: boolean) => {
      Object.defineProperty(el, 'clientWidth', { value: 160, configurable: true });
      Object.defineProperty(el, 'scrollWidth', {
        value: truncated ? 340 : 110,
        configurable: true,
      });
      Object.defineProperty(el, 'clientHeight', { value: 16, configurable: true });
      Object.defineProperty(el, 'scrollHeight', { value: 16, configurable: true });
    };

    const settle = (ms: number) =>
      act(async () => {
        jest.advanceTimersByTime(ms);
      });

    test('renders an MCP server description and omits blank descriptions and non-MCP descriptions', () => {
      const { rerender } = render(
        <ToolRow
          item={{ ...item, description: 'Read and search GitHub issues' }}
          onInfo={jest.fn()}
          onRemove={jest.fn()}
        />,
      );
      expect(screen.getByText('Read and search GitHub issues')).toBeInTheDocument();

      rerender(
        <ToolRow item={{ ...item, description: '   ' }} onInfo={jest.fn()} onRemove={jest.fn()} />,
      );
      expect(screen.queryByText('Read and search GitHub issues')).not.toBeInTheDocument();

      const toolItem: AgentItem = {
        kind: 'tool',
        id: 'dalle',
        name: 'DALL-E',
        description: 'Generate images from text',
        iconKey: 'tool',
        plugin: {} as never,
      };
      rerender(<ToolRow item={toolItem} onInfo={jest.fn()} onRemove={jest.fn()} />);
      expect(screen.queryByText('Generate images from text')).not.toBeInTheDocument();
    });

    test('reveals a truncated MCP description in a tooltip on hover and focus, and omits both when it fits', async () => {
      render(
        <ToolRow
          item={{ ...item, description: LONG_DESCRIPTION }}
          onInfo={jest.fn()}
          onRemove={jest.fn()}
        />,
      );
      const desc = screen.getByText(LONG_DESCRIPTION);

      setOverflow(desc, false);
      act(() => resizeCallbacks.forEach((cb) => cb()));
      expect(desc).not.toHaveAttribute('tabindex');
      fireEvent.mouseEnter(desc);
      fireEvent.mouseMove(desc, { screenX: 20, screenY: 20 });
      await settle(1000);
      expect(screen.queryByRole('tooltip')).toBeNull();

      setOverflow(desc, true);
      act(() => resizeCallbacks.forEach((cb) => cb()));
      expect(desc).toHaveAttribute('tabindex', '0');

      fireEvent.mouseEnter(desc);
      fireEvent.mouseMove(desc, { screenX: 40, screenY: 40 });
      await settle(600);
      expect(screen.getByRole('tooltip')).toHaveTextContent(LONG_DESCRIPTION);

      fireEvent.mouseLeave(desc);
      await settle(200);

      fireEvent.keyDown(document.body, { key: 'Tab' });
      act(() => desc.focus());
      await settle(50);
      expect(screen.getByRole('tooltip')).toHaveTextContent(LONG_DESCRIPTION);
    });
  });
});
