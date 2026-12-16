import React from 'react';
import { Bot } from 'lucide-react';
import { MemoryRouter } from 'react-router-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { Tile } from '../Tile';

describe('Workspace Tile RTL and overflow tooltips', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
  });

  const settle = (ms: number) =>
    act(async () => {
      jest.advanceTimersByTime(ms);
    });

  it('sets dir=auto on titles/descriptions and gates interactive Link tooltip on title overflow', async () => {
    const title = 'نور الهدى عبد الرحمن — مساعد تحليل البيانات المالية للمؤسسات';
    const description = 'Detailed description text';
    render(
      <MemoryRouter>
        <Tile icon={Bot} title={title} description={description} to="/workspace/agents/a1" />
      </MemoryRouter>,
    );

    const link = screen.getByRole('link');
    const titleSpan = screen.getByText(title);
    const descriptionSpan = screen.getByText(description);
    expect(titleSpan).toHaveAttribute('dir', 'auto');
    expect(titleSpan).not.toHaveAttribute('title');
    expect(descriptionSpan).toHaveAttribute('dir', 'auto');
    expect(descriptionSpan).toHaveAttribute('title', description);
    expect(descriptionSpan.parentElement?.className).toContain('line-clamp-2');
    expect(descriptionSpan.parentElement?.className.split(/\s+/)).not.toContain('block');

    // Unclipped title: silent on hover and keyboard focus.
    Object.defineProperty(titleSpan, 'clientWidth', { value: 260, configurable: true });
    Object.defineProperty(titleSpan, 'scrollWidth', { value: 260, configurable: true });
    fireEvent.mouseEnter(link);
    fireEvent.mouseMove(link, { screenX: 10, screenY: 10 });
    await settle(600);
    expect(screen.queryByRole('tooltip')).toBeNull();

    // Clipped title: tooltip shows full title on hover and keyboard focus without adding tab stops.
    Object.defineProperty(titleSpan, 'scrollWidth', { value: 480, configurable: true });
    fireEvent.mouseLeave(link);
    fireEvent.mouseEnter(link);
    fireEvent.mouseMove(link, { screenX: 25, screenY: 10 });
    await settle(600);
    expect(screen.getByRole('tooltip')).toHaveTextContent(title);

    fireEvent.mouseLeave(link);
    fireEvent.keyDown(document.body, { key: 'Tab' });
    act(() => {
      link.focus();
    });
    await settle(100);
    expect(screen.getByRole('tooltip')).toHaveTextContent(title);
    expect(titleSpan).not.toHaveAttribute('tabindex');
  });

  it('supports interactive button tiles with click handling and overflow-gated tooltip', async () => {
    const onClick = jest.fn();
    const title = 'Benachrichtigungseinstellungen — Enterprise Platform Operations';
    render(
      <Tile icon={Bot} title={title} description="Desc" singleLine={true} onClick={onClick} />,
    );

    const button = screen.getByRole('button');
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);

    const titleSpan = screen.getByText(title);
    Object.defineProperty(titleSpan, 'clientWidth', { value: 120, configurable: true });
    Object.defineProperty(titleSpan, 'scrollWidth', { value: 360, configurable: true });
    fireEvent.mouseEnter(button);
    fireEvent.mouseMove(button, { screenX: 40, screenY: 10 });
    await settle(600);
    expect(screen.getByRole('tooltip')).toHaveTextContent(title);
  });

  it('makes non-interactive tile titles keyboard-focusable only while truncated and preserves description title', async () => {
    const originalRO = global.ResizeObserver;
    let resizeCallback: ResizeObserverCallback | undefined;
    global.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }

      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    try {
      const title = 'long_memory_key_with_unbreakable_identifier_suffix';
      const description = 'Remembered value';
      render(<Tile icon={Bot} title={title} description={description} />);

      const titleSpan = screen.getByText(title);
      expect(titleSpan).not.toHaveAttribute('tabindex');
      expect(screen.getByText(description)).toHaveAttribute('title', description);

      Object.defineProperty(titleSpan, 'clientWidth', { value: 110, configurable: true });
      Object.defineProperty(titleSpan, 'scrollWidth', { value: 340, configurable: true });
      act(() => {
        resizeCallback?.([], {} as ResizeObserver);
      });
      expect(titleSpan).toHaveAttribute('tabindex', '0');

      fireEvent.keyDown(document.body, { key: 'Tab' });
      act(() => {
        titleSpan.focus();
      });
      await settle(100);
      expect(screen.getByRole('tooltip')).toHaveTextContent(title);
    } finally {
      global.ResizeObserver = originalRO;
    }
  });
});
