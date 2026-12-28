import React from 'react';
import '@testing-library/jest-dom';
import DOMPurify from 'dompurify';
import * as Ariakit from '@ariakit/react';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react';
import { TooltipAnchor } from './Tooltip';

/** Counts the sanitizers built: the default export is both an instance and their factory. */
jest.mock('dompurify', () => {
  const actual = jest.requireActual('dompurify');
  const factory = jest.fn((...args: unknown[]) => actual(...args));
  return { __esModule: true, default: Object.assign(factory, actual) };
});

describe('TooltipAnchor', () => {
  /**
   * Message rows mount hundreds of anchors in one commit, and a long thread keeps thousands
   * mounted. An anchor nobody has touched is its element and nothing else: no tooltip store,
   * no timer, no listener on the document.
   */
  describe('an anchor that has not been used', () => {
    /** Counts the anchor element's renders through the element it is told to render. */
    const renders = { count: 0 };
    const Probe = React.forwardRef<HTMLButtonElement, React.ComponentProps<'button'>>(
      function Probe(props, ref) {
        renders.count += 1;
        return <button type="button" ref={ref} {...props} />;
      },
    );

    beforeEach(() => {
      renders.count = 0;
    });

    test.each(['top', 'right'] as const)('mounts a %s anchor with no tooltip behind it', (side) => {
      const store = jest.spyOn(Ariakit, 'useTooltipStore');
      const listen = jest.spyOn(document, 'addEventListener');
      const timers = jest.spyOn(window, 'setTimeout');
      try {
        render(
          <TooltipAnchor description="Once" aria-label="Once" side={side} render={<Probe />} />,
        );

        expect(screen.getByLabelText('Once')).toBeInTheDocument();
        expect(store).not.toHaveBeenCalled();
        expect(timers).not.toHaveBeenCalled();
        expect(listen.mock.calls.map(([type]) => type)).not.toContain('mouseleave');
      } finally {
        store.mockRestore();
        listen.mockRestore();
        timers.mockRestore();
      }
    });

    test('adds nothing to the document for each further anchor once one has been used', async () => {
      render(<TooltipAnchor description="First" aria-label="First" />);
      const first = screen.getByLabelText('First');
      fireEvent.mouseEnter(first);
      fireEvent.mouseMove(first);
      await screen.findByRole('tooltip', undefined, { timeout: 3000 });

      const listen = jest.spyOn(document, 'addEventListener');
      try {
        render(
          <>
            <TooltipAnchor description="Second" aria-label="Second" />
            <TooltipAnchor description="Third" aria-label="Third" />
          </>,
        );
        fireEvent.mouseEnter(screen.getByLabelText('Second'));
        fireEvent.mouseEnter(screen.getByLabelText('Third'));
        expect(listen.mock.calls.map(([type]) => type)).not.toContain('mouseleave');
      } finally {
        listen.mockRestore();
      }
    });

    test('builds no sanitizer for plain descriptions, and one for every tooltip with markup', async () => {
      const built = DOMPurify as unknown as jest.Mock;
      built.mockClear();
      const plain = render(
        <>
          <TooltipAnchor description="Copy" aria-label="Copy" />
          <TooltipAnchor description="Edit" aria-label="Edit" />
        </>,
      );
      fireEvent.mouseEnter(screen.getByLabelText('Copy'));
      fireEvent.mouseEnter(screen.getByLabelText('Edit'));
      expect(built).not.toHaveBeenCalled();
      plain.unmount();

      render(
        <>
          <TooltipAnchor description='<a href="/docs">Docs</a>' aria-label="Docs" enableHTML />
          <TooltipAnchor description="<b>Bold</b><script>x</script>" aria-label="Bold" enableHTML />
        </>,
      );
      /** Not until a tooltip with markup is about to be shown. */
      expect(built).not.toHaveBeenCalled();

      fireEvent.mouseEnter(screen.getByLabelText('Bold'));
      const anchor = screen.getByLabelText('Docs');
      fireEvent.mouseEnter(anchor);
      fireEvent.mouseMove(anchor);
      const tooltip = await screen.findByRole('tooltip', undefined, { timeout: 3000 });
      /** The sanitizer is the module's, so this holds for the first markup this file renders. */
      expect(built).toHaveBeenCalledTimes(1);
      const link = tooltip.querySelector('a');
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    });

    test('renders the anchor once more for its first use and not again as the tooltip opens', async () => {
      render(<TooltipAnchor description="Opens" aria-label="Opens" render={<Probe />} />);

      const anchor = screen.getByLabelText('Opens');
      const mounted = renders.count;
      fireEvent.mouseEnter(anchor);
      fireEvent.mouseMove(anchor);
      expect(renders.count).toBe(mounted + 1);

      expect(await screen.findByRole('tooltip', undefined, { timeout: 3000 })).toHaveTextContent(
        'Opens',
      );
      expect(renders.count).toBe(mounted + 1);
      /** The element is the one that was hovered: nothing was swapped under the pointer. */
      expect(screen.getByLabelText('Opens')).toBe(anchor);
    });
  });

  describe('virtual focus', () => {
    test('shows and hides for virtual-focused combobox anchors via aria-activedescendant', async () => {
      render(
        <Ariakit.ComboboxProvider defaultOpen>
          <Ariakit.Combobox aria-label="Search items" />
          <Ariakit.ComboboxPopover>
            <TooltipAnchor
              description="Virtual item"
              tabIndex={-1}
              render={<Ariakit.ComboboxItem value="virtual-item" />}
            >
              Virtual item
            </TooltipAnchor>
            <Ariakit.ComboboxItem value="plain-item">Plain item</Ariakit.ComboboxItem>
          </Ariakit.ComboboxPopover>
        </Ariakit.ComboboxProvider>,
      );

      const combobox = await screen.findByRole('combobox', { name: 'Search items' });
      const virtualOption = await screen.findByRole('option', { name: 'Virtual item' });
      act(() => combobox.focus());
      fireEvent.keyDown(combobox, { key: 'ArrowDown' });

      expect(document.activeElement).toBe(combobox);
      expect(combobox).toHaveAttribute('aria-activedescendant', virtualOption.id);
      const tooltip = await screen.findByRole('tooltip');
      expect(tooltip).toHaveTextContent('Virtual item');
      expect(tooltip).toHaveAttribute('data-open', 'true');

      fireEvent.keyDown(combobox, { key: 'ArrowDown' });
      await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
    });
  });

  describe('showing and hiding', () => {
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

    test('shows after the delay when the pointer moves over the anchor', async () => {
      render(<TooltipAnchor description="Hovered" aria-label="Hovered" />);
      const anchor = screen.getByLabelText('Hovered');
      fireEvent.mouseEnter(anchor);
      fireEvent.mouseMove(anchor);
      await settle(200);
      expect(screen.queryByRole('tooltip')).toBeNull();

      await settle(400);
      expect(screen.getByRole('tooltip')).toHaveTextContent('Hovered');
    });

    /** A pointer that comes to rest on the anchor: it enters and moves in the same instant,
     *  before the first use has mounted anything, and does not move again. */
    test('shows for a pointer that moved onto the anchor once and stopped', async () => {
      render(<TooltipAnchor description="Rested" aria-label="Rested" />);
      const anchor = screen.getByLabelText('Rested');
      act(() => {
        fireEvent.mouseEnter(anchor);
        fireEvent.mouseMove(anchor);
      });

      await settle(600);
      expect(screen.getByRole('tooltip')).toHaveTextContent('Rested');
    });

    test('stays hidden for hover and keyboard focus while the anchor is not enabled', async () => {
      render(<TooltipAnchor description="Labeled" aria-label="Labeled" enabled={false} />);
      const anchor = screen.getByLabelText('Labeled');
      act(() => {
        fireEvent.mouseEnter(anchor);
        fireEvent.mouseMove(anchor);
      });
      fireEvent.keyDown(document.body, { key: 'Tab' });
      act(() => anchor.focus());

      await settle(800);
      expect(screen.queryByRole('tooltip')).toBeNull();
    });

    test('drops an open tooltip when the anchor stops being enabled', async () => {
      const { rerender } = render(<TooltipAnchor description="Labeled" aria-label="Labeled" />);
      const anchor = screen.getByLabelText('Labeled');
      act(() => {
        fireEvent.mouseEnter(anchor);
        fireEvent.mouseMove(anchor);
      });
      await settle(600);
      expect(screen.getByRole('tooltip')).toHaveTextContent('Labeled');

      rerender(<TooltipAnchor description="Labeled" aria-label="Labeled" enabled={false} />);
      await settle(300);
      expect(screen.queryByRole('tooltip')).toBeNull();
    });

    test('does not show for a pointer that entered, moved once and left at once', async () => {
      render(<TooltipAnchor description="Passing" aria-label="Passing" />);
      const anchor = screen.getByLabelText('Passing');
      act(() => {
        fireEvent.mouseEnter(anchor);
        fireEvent.mouseMove(anchor);
        fireEvent.mouseLeave(anchor);
      });

      await settle(1000);
      expect(screen.queryByRole('tooltip')).toBeNull();
    });

    test('does not show for a press that comes before the delay is up', async () => {
      render(<TooltipAnchor description="Pressed" aria-label="Pressed" />);
      const anchor = screen.getByLabelText('Pressed');
      fireEvent.mouseEnter(anchor);
      fireEvent.mouseMove(anchor);
      await settle(200);
      fireEvent.click(anchor);

      await settle(1000);
      expect(screen.queryByRole('tooltip')).toBeNull();
    });

    test('does not show once the pointer has left', async () => {
      render(<TooltipAnchor description="Left" aria-label="Left" />);
      const anchor = screen.getByLabelText('Left');
      fireEvent.mouseEnter(anchor);
      fireEvent.mouseMove(anchor);
      fireEvent.mouseLeave(anchor);

      await settle(1000);
      expect(screen.queryByRole('tooltip')).toBeNull();
    });

    test('stays away on hover when the caller says so', async () => {
      render(<TooltipAnchor description="Quiet" aria-label="Quiet" showOnHover={false} />);
      const anchor = screen.getByLabelText('Quiet');
      fireEvent.mouseEnter(anchor);
      fireEvent.mouseMove(anchor);

      await settle(1000);
      expect(screen.queryByRole('tooltip')).toBeNull();
    });

    test('shows at once for keyboard focus, on the anchor that was untouched until then', async () => {
      render(<TooltipAnchor description="Focused" aria-label="Focused" render={<button />} />);
      const anchor = screen.getByLabelText('Focused');
      fireEvent.keyDown(document.body, { key: 'Tab' });
      act(() => anchor.focus());

      await settle(50);
      expect(screen.getByRole('tooltip')).toHaveTextContent('Focused');
      expect(document.activeElement).toBe(anchor);
    });

    test('shows the next tooltip without its delay while one is on screen', async () => {
      render(
        <>
          <TooltipAnchor description="One" aria-label="One" />
          <TooltipAnchor description="Two" aria-label="Two" />
        </>,
      );
      const one = screen.getByLabelText('One');
      fireEvent.mouseEnter(one);
      fireEvent.mouseMove(one);
      await settle(600);
      const firstTooltip = screen.getByRole('tooltip');
      expect(firstTooltip).toHaveTextContent('One');

      const two = screen.getByLabelText('Two');
      fireEvent.mouseLeave(one);
      act(() => {
        fireEvent.mouseEnter(two);
        fireEvent.mouseMove(two);
      });
      await settle(50);
      const tips = screen.getAllByRole('tooltip');
      expect(tips).toHaveLength(1);
      expect(tips[0]).toHaveTextContent('Two');
    });

    test('opens keyboard-focused tooltips and cold hover tooltips', async () => {
      render(
        <TooltipAnchor description="Toggle" aria-label="Toggle" side="right" render={<button />} />,
      );
      const anchor = screen.getByLabelText('Toggle');
      fireEvent.keyDown(document.body, { key: 'Tab' });
      act(() => anchor.focus());
      await settle(50);

      const focusedTip = screen.getByRole('tooltip');
      expect(focusedTip).toHaveTextContent('Toggle');
      expect(focusedTip.getAttribute('data-side')).toMatch(/^(top|bottom|left|right)$/);

      fireEvent.keyDown(anchor, { key: 'Escape' });
      await settle(50);
      expect(screen.queryByRole('tooltip')).toBeNull();

      // Wait past skipTimeout so the subsequent pointer hover is cold.
      await settle(400);
      fireEvent.mouseMove(document.body);
      fireEvent.mouseEnter(anchor);
      fireEvent.mouseMove(anchor);
      await settle(600);
      const coldTip = screen.getByRole('tooltip');
      expect(coldTip).toHaveTextContent('Toggle');
    });

    test('unmounts a keyboard-focused tooltip immediately on blur without overlapping the next focused tooltip', async () => {
      render(
        <>
          <TooltipAnchor description="First" aria-label="First" render={<button />} />
          <TooltipAnchor description="Second" aria-label="Second" render={<button />} />
        </>,
      );
      const first = screen.getByLabelText('First');
      const second = screen.getByLabelText('Second');

      fireEvent.keyDown(document.body, { key: 'Tab' });
      act(() => first.focus());
      await settle(16);
      expect(screen.getByRole('tooltip')).toHaveTextContent('First');

      act(() => second.focus());
      await settle(16);
      const tips = screen.getAllByRole('tooltip');
      expect(tips).toHaveLength(1);
      expect(tips[0]).toHaveTextContent('Second');
      expect(tips[0]).not.toHaveAttribute('inert');
      await settle(50);
    });

    test('sets data-side from actual placement including clipped-edge flips', async () => {
      const clientWidth = jest
        .spyOn(document.documentElement, 'clientWidth', 'get')
        .mockReturnValue(1024);
      const clientHeight = jest
        .spyOn(document.documentElement, 'clientHeight', 'get')
        .mockReturnValue(768);
      const rectSpy = jest
        .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
        .mockImplementation(function (this: HTMLElement) {
          if (
            this.getAttribute('role') === 'tooltip' ||
            this.querySelector('[role="tooltip"]') != null
          ) {
            return new DOMRect(0, 0, 120, 32);
          }
          if (this.getAttribute('aria-label') === 'Clipped') {
            return new DOMRect(400, 4, 40, 32);
          }
          return new DOMRect(400, 300, 40, 32);
        });
      try {
        const right = render(<TooltipAnchor description="Right" aria-label="Right" side="right" />);
        const rightAnchor = screen.getByLabelText('Right');
        fireEvent.mouseEnter(rightAnchor);
        fireEvent.mouseMove(rightAnchor);
        await settle(600);
        expect(screen.getByRole('tooltip')).toHaveAttribute('data-side', 'right');
        right.unmount();

        const left = render(<TooltipAnchor description="Left" aria-label="Left" side="left" />);
        const leftAnchor = screen.getByLabelText('Left');
        fireEvent.mouseEnter(leftAnchor);
        fireEvent.mouseMove(leftAnchor);
        await settle(600);
        expect(screen.getByRole('tooltip')).toHaveAttribute('data-side', 'left');
        left.unmount();

        render(<TooltipAnchor description="Clipped" aria-label="Clipped" side="top" />);
        const clippedAnchor = screen.getByLabelText('Clipped');
        fireEvent.mouseEnter(clippedAnchor);
        fireEvent.mouseMove(clippedAnchor);
        await settle(600);
        expect(screen.getByRole('tooltip')).toHaveAttribute('data-side', 'bottom');
      } finally {
        rectSpy.mockRestore();
        clientWidth.mockRestore();
        clientHeight.mockRestore();
      }
    });
  });

  describe('zIndex', () => {
    /** Lets a tooltip clear a host layer above the stylesheet's default (150). */
    test('applies the zIndex prop to the tooltip popup', async () => {
      render(
        <TooltipAnchor description="Layered" zIndex={250} aria-label="Layered" tabIndex={0}>
          <span>icon</span>
        </TooltipAnchor>,
      );

      const anchor = screen.getByLabelText('Layered');
      fireEvent.mouseEnter(anchor);
      fireEvent.mouseMove(anchor);

      const tooltip = await screen.findByRole('tooltip', undefined, { timeout: 3000 });
      expect(tooltip).toHaveStyle({ zIndex: '250' });
    });
  });

  describe('role="button" keyboard activation', () => {
    /** Renders a non-native element, so Enter and Space must both be handled (WCAG 2.1.1). */
    const renderButtonAnchor = (onClick: jest.Mock) => {
      render(
        <TooltipAnchor
          role="button"
          tabIndex={0}
          description="Do the thing"
          aria-label="Do the thing"
          onClick={onClick}
        >
          <span>icon</span>
        </TooltipAnchor>,
      );
      return screen.getByLabelText('Do the thing');
    };

    test('activates on Enter', () => {
      const onClick = jest.fn();
      const anchor = renderButtonAnchor(onClick);

      fireEvent.keyDown(anchor, { key: 'Enter' });

      expect(onClick).toHaveBeenCalledTimes(1);
    });

    test('activates on Space', () => {
      const onClick = jest.fn();
      const anchor = renderButtonAnchor(onClick);

      fireEvent.keyDown(anchor, { key: ' ' });

      expect(onClick).toHaveBeenCalledTimes(1);
    });

    test('ignores repeated Space keydowns from a held key', () => {
      const onClick = jest.fn();
      const anchor = renderButtonAnchor(onClick);

      fireEvent.keyDown(anchor, { key: ' ' });
      fireEvent.keyDown(anchor, { key: ' ', repeat: true });
      fireEvent.keyDown(anchor, { key: ' ', repeat: true });

      expect(onClick).toHaveBeenCalledTimes(1);
    });

    test('ignores repeated Enter keydowns from a held key', () => {
      const onClick = jest.fn();
      const anchor = renderButtonAnchor(onClick);

      fireEvent.keyDown(anchor, { key: 'Enter' });
      fireEvent.keyDown(anchor, { key: 'Enter', repeat: true });

      expect(onClick).toHaveBeenCalledTimes(1);
    });

    test('prevents default on Space so the page does not scroll', () => {
      const onClick = jest.fn();
      const anchor = renderButtonAnchor(onClick);

      const notCancelled = fireEvent.keyDown(anchor, { key: ' ', cancelable: true });

      expect(notCancelled).toBe(false);
    });

    test('still prevents default on repeated Space keydowns', () => {
      const onClick = jest.fn();
      const anchor = renderButtonAnchor(onClick);

      fireEvent.keyDown(anchor, { key: ' ' });
      const notCancelled = fireEvent.keyDown(anchor, {
        key: ' ',
        repeat: true,
        cancelable: true,
      });

      expect(notCancelled).toBe(false);
      expect(onClick).toHaveBeenCalledTimes(1);
    });

    test('ignores unrelated keys', () => {
      const onClick = jest.fn();
      const anchor = renderButtonAnchor(onClick);

      fireEvent.keyDown(anchor, { key: 'a' });
      fireEvent.keyDown(anchor, { key: 'Escape' });

      expect(onClick).not.toHaveBeenCalled();
    });

    test('does not synthesize activation without role="button"', () => {
      const onClick = jest.fn();
      render(
        <TooltipAnchor description="Plain" aria-label="Plain" onClick={onClick}>
          <span>icon</span>
        </TooltipAnchor>,
      );

      fireEvent.keyDown(screen.getByLabelText('Plain'), { key: 'Enter' });
      fireEvent.keyDown(screen.getByLabelText('Plain'), { key: ' ' });

      expect(onClick).not.toHaveBeenCalled();
    });

    test('defaults tabIndex to 0 when role is button', () => {
      render(
        <TooltipAnchor role="button" description="Focusable" aria-label="Focusable">
          <span>icon</span>
        </TooltipAnchor>,
      );

      expect(screen.getByLabelText('Focusable')).toHaveAttribute('tabindex', '0');
    });

    test('preserves an explicit tabIndex for role-button anchors', () => {
      render(
        <TooltipAnchor role="button" tabIndex={-1} description="Deferred" aria-label="Deferred">
          <span>icon</span>
        </TooltipAnchor>,
      );

      expect(screen.getByLabelText('Deferred')).toHaveAttribute('tabindex', '-1');
    });
  });

  describe('consumer onKeyDown', () => {
    test('is invoked rather than silently overridden', () => {
      const onKeyDown = jest.fn();
      render(
        <TooltipAnchor
          role="button"
          tabIndex={0}
          description="Chained"
          aria-label="Chained"
          onKeyDown={onKeyDown}
        >
          <span>icon</span>
        </TooltipAnchor>,
      );

      fireEvent.keyDown(screen.getByLabelText('Chained'), { key: 'Enter' });

      expect(onKeyDown).toHaveBeenCalledTimes(1);
    });

    test('can suppress the built-in activation via preventDefault', () => {
      const onClick = jest.fn();
      render(
        <TooltipAnchor
          role="button"
          tabIndex={0}
          description="Suppressed"
          aria-label="Suppressed"
          onClick={onClick}
          onKeyDown={(event) => event.preventDefault()}
        >
          <span>icon</span>
        </TooltipAnchor>,
      );

      fireEvent.keyDown(screen.getByLabelText('Suppressed'), { key: 'Enter' });

      expect(onClick).not.toHaveBeenCalled();
    });
  });

  describe('an anchor that moves under its open tooltip', () => {
    test('takes the tooltip with it', async () => {
      render(<TooltipAnchor description="Rides" aria-label="Rides" side="left" />);
      const anchor = screen.getByLabelText('Rides');
      let left = 180;
      const box = jest
        .spyOn(anchor, 'getBoundingClientRect')
        .mockImplementation(() => new DOMRect(left, 10, 36, 36));
      try {
        fireEvent.mouseEnter(anchor);
        fireEvent.mouseMove(anchor);
        const tooltip = await screen.findByRole('tooltip', undefined, { timeout: 3000 });
        const popup = tooltip.parentElement as HTMLElement;
        await waitFor(() => expect(popup.style.transform).toContain('translate3d(176px'));

        left = 500;

        await waitFor(() => expect(popup.style.transform).toContain('translate3d(496px'));
      } finally {
        box.mockRestore();
      }
    });
  });
});
