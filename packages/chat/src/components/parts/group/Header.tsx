import { ChevronDown } from 'lucide-react';
import { Button, cn } from '@librechat/client';
import type { ReactElement, ReactNode, Ref } from 'react';
import type { RailHover } from '../rail';
import { FOLD_ARROW, NAV_CLEARANCE } from '../rows';
import { FailedRevealPill } from '../reveal';
import PhaseLabel from '../PhaseLabel';
import { RailGlyph } from '../rail';

export type ToolGroupHeaderProps = {
  label: string;
  detail: string;
  /** Stays whole when a long `detail` is cut. */
  note?: string;
  /** Says that some results need a look. */
  doubt?: ReactNode;
  ariaLabel: string;
  expanded: boolean;
  hidden: boolean;
  animate: boolean;
  glyph: ReactNode;
  hover: RailHover;
  headerRef: Ref<HTMLDivElement>;
  suggestion?: ReactNode;
  actionSlotRef: Ref<HTMLSpanElement>;
  onToggle: () => void;
  failure?: { count: number; total: number; onReveal: () => void };
};

/** The group owns disclosure state; its host supplies the glyph and header action target. */
export default function ToolGroupHeader({
  label,
  detail,
  note,
  doubt,
  ariaLabel,
  expanded,
  hidden,
  animate,
  glyph,
  hover,
  headerRef,
  suggestion,
  actionSlotRef,
  onToggle,
  failure,
}: ToolGroupHeaderProps): ReactElement {
  const noted = Boolean(note || doubt);
  return (
    <div
      className={cn(
        'relative items-center gap-2 pe-6 max-md:flex-wrap max-md:gap-y-1',
        NAV_CLEARANCE.edge,
        hidden ? 'hidden' : 'flex',
      )}
      hidden={hidden}
      ref={headerRef}
    >
      <Button
        type="button"
        variant="fold-header"
        shape="default"
        className="group/disclosure min-w-0 flex-1"
        onClick={onToggle}
        aria-expanded={expanded}
        aria-label={ariaLabel}
        data-fold-toggle=""
      >
        <RailGlyph hover={hover}>{glyph}</RailGlyph>
        {/* On a narrow screen the notes take a second line before they leave the label less than its basis. */}
        <span
          className={cn(
            'contents',
            noted &&
              'max-md:flex max-md:min-w-0 max-md:flex-1 max-md:flex-wrap max-md:items-center max-md:gap-x-2',
          )}
        >
          <span
            className={cn(
              'tool-status-text min-w-0 truncate font-medium',
              noted && 'max-md:max-w-max max-md:grow max-md:basis-24',
            )}
            role="status"
            title={label}
          >
            <PhaseLabel text={label} animate={animate} />
          </span>
          {detail && (
            <span
              className="text-text-secondary max-w-2/5 min-w-0 truncate text-xs font-normal max-md:hidden"
              title={detail}
            >
              {detail}
            </span>
          )}
          {note && (
            <span className="text-text-secondary shrink-0 text-start text-xs font-normal max-md:shrink">
              {note}
            </span>
          )}
          {doubt && <span className="shrink-0 text-xs">{doubt}</span>}
        </span>
        <ChevronDown
          className={cn(
            FOLD_ARROW,
            'text-text-secondary absolute end-0 size-4 shrink-0 transition-transform duration-200 ease-out',
            expanded && 'rotate-180',
          )}
          aria-hidden="true"
        />
      </Button>
      {failure && <FailedRevealPill {...failure} />}
      {suggestion}
      <span ref={actionSlotRef} className="flex shrink-0 items-center empty:hidden" />
    </div>
  );
}
