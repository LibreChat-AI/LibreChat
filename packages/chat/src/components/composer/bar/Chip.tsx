import { memo } from 'react';
import { Chip as SharedChip } from '@librechat/client';
import type { ReactNode, NamedExoticComponent } from 'react';

export interface ChipProps {
  label: ReactNode;
  /** Full text for the native tooltip when `label` is truncated or more than text. */
  title?: string;
  icon?: ReactNode;
  /** Rendered between the label and the remove button. */
  trailing?: ReactNode;
  onRemove?: () => void;
  removeLabel?: string;
  className?: string;
  'data-testid'?: string;
  'data-composer-chip-enter'?: 'true';
}

function Chip({
  label,
  title,
  icon,
  trailing,
  onRemove,
  removeLabel,
  className,
  'data-testid': testId,
  'data-composer-chip-enter': chipEnter,
}: ChipProps): React.JSX.Element {
  return (
    <SharedChip
      role="listitem"
      data-testid={testId}
      data-composer-chip-enter={chipEnter}
      tone="surface"
      size="md"
      shape="theme"
      title={title ?? (typeof label === 'string' ? label : undefined)}
      leading={
        icon != null ? (
          <span className="flex shrink-0 items-center" aria-hidden="true">
            {icon}
          </span>
        ) : undefined
      }
      trailing={trailing}
      onRemove={onRemove}
      removeLabel={removeLabel}
      className={className}
    >
      <span className="text-sm font-normal">{label}</span>
    </SharedChip>
  );
}

const MemoChip: NamedExoticComponent<ChipProps> = memo(Chip);

export default MemoChip;
