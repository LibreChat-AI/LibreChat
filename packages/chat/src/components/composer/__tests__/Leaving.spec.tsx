/**
 * @jest-environment jsdom
 */
import React from 'react';
import { render } from '@testing-library/react';
import Leaving from '../Leaving';

describe('Leaving', () => {
  it('removes its temporary line element when settle lands synchronously with zero animations', () => {
    const originalAnimate = Element.prototype.animate;
    const originalMatchMedia = window.matchMedia;
    let finishCopy: (() => void) | undefined;
    Object.defineProperty(Element.prototype, 'animate', {
      configurable: true,
      writable: true,
      value: () => ({
        playState: 'running',
        currentTime: 0,
        cancel: () => undefined,
        effect: { getComputedTiming: () => ({ progress: 0 }) },
        addEventListener: (event: string, listener: () => void) => {
          if (event === 'finish') finishCopy = listener;
        },
      }),
    });
    window.matchMedia = (() => ({ matches: false })) as unknown as typeof window.matchMedia;

    const tree = (call: string | null) => (
      <div data-chat-view="">
        <div data-chat-scroll="">
          <div data-chat-content="" />
        </div>
        <div data-testid="surface">
          <Leaving call={call} scope="chat-1" box="border" />
          <div data-dock="">
            {call != null && (
              <div data-traveller="">
                <p>Waiting question</p>
              </div>
            )}
          </div>
        </div>
      </div>
    );

    try {
      const { container, rerender } = render(tree('ask-1'));
      rerender(tree(null));

      const surface = container.querySelector('[data-testid="surface"]');
      expect(surface?.querySelector('[data-joint-part="line"]')).toBeNull();
      expect(surface?.querySelector('[data-joint-part="leaving"]')).not.toBeNull();

      finishCopy?.();
      expect(surface?.querySelector('[data-joint-part="leaving"]')).toBeNull();
    } finally {
      Object.defineProperty(Element.prototype, 'animate', {
        configurable: true,
        writable: true,
        value: originalAnimate,
      });
      window.matchMedia = originalMatchMedia;
    }
  });
});
