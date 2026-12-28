import React, { useLayoutEffect, useRef, useState } from 'react';
import { cn } from '@librechat/client';
import {
  IMAGE_WATERMARK_COLOR_STYLES,
  DEFAULT_IMAGE_WATERMARK_COLOR,
  DEFAULT_IMAGE_WATERMARK_POSITION,
  DEFAULT_IMAGE_WATERMARK_SIZE,
} from 'librechat-data-provider';
import type {
  ImageWatermarkColor,
  ImageWatermarkPosition,
  ImageWatermarkSize,
} from 'librechat-data-provider';
import type { CSSProperties } from 'react';
import type { WatermarkMetrics } from './watermark';
import {
  resolveWatermarkCornerInsets,
  resolveWatermarkMetrics,
  splitWatermarkText,
} from './watermark';

function AiMarkIcon({
  className,
  title,
  style,
}: {
  className?: string;
  title?: string;
  style?: CSSProperties;
}): React.JSX.Element {
  return (
    <svg
      width="22"
      height="16"
      viewBox="0 0 22 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={cn('shrink-0', className)}
      style={style}
      aria-hidden={title ? undefined : true}
      role={title ? 'img' : undefined}
    >
      {title ? <title>{title}</title> : null}
      <path
        d="M0.465125 15.9998C0.346729 15.9998 0.239207 15.95 0.143766 15.8518C0.0471167 15.7522 0 15.6428 0 15.5209C0 15.445 0.00725149 15.3766 0.0217489 15.3157L5.23838 0.643243C5.28308 0.475324 5.3749 0.327308 5.51625 0.197948C5.65639 0.0685879 5.85331 0.00390625 6.1046 0.00390625H9.38946C9.64075 0.00390625 9.83646 0.0685879 9.97781 0.197948C10.118 0.327308 10.211 0.476568 10.2557 0.643243L15.4494 15.3157C15.4784 15.3766 15.4941 15.445 15.4941 15.5209C15.4941 15.6428 15.4457 15.7535 15.3503 15.8518C15.2536 15.9513 15.1389 15.9998 15.006 15.9998H12.2756C12.0534 15.9998 11.8866 15.9426 11.7767 15.8281C11.6655 15.7137 11.5955 15.6104 11.5653 15.5196L10.6991 13.1887H4.77205L3.92879 15.5196C3.89859 15.6104 3.83214 15.7137 3.72945 15.8281C3.62555 15.9426 3.44796 15.9998 3.19667 15.9998H0.466334H0.465125ZM5.68176 9.89746H9.8111L7.72468 3.86356L5.68297 9.89746H5.68176Z"
        fill="currentColor"
      />
      <path
        d="M17.8008 15.9996C17.6375 15.9996 17.5046 15.9461 17.4006 15.8391C17.2966 15.7322 17.2446 15.5953 17.2446 15.4274V0.57217C17.2446 0.404251 17.2966 0.267428 17.4006 0.160457C17.5046 0.0534865 17.6375 0 17.8008 0H20.7772C20.9404 0 21.0734 0.0534865 21.1774 0.160457C21.2814 0.267428 21.3334 0.404251 21.3334 0.57217V15.4274C21.3334 15.5953 21.2814 15.7322 21.1774 15.8391C21.0734 15.9461 20.9404 15.9996 20.7772 15.9996H17.8008Z"
        fill="currentColor"
      />
    </svg>
  );
}

type WatermarkBadgeProps = {
  label: string;
  color?: ImageWatermarkColor;
  size?: ImageWatermarkSize;
  position?: ImageWatermarkPosition;
  className?: string;
};

function px(value: number | undefined): string | undefined {
  return value == null ? undefined : `${value}px`;
}

export default function WatermarkBadge({
  label,
  color = DEFAULT_IMAGE_WATERMARK_COLOR,
  size = DEFAULT_IMAGE_WATERMARK_SIZE,
  position = DEFAULT_IMAGE_WATERMARK_POSITION,
  className,
}: WatermarkBadgeProps): React.JSX.Element {
  const badgeRef = useRef<HTMLSpanElement>(null);
  const [metrics, setMetrics] = useState<WatermarkMetrics>(() =>
    resolveWatermarkMetrics(320, 320, size),
  );
  const isSmall = size === 'small';
  const segments = splitWatermarkText(label);
  const { background, foreground } = IMAGE_WATERMARK_COLOR_STYLES[color];
  const insets = resolveWatermarkCornerInsets(position, metrics.margin);

  useLayoutEffect(() => {
    const parent = badgeRef.current?.parentElement;
    if (!parent) {
      return;
    }

    const update = (width: number, height: number) => {
      if (width <= 0 || height <= 0) {
        return;
      }
      setMetrics(resolveWatermarkMetrics(width, height, size));
    };

    update(parent.clientWidth, parent.clientHeight);

    if (typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) {
        return;
      }
      const { width, height } = entry.contentRect;
      update(width, height);
    });
    observer.observe(parent);
    return () => observer.disconnect();
  }, [size]);

  const badgeStyle = {
    '--watermark-bg': background,
    '--watermark-fg': foreground,
    '--watermark-top': px(insets.top),
    '--watermark-right': px(insets.right),
    '--watermark-bottom': px(insets.bottom),
    '--watermark-left': px(insets.left),
    '--watermark-gap': px(metrics.gap),
    '--watermark-pad-x': px(metrics.badgePadX),
    '--watermark-pad-y': px(metrics.badgePadY),
    '--watermark-font': px(metrics.fontSize),
    '--watermark-icon-h': px(metrics.iconHeight),
    '--watermark-icon-w': px(metrics.iconWidth),
    '--watermark-diameter': px(metrics.smallDiameter),
  } as CSSProperties;

  return (
    <span
      ref={badgeRef}
      className={cn(
        'watermark-badge pointer-events-none absolute z-10 inline-flex items-center justify-center rounded-full font-semibold shadow-sm',
        className,
      )}
      style={badgeStyle}
      data-testid="watermark-badge"
      data-color={color}
      data-size={size}
      data-position={position}
    >
      {isSmall ? (
        <AiMarkIcon className="watermark-icon text-current" />
      ) : (
        segments.map((segment, index) =>
          segment.kind === 'icon' ? (
            <AiMarkIcon key="icon" className="watermark-icon text-current" />
          ) : (
            <span key={`text-${index}`}>{segment.value}</span>
          ),
        )
      )}
    </span>
  );
}
