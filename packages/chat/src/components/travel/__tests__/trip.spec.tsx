/**
 * @jest-environment jsdom
 */
import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { Provider as JotaiProvider, createStore } from 'jotai';
import travel, { isStill, settle, sightOf } from '../trip';
import { LANDED, isMoving } from '../../../react/travel';
import { seatsAtom } from '../../../react/seats';
import Traveller from '../Traveller';
import place from '../place';
import Seated from '../Seat';

beforeAll(() => {
  if (typeof globalThis.CSS === 'undefined') {
    Object.assign(globalThis, { CSS: { escape: (value: string) => value } });
  }
});

describe('travel primitives', () => {
  it('clears the traveling state immediately when a move produces no animations', () => {
    const originalAnimate = Element.prototype.animate;
    Object.defineProperty(Element.prototype, 'animate', {
      configurable: true,
      writable: true,
      value: () => ({
        playState: 'running',
        currentTime: 0,
        cancel: () => undefined,
        effect: { getComputedTiming: () => ({ progress: 0 }) },
      }),
    });
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = (() => ({ matches: false })) as unknown as typeof window.matchMedia;

    let landed = 0;
    const onLand = () => {
      landed += 1;
    };
    document.addEventListener(LANDED, onLand);
    const { container } = render(
      <div data-chat-view="">
        <div data-chat-scroll="">
          <div data-chat-content="" />
        </div>
      </div>,
    );

    try {
      let ran = false;
      travel({
        call: 'call-none',
        inside: false,
        change: () => {
          ran = true;
        },
      });
      expect(ran).toBe(true);
      expect(isMoving()).toBe(false);
      expect(landed).toBe(1);
      expect(container.querySelector('[data-travel-stage]')).toBeNull();
    } finally {
      document.removeEventListener(LANDED, onLand);
      Object.defineProperty(Element.prototype, 'animate', {
        configurable: true,
        writable: true,
        value: originalAnimate,
      });
      window.matchMedia = originalMatchMedia;
    }
  });

  it('lands synchronously when prefers-reduced-motion is active', () => {
    const originalAnimate = Element.prototype.animate;
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(Element.prototype, 'animate', {
      configurable: true,
      writable: true,
      value: () => {
        throw new Error('animate must not run under reduced motion');
      },
    });
    window.matchMedia = ((query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
    })) as unknown as typeof window.matchMedia;

    let landed = 0;
    const onLand = () => {
      landed += 1;
    };
    document.addEventListener(LANDED, onLand);
    render(
      <div data-chat-view="">
        <div data-chat-scroll="">
          <div data-chat-content="" />
        </div>
      </div>,
    );

    try {
      expect(isStill()).toBe(true);
      let changed = false;
      travel({
        call: 'call-reduced',
        inside: true,
        change: () => {
          changed = true;
        },
      });
      expect(changed).toBe(true);
      expect(isMoving()).toBe(false);
      expect(landed).toBe(1);
    } finally {
      document.removeEventListener(LANDED, onLand);
      Object.defineProperty(Element.prototype, 'animate', {
        configurable: true,
        writable: true,
        value: originalAnimate,
      });
      window.matchMedia = originalMatchMedia;
    }
  });

  it('preserves focus, text selection, and inner scroll position when reparenting a card', () => {
    const from = document.createElement('div');
    const to = document.createElement('div');
    const card = document.createElement('div');
    const scroller = document.createElement('div');
    const input = document.createElement('textarea');
    input.value = 'keep selection';
    scroller.append(input);
    card.append(scroller);
    from.append(card);
    document.body.append(from, to);

    try {
      scroller.scrollTop = 42;
      input.focus();
      input.setSelectionRange(5, 14);

      place(card, to);

      expect(card.parentElement).toBe(to);
      expect(document.activeElement).toBe(input);
      expect(input.selectionStart).toBe(5);
      expect(input.selectionEnd).toBe(14);
      expect(scroller.scrollTop).toBe(42);
    } finally {
      from.remove();
      to.remove();
    }
  });

  it('registers a chat seat and moves a Traveller card into it without remounting', () => {
    const store = createStore();
    const fieldHost = document.createElement('div');
    document.body.append(fieldHost);

    try {
      function Harness({ inSeat }: { inSeat: boolean }) {
        const seat = store.get(seatsAtom).get('call-1') ?? null;
        return (
          <div data-chat-view="">
            <Seated call="call-1">
              <span>Tool row</span>
            </Seated>
            <Traveller home={inSeat ? seat : fieldHost}>
              <input aria-label="draft" defaultValue="typed once" />
            </Traveller>
          </div>
        );
      }

      const { rerender } = render(
        <JotaiProvider store={store}>
          <Harness inSeat={false} />
        </JotaiProvider>,
      );

      const input = screen.getByLabelText<HTMLInputElement>('draft');
      input.value = 'kept across move';
      expect(store.get(seatsAtom).get('call-1')).toBeInstanceOf(HTMLElement);

      act(() => {
        rerender(
          <JotaiProvider store={store}>
            <Harness inSeat={true} />
          </JotaiProvider>,
        );
      });

      expect(screen.getByLabelText<HTMLInputElement>('draft')).toBe(input);
      expect(input.value).toBe('kept across move');
      expect(store.get(seatsAtom).get('call-1')?.contains(input)).toBe(true);
    } finally {
      fieldHost.remove();
    }
  });

  it('reports whether settle ran and emits LANDED synchronously when zero animations start', () => {
    const originalAnimate = Element.prototype.animate;
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(Element.prototype, 'animate', {
      configurable: true,
      writable: true,
      value: () => ({
        playState: 'running',
        currentTime: 0,
        cancel: () => undefined,
        effect: { getComputedTiming: () => ({ progress: 0 }) },
      }),
    });
    window.matchMedia = (() => ({ matches: false })) as unknown as typeof window.matchMedia;

    const { unmount } = render(
      <div data-chat-view="">
        <div data-chat-scroll="">
          <div data-chat-content="" />
        </div>
      </div>,
    );
    let landed = 0;
    const onLand = () => {
      landed += 1;
    };
    document.addEventListener(LANDED, onLand);

    try {
      const sight = sightOf('call-settle');
      expect(sight).not.toBeNull();
      expect(settle('call-settle', sight!)).toBe(true);
      expect(landed).toBe(1);
      unmount();
      expect(settle('call-settle', sight!)).toBe(false);
      expect(landed).toBe(1);
    } finally {
      document.removeEventListener(LANDED, onLand);
      Object.defineProperty(Element.prototype, 'animate', {
        configurable: true,
        writable: true,
        value: originalAnimate,
      });
      window.matchMedia = originalMatchMedia;
    }
  });
});
