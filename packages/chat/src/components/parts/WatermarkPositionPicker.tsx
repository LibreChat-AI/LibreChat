import React from 'react';
import { cn, disabledFillClasses } from '@librechat/client';
import type { ImageWatermarkPosition } from 'librechat-data-provider';

type WatermarkPositionPickerProps = {
  title: string;
  titleId: string;
  value: ImageWatermarkPosition;
  disabled?: boolean;
  onChange: (value: ImageWatermarkPosition) => void;
  labels: Record<ImageWatermarkPosition, string>;
  className?: string;
};

const GRID_ORDER: ImageWatermarkPosition[] = [
  'top-left',
  'top-right',
  'bottom-left',
  'bottom-right',
];

export default function WatermarkPositionPicker({
  title,
  titleId,
  value,
  disabled = false,
  onChange,
  labels,
  className,
}: WatermarkPositionPickerProps): React.JSX.Element {
  return (
    <div className={cn('flex flex-col gap-2', className)}>
      <h5 id={titleId} className="text-text-primary text-sm font-medium">
        {title}
      </h5>
      <div
        role="radiogroup"
        aria-labelledby={titleId}
        className="grid size-[82px] grid-cols-2 gap-0.5"
      >
        {GRID_ORDER.map((position) => {
          const selected = position === value;
          const isTop = position === 'top-left' || position === 'top-right';
          const isLeft = position === 'top-left' || position === 'bottom-left';
          return (
            <button
              key={position}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-label={labels[position]}
              disabled={disabled}
              onClick={() => onChange(position)}
              className={cn(
                'group/pos relative transition-colors duration-200',
                selected ? 'bg-surface-submit' : 'bg-surface-secondary hover:bg-surface-hover',
                disabled && disabledFillClasses,
                isTop && isLeft && 'rounded-tl-sm',
                isTop && !isLeft && 'rounded-tr-sm',
                !isTop && isLeft && 'rounded-bl-sm',
                !isTop && !isLeft && 'rounded-br-sm',
              )}
            >
              <span
                className={cn(
                  'absolute size-3 rounded-full border border-transparent transition-transform duration-200 ease-out motion-safe:group-hover/pos:scale-110',
                  isTop ? 'top-1' : 'bottom-1',
                  isLeft ? 'left-1' : 'right-1',
                  selected ? 'bg-text-on-status' : 'bg-text-primary',
                )}
                aria-hidden="true"
              />
            </button>
          );
        })}
      </div>
    </div>
  );
}
