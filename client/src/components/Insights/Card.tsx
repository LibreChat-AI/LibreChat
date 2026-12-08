import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { InfoHoverCard } from '@librechat/client';
import type { VersionMark } from './versions';
import { useElementSize, useLocalize } from '~/hooks';
import { tagAnchor, visibleTags } from './versions';
import { formatDateWithFormatter } from './dates';
import { formatMetric } from './format';
import { Panel } from './Panel';
import { cn } from '~/utils';

type SparklinePoint = { date: string; value: number };

export type KpiCardData = {
  id:
    | 'conversations'
    | 'users'
    | 'messages'
    | 'tokens'
    | 'responses'
    | 'spend'
    | 'completed'
    | 'failed'
    | 'interrupted'
    | 'thumbs-up'
    | 'thumbs-down';
  title: string;
  description?: string;
  value: number;
  format?: 'currency';
  sparkline: SparklinePoint[];
};

const tagAlignment = { start: '', center: '-translate-x-1/2', end: '-translate-x-full' };

function Sparkline({
  values,
  label,
  locale,
  format,
  versionMarks,
}: {
  values: SparklinePoint[];
  label: string;
  locale: string;
  format?: 'currency';
  versionMarks?: VersionMark[];
}) {
  const patternId = useId().replace(/:/g, '');
  const tooltipId = useId();
  const [activeIndex, setActiveIndex] = useState<number>();
  const { ref: sizeRef, width: chartWidth } = useElementSize<HTMLDivElement>();
  const [bounds, setBounds] = useState<{ width: number; height: number } | null>(null);
  const chartRef = useRef<HTMLDivElement | null>(null);
  const boundsRef = useRef<{ left: number; width: number; height: number } | null>(null);
  const frameRef = useRef<number | null>(null);
  const pointerXRef = useRef<number>(0);

  const { points, line, area } = useMemo(() => {
    if (values.length < 2) {
      return { points: [], line: '', area: '' };
    }
    const maximum = Math.max(0, ...values.map((point) => point.value)) || 1;
    const computed = values.map((point, index) => ({
      ...point,
      x: (index / (values.length - 1)) * 300,
      y: 52 - (point.value / maximum) * 46,
    }));
    return {
      points: computed,
      line: computed.map((point) => `${point.x},${point.y}`).join(' '),
      area: `M 0 56 L ${computed.map((point) => `${point.x} ${point.y}`).join(' L ')} L 300 56 Z`,
    };
  }, [values]);

  const formatter = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        timeZone: 'UTC',
      }),
    [locale],
  );

  const setChart = useCallback(
    (node: HTMLDivElement | null) => {
      chartRef.current = node;
      sizeRef(node);
    },
    [sizeRef],
  );

  useEffect(
    () => () => {
      if (frameRef.current != null) {
        window.cancelAnimationFrame(frameRef.current);
      }
    },
    [],
  );

  useEffect(() => {
    if (activeIndex == null || typeof ResizeObserver === 'undefined') {
      return;
    }
    const node = chartRef.current;
    if (!node) {
      return;
    }
    const observer = new ResizeObserver(() => {
      const rect = node.getBoundingClientRect();
      const measured = { left: rect.left, width: rect.width, height: rect.height };
      boundsRef.current = measured;
      setBounds((current) =>
        current && current.width === measured.width && current.height === measured.height
          ? current
          : { width: measured.width, height: measured.height },
      );
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [activeIndex]);

  if (points.length < 2) {
    return <div className="mt-2 h-14" />;
  }

  const measureBounds = (element: HTMLDivElement) => {
    const rect = element.getBoundingClientRect();
    const measured = { left: rect.left, width: rect.width, height: rect.height };
    boundsRef.current = measured;
    setBounds((current) =>
      current && current.width === measured.width && current.height === measured.height
        ? current
        : { width: measured.width, height: measured.height },
    );
    return measured;
  };

  const clearPendingFrame = () => {
    if (frameRef.current != null) {
      window.cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
  };

  const handleMouseMove = (event: React.MouseEvent<HTMLDivElement>) => {
    pointerXRef.current = event.clientX;
    if (frameRef.current != null) {
      return;
    }
    const element = event.currentTarget;
    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = null;
      const currentBounds =
        boundsRef.current && boundsRef.current.width > 0
          ? boundsRef.current
          : measureBounds(element);
      if (currentBounds.width <= 0) {
        return;
      }
      const ratio = Math.max(
        0,
        Math.min(1, (pointerXRef.current - currentBounds.left) / currentBounds.width),
      );
      const nextIndex = Math.round(ratio * (points.length - 1));
      setActiveIndex((current) => (current === nextIndex ? current : nextIndex));
    });
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      setActiveIndex(undefined);
      return;
    }
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setActiveIndex((current) => Math.max(0, (current ?? points.length - 1) - 1));
      return;
    }
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      setActiveIndex((current) => Math.min(points.length - 1, (current ?? 0) + 1));
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      setActiveIndex(0);
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      setActiveIndex(points.length - 1);
    }
  };

  const clampedIndex =
    activeIndex == null ? undefined : Math.max(0, Math.min(activeIndex, points.length - 1));
  const activePoint = clampedIndex == null ? undefined : points[clampedIndex];
  const activeVersion = clampedIndex == null ? undefined : versionMarks?.[clampedIndex]?.label;
  const xRatio = activePoint ? activePoint.x / 300 : 0;
  const yRatio = activePoint ? activePoint.y / 56 : 0;
  const tooltipRatio = Math.max(0.14, Math.min(0.86, xRatio));
  const usePixelTransforms = bounds != null && bounds.width > 0 && bounds.height > 0;
  const formattedActiveDate = activePoint
    ? formatDateWithFormatter(activePoint.date, formatter)
    : '';
  const markedVersions = points.flatMap((point, index) => {
    const mark = versionMarks?.[index];
    if (!mark?.marked || !mark.label || !mark.tag) return [];
    return [
      {
        x: point.x,
        position: (point.x / 300) * 100,
        tag: mark.tag,
        description: `${formatDateWithFormatter(point.date, formatter)}: ${mark.label}`,
      },
    ];
  });
  const shownTags = visibleTags(
    markedVersions.map(({ position, tag }) => ({ position, text: tag })),
    chartWidth,
  );

  return (
    <div
      dir="ltr"
      ref={setChart}
      className={cn(
        'text-status-info focus-visible:ring-text-primary relative h-14 w-full rounded outline-hidden focus-visible:ring-2 focus-visible:ring-offset-2',
        markedVersions.length > 0 ? 'mt-7' : 'mt-2',
      )}
      role="img"
      tabIndex={0}
      aria-label={[label, ...markedVersions.map(({ description }) => description)].join('. ')}
      aria-describedby={activePoint ? tooltipId : undefined}
      onFocus={(event) => {
        measureBounds(event.currentTarget);
        setActiveIndex(points.length - 1);
      }}
      onBlur={() => {
        clearPendingFrame();
        boundsRef.current = null;
        setActiveIndex(undefined);
      }}
      onMouseEnter={(event) => {
        measureBounds(event.currentTarget);
      }}
      onMouseLeave={() => {
        clearPendingFrame();
        boundsRef.current = null;
        setActiveIndex(undefined);
      }}
      onMouseMove={handleMouseMove}
      onKeyDown={handleKeyDown}
    >
      <svg
        className="h-full w-full overflow-visible"
        viewBox="0 0 300 56"
        preserveAspectRatio="none"
        aria-hidden="true"
      >
        <defs>
          <pattern id={patternId} width="6" height="6" patternUnits="userSpaceOnUse">
            <path
              d="M-1 1 L1 -1 M0 6 L6 0 M5 7 L7 5"
              stroke="currentColor"
              strokeWidth="0.8"
              opacity="0.22"
            />
          </pattern>
        </defs>
        <path d={area} fill={`url(#${patternId})`} />
        <polyline
          points={line}
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          vectorEffect="non-scaling-stroke"
        />
        {markedVersions.map(({ x }) => (
          <line
            key={x}
            data-testid="insights-version-marker"
            className="text-text-secondary"
            x1={x}
            x2={x}
            y1={0}
            y2={56}
            stroke="currentColor"
            strokeWidth="1"
            strokeDasharray="3 3"
            vectorEffect="non-scaling-stroke"
          />
        ))}
      </svg>
      {markedVersions.map(({ x, position, tag }, index) =>
        shownTags.has(index) ? (
          <span
            key={x}
            aria-hidden="true"
            className={cn(
              'text-text-secondary pointer-events-none absolute bottom-full mb-1 text-xs whitespace-nowrap',
              tagAlignment[tagAnchor(position)],
            )}
            style={{ left: `${position}%` }}
          >
            {tag}
          </span>
        ) : null,
      )}
      {activePoint && (
        <>
          <span
            aria-hidden="true"
            className="bg-border-medium pointer-events-none absolute top-0 left-0 h-full w-px"
            style={
              usePixelTransforms
                ? { transform: `translate3d(${xRatio * bounds.width}px, 0, 0)` }
                : { left: `${xRatio * 100}%` }
            }
          />
          <span
            aria-hidden="true"
            className="bg-status-info ring-surface-primary pointer-events-none absolute top-0 left-0 size-2 rounded-full ring-2"
            style={
              usePixelTransforms
                ? {
                    transform: `translate3d(${xRatio * bounds.width}px, ${yRatio * bounds.height}px, 0) translate(-50%, -50%)`,
                  }
                : {
                    left: `${xRatio * 100}%`,
                    top: `${yRatio * 100}%`,
                    transform: 'translate(-50%, -50%)',
                  }
            }
          />
          <span
            id={tooltipId}
            role="tooltip"
            className="border-border-light bg-surface-primary text-text-primary pointer-events-none absolute bottom-full left-0 mb-2 rounded-lg border px-2.5 py-1.5 text-xs whitespace-nowrap shadow-lg"
            style={
              usePixelTransforms
                ? {
                    transform: `translate3d(${tooltipRatio * bounds.width}px, 0, 0) translateX(-50%)`,
                  }
                : {
                    left: `${tooltipRatio * 100}%`,
                    transform: 'translateX(-50%)',
                  }
            }
          >
            {formattedActiveDate} <strong>{formatMetric(activePoint.value, locale, format)}</strong>
            {activeVersion && <span className="text-text-secondary block">{activeVersion}</span>}
          </span>
        </>
      )}
    </div>
  );
}

export function KpiCard({
  card,
  locale,
  headingLevel: Heading = 'h2',
  versionMarks,
}: {
  card: KpiCardData;
  locale: string;
  headingLevel?: 'h2' | 'h3';
  versionMarks?: VersionMark[];
}) {
  const localize = useLocalize();
  return (
    <Panel>
      <Heading className="text-text-muted inline-flex items-center gap-1.5 text-sm font-normal">
        {card.title}
        {card.description && <InfoHoverCard text={card.description} />}
      </Heading>
      <div className="text-text-primary mt-3 text-4xl leading-none font-semibold break-words tabular-nums">
        {formatMetric(card.value, locale, card.format, true)}
      </div>
      <Sparkline
        values={card.sparkline}
        label={localize('com_insights_sparkline_accessibility', { label: card.title })}
        locale={locale}
        format={card.format}
        versionMarks={versionMarks}
      />
    </Panel>
  );
}
