import { useContext } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { cn, Button, useLocalize } from '@librechat/client';
import type { ReactElement } from 'react';
import { PlaygroundEditingContext } from '../../react/messages/host';

type TSiblingSwitchProps = {
  siblingIdx?: number;
  siblingCount?: number;
  setSiblingIdx?: ((value: number) => void) | null;
  className?: string;
};

export default function SiblingSwitch({
  siblingIdx,
  siblingCount,
  setSiblingIdx,
  className,
}: TSiblingSwitchProps): ReactElement | null {
  const localize = useLocalize();
  const editing = useContext(PlaygroundEditingContext);

  if (siblingIdx === undefined) {
    return null;
  } else if (siblingCount === undefined) {
    return null;
  }

  const previous = () => {
    setSiblingIdx?.(siblingIdx - 1);
  };

  const next = () => {
    setSiblingIdx?.(siblingIdx + 1);
  };

  const sizer = '0'.repeat(String(siblingCount).length);

  return siblingCount > 1 ? (
    <nav
      className={cn(
        'visible flex items-center justify-center gap-2 self-center pt-0 text-xs',
        className,
      )}
      aria-label={localize('com_ui_sibling_navigation')}
    >
      <Button
        variant="message-action"
        onClick={previous}
        disabled={editing || siblingIdx == 0}
        aria-label={localize('com_ui_previous_sibling')}
        aria-disabled={editing || siblingIdx == 0}
      >
        <ChevronLeft size="19" className="rtl:-scale-x-100" aria-hidden="true" />
      </Button>
      {/* Reserve the widest digit count in the same grid cell so stepping across
          10 -> 9 or 100 -> 99 never shifts the next chevron or trailing toolbar. */}
      <span className="inline-grid shrink-0 grow place-items-center whitespace-nowrap tabular-nums">
        <span
          aria-hidden="true"
          className="pointer-events-none invisible select-none [grid-area:1/1]"
        >
          <bdi>
            {sizer} / {siblingCount}
          </bdi>
        </span>
        <span className="[grid-area:1/1]" aria-live="polite" aria-atomic="true" role="status">
          <bdi>
            {siblingIdx + 1} / {siblingCount}
          </bdi>
        </span>
      </span>
      <Button
        variant="message-action"
        onClick={next}
        disabled={editing || siblingIdx == siblingCount - 1}
        aria-label={localize('com_ui_next_sibling')}
        aria-disabled={editing || siblingIdx == siblingCount - 1}
      >
        <ChevronRight size="19" className="rtl:-scale-x-100" aria-hidden="true" />
      </Button>
    </nav>
  ) : null;
}
