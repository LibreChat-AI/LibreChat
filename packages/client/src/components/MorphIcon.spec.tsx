import React from 'react';
import { canonicalD } from 'morphicons/dom';
import { Check, Copy, Download } from 'lucide';
import { render } from '@testing-library/react';
import { MorphIcon } from './MorphIcon';

describe('MorphIcon state changes', () => {
  /** Queues animation frames so a test can step through a morph one frame at a time. */
  const queueFrames = () => {
    const frames: FrameRequestCallback[] = [];
    let now = 0;
    const raf = jest.spyOn(window, 'requestAnimationFrame').mockImplementation((frame) => {
      frames.push(frame);
      return frames.length;
    });
    const step = (ms: number) => {
      now += ms;
      frames.splice(0).forEach((frame) => frame(now));
      return frames.length > 0;
    };
    return { raf, step };
  };

  it('morphs into the new icon and comes to rest on it', () => {
    const { raf, step } = queueFrames();
    try {
      const { container, rerender } = render(<MorphIcon icon={Copy} />);
      const shape = () => container.querySelector('path')?.getAttribute('d');

      rerender(<MorphIcon icon={Check} />);
      step(0);
      step(48);
      expect(shape()).not.toBe(canonicalD(Copy));
      expect(shape()).not.toBe(canonicalD(Check));

      for (let frame = 0; frame < 120; frame++) {
        if (!step(16)) {
          break;
        }
      }
      expect(shape()).toBe(canonicalD(Check));
      // At rest no frame stays queued, so a settled icon costs nothing.
      expect(step(16)).toBe(false);
    } finally {
      raf.mockRestore();
    }
  });

  it('swaps instantly when the user prefers reduced motion', () => {
    const { raf } = queueFrames();
    const matchMedia = window.matchMedia;
    window.matchMedia = jest.fn().mockImplementation((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      media: query,
    }));
    try {
      const { container, rerender } = render(<MorphIcon icon={Copy} />);
      rerender(<MorphIcon icon={Check} />);
      expect(container.querySelector('path')).toHaveAttribute('d', canonicalD(Check));
      expect(raf).not.toHaveBeenCalled();
    } finally {
      window.matchMedia = matchMedia;
      raf.mockRestore();
    }
  });
});

/**
 * Migrated call sites rely on MorphIcon hiding itself from assistive technology
 * by default, the way the lucide icons it replaced were explicitly marked
 * `aria-hidden`. Guard that contract so a library change cannot silently expose
 * every decorative icon as a redundant graphic.
 */
describe('MorphIcon accessibility defaults', () => {
  it('hides the icon from assistive technology when no label is given', () => {
    const { container } = render(<MorphIcon icon={Download} size={16} />);
    const svg = container.querySelector('svg');

    expect(svg).toHaveAttribute('aria-hidden', 'true');
    expect(svg).not.toHaveAttribute('role');
  });

  it('exposes the icon as a titled image when a label is given', () => {
    const { container } = render(<MorphIcon icon={Download} size={16} label="Download" />);
    const svg = container.querySelector('svg');

    expect(svg).toHaveAttribute('role', 'img');
    expect(svg).not.toHaveAttribute('aria-hidden');
    expect(container.querySelector('title')).toHaveTextContent('Download');
  });
});
