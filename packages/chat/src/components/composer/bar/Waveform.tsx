import { memo, useRef, useEffect } from 'react';
import { cn } from '@librechat/client';
import type { NamedExoticComponent } from 'react';
import useReducedMotion from '../../../react/motion';
import useAudioLevels from '../../../react/levels';
import useElementSize from '../../../react/size';

/** One loudness sample per this many ms; each becomes a bar. */
const SAMPLE_MS = 55;
const BAR_WIDTH = 3;
/** One bar and the gap after it, in px. */
const BAR_PITCH = 5;
/** Silence still reads as a live line rather than as nothing. */
const MIN_BAR_PX = 3;
/** A frame this late (a backgrounded tab) restarts the clock instead of
 *  replaying every missed sample at once. */
const MAX_CATCH_UP_MS = 500;
const THEME_COLOR_ATTRIBUTES = ['class', 'style', 'data-theme', 'data-theme-disabled'];
const COLOR_MEDIA_QUERIES = [
  '(prefers-color-scheme: dark)',
  '(prefers-contrast: more)',
  '(forced-colors: active)',
];

interface WaveformHistory {
  levels: Float32Array;
  head: number;
  count: number;
}

interface WaveformProps {
  /** Whether the microphone is running; the levels are sampled from here. */
  active: boolean;
  className?: string;
}

/**
 * Live microphone trace. Drawn on a canvas from an animation-frame loop, so
 * the bars glide left continuously between samples instead of stepping once
 * per sample, and nothing re-renders while it runs: the whole trace lives in
 * this effect. Newest on the right, as many bars as the width holds. Reduced
 * motion steps directly at the sample cadence instead of redrawing every frame.
 *
 * The bar color is the element's own `text-text-primary`, cached and refreshed
 * when theme/style attributes or color media queries change.
 */
function Waveform({ active, className }: WaveformProps): React.JSX.Element {
  const read = useAudioLevels(active);
  const reducedMotion = useReducedMotion();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const historyRef = useRef<WaveformHistory | null>(null);
  const { ref, width, height } = useElementSize<HTMLDivElement>();

  useEffect(() => {
    if (!active) {
      historyRef.current = null;
      return;
    }
    const canvas = canvasRef.current;
    const context = canvas?.getContext('2d');
    if (canvas == null || context == null || width === 0 || height === 0) {
      return;
    }
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    context.setTransform(ratio, 0, 0, ratio, 0, 0);

    const capacity = Math.ceil(width / BAR_PITCH) + 2;
    const levels = new Float32Array(capacity);
    let head = 0;
    let count = 0;

    const previous = historyRef.current;
    if (previous != null && previous.count > 0) {
      const keep = Math.min(previous.count, capacity);
      const prevCap = previous.levels.length;
      for (let i = 0; i < keep; i++) {
        const age = keep - 1 - i;
        levels[i] = previous.levels[(previous.head - 1 - age + prevCap) % prevCap];
      }
      head = keep % capacity;
      count = keep;
    }
    const history: WaveformHistory = { levels, head, count };
    historyRef.current = history;

    let color = getComputedStyle(canvas).color;
    let colorDirty = false;
    let sampledAt = performance.now();
    let frame = 0;
    let timer = 0;
    let disposed = false;

    const pushSample = () => {
      levels[head] = read() ?? 0;
      head = (head + 1) % capacity;
      if (count < capacity) {
        count += 1;
      }
      history.head = head;
      history.count = count;
    };

    const render = (progress: number) => {
      if (colorDirty) {
        color = getComputedStyle(canvas).color;
        colorDirty = false;
      }
      context.clearRect(0, 0, width, height);
      context.fillStyle = color;
      context.beginPath();
      for (let age = 0; age < capacity; age++) {
        const x = width - BAR_WIDTH - (age - 1 + progress) * BAR_PITCH;
        if (x > width) {
          continue;
        }
        if (x < -BAR_WIDTH) {
          break;
        }
        const index = (head - 1 - age + capacity) % capacity;
        const barHeight = Math.max(MIN_BAR_PX, levels[index] * height);
        context.roundRect(x, (height - barHeight) / 2, BAR_WIDTH, barHeight, BAR_WIDTH / 2);
      }
      context.fill();
    };

    const invalidateColor = () => {
      if (disposed) {
        return;
      }
      colorDirty = true;
      if (reducedMotion) {
        render(1);
      }
    };

    const doc = canvas.ownerDocument;
    const colorTargets = new Set<Element>(
      [
        doc.documentElement,
        doc.body,
        canvas.closest('[data-theme-scope]'),
        canvas.parentElement,
        canvas,
      ].filter((element): element is Element => element != null),
    );
    const themeObserver =
      typeof MutationObserver === 'function' ? new MutationObserver(invalidateColor) : null;
    if (themeObserver != null) {
      for (const target of colorTargets) {
        themeObserver.observe(target, {
          attributes: true,
          attributeFilter: THEME_COLOR_ATTRIBUTES,
        });
      }
    }

    const mediaCleanups: Array<() => void> = [];
    if (typeof window.matchMedia === 'function') {
      for (const query of COLOR_MEDIA_QUERIES) {
        const list = window.matchMedia(query);
        if (typeof list?.addEventListener === 'function') {
          list.addEventListener('change', invalidateColor);
          mediaCleanups.push(() => list.removeEventListener('change', invalidateColor));
        }
      }
    }

    if (reducedMotion) {
      render(1);
      const stepReduced = () => {
        if (disposed) {
          return;
        }
        const now = performance.now();
        if (now - sampledAt > MAX_CATCH_UP_MS) {
          sampledAt = now - SAMPLE_MS;
        }
        let sampled = false;
        while (now - sampledAt >= SAMPLE_MS) {
          sampledAt += SAMPLE_MS;
          pushSample();
          sampled = true;
        }
        if (sampled || colorDirty) {
          render(1);
        }
        const remaining = Math.max(1, Math.ceil(SAMPLE_MS - (now - sampledAt)));
        timer = window.setTimeout(stepReduced, remaining);
      };
      timer = window.setTimeout(stepReduced, SAMPLE_MS);
    } else {
      const draw = (now: number) => {
        if (disposed) {
          return;
        }
        if (now - sampledAt > MAX_CATCH_UP_MS) {
          sampledAt = now;
        }
        while (now - sampledAt >= SAMPLE_MS) {
          sampledAt += SAMPLE_MS;
          pushSample();
        }
        /* How far the newest bar has slid in since it was sampled. */
        const progress = (now - sampledAt) / SAMPLE_MS;
        render(progress);
        frame = requestAnimationFrame(draw);
      };
      frame = requestAnimationFrame(draw);
    }

    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
      themeObserver?.disconnect();
      for (const cleanup of mediaCleanups) {
        cleanup();
      }
      context.clearRect(0, 0, width, height);
    };
  }, [active, width, height, read, reducedMotion]);

  return (
    <div ref={ref} aria-hidden="true" className={cn('overflow-hidden', className)}>
      <canvas ref={canvasRef} className="text-text-primary block h-full w-full" />
    </div>
  );
}

const MemoWaveform: NamedExoticComponent<WaveformProps> = memo(Waveform);

export default MemoWaveform;
