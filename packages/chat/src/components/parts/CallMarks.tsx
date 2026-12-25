import * as Ariakit from '@ariakit/react';
import { Button, TooltipAnchor, cn, useLocalize, useMediaQuery } from '@librechat/client';
import type { ReactElement, ReactNode } from 'react';
import type { CallMark, MarkKind } from '../../core/parts/marks';
import { isSure } from '../../core/parts/marks';
import { useMarkText } from './rating';

/** More calls than this are shown as one count for each kind. */
const MOST = 10;
const MOST_NARROW = 4;

/** The order of the counts: what may need the reader comes first. The failed ones have their own count. */
const COUNTED: MarkKind[] = ['no', 'partly', 'yes'];

const DIAMOND = 'M6 1 11 6 6 11 1 6Z';
const RING = 'M6 2a4 4 0 0 1 0 8a4 4 0 0 1 0-8Z';
const HALF = 'M6 2a4 4 0 0 0 0 8Z';

const COLORS: Partial<Record<MarkKind, string>> = {
  no: 'text-status-warning',
  partly: 'text-status-warning',
  failed: 'text-status-error',
};

/** How much of a shape is filled while the rating is only probable. */
const PROBABLE = 0.45;

/** The shape says what the rating is. It is full for a sure rating, and has a small center otherwise. */
function Mark({ kind, rating }: Pick<CallMark, 'kind' | 'rating'>): ReactElement {
  /** Half of a small dot could not be made out, so this one always shows its half. */
  const scale = kind === 'partly' || isSure(rating) ? 1 : PROBABLE;
  const outline = kind === 'no' ? DIAMOND : RING;
  return (
    <svg
      viewBox="0 0 12 12"
      className={cn('size-3 shrink-0', COLORS[kind] ?? 'text-text-secondary')}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.25"
      strokeLinejoin="round"
      strokeLinecap="round"
      aria-hidden="true"
    >
      {kind === 'failed' && <path d="M2.5 2.5 9.5 9.5M9.5 2.5 2.5 9.5" strokeWidth="2" />}
      {kind === 'unrated' && <path d="M4 6h4" />}
      {kind !== 'failed' && kind !== 'unrated' && (
        <>
          <path d={outline} />
          <path
            d={kind === 'partly' ? HALF : outline}
            fill="currentColor"
            stroke="none"
            transform={`translate(6 6) scale(${scale}) translate(-6 -6)`}
          />
        </>
      )}
    </svg>
  );
}

function Item({
  label,
  description,
  onClick,
  children,
}: {
  label: string;
  description: string;
  onClick: () => void;
  children: ReactNode;
}): ReactElement {
  return (
    <Ariakit.ToolbarItem
      onClick={onClick}
      render={
        <TooltipAnchor
          description={description}
          aria-label={label}
          render={
            <Button
              type="button"
              variant="inline-link"
              size="bare-xs"
              className="h-6 min-w-5 justify-center"
            />
          }
        />
      }
    >
      {children}
    </Ariakit.ToolbarItem>
  );
}

/**
 * One mark for each call of a header, beside its disclosure button. One tab stop: the arrow keys
 * move between the marks, and Enter opens the call. The shape carries the meaning, not the color.
 */
export default function CallMarks({
  marks,
  onOpen,
}: {
  marks: CallMark[];
  onOpen: (key: string) => void;
}): ReactElement | null {
  const localize = useLocalize();
  const text = useMarkText();
  const narrow = useMediaQuery('(max-width: 767px)');
  if (marks.length === 0) {
    return null;
  }
  const doubtful = marks.filter(({ kind }) => kind === 'no' || kind === 'partly').length;
  const status =
    doubtful > 0 ? localize('com_ui_rating_n_to_look_at', { 0: String(doubtful) }) : '';
  const counted = marks.length > (narrow ? MOST_NARROW : MOST);
  return (
    <Ariakit.ToolbarProvider>
      <span className="sr-only" role="status">
        {status}
      </span>
      <Ariakit.Toolbar
        aria-label={[localize('com_ui_rating_marks', { 0: String(marks.length) }), status]
          .filter(Boolean)
          .join(', ')}
        className={cn('flex shrink-0 items-center', counted && 'gap-2')}
        data-testid="call-marks"
      >
        {!counted &&
          marks.map((mark, index) => {
            const { verdict, reason } = text(mark);
            const words = [`${mark.title}: ${verdict}`, reason].filter(Boolean).join('. ');
            return (
              <Item
                key={`${mark.key}:${index}`}
                label={words}
                description={words}
                onClick={() => onOpen(mark.key)}
              >
                <Mark kind={mark.kind} rating={mark.rating} />
              </Item>
            );
          })}
        {counted &&
          COUNTED.map((kind) => {
            const same = marks.filter((mark) => mark.kind === kind);
            if (same.length === 0) {
              return null;
            }
            const words = `${same.length} ${text({ kind }).verdict}`;
            return (
              <Item
                key={kind}
                label={words}
                description={words}
                onClick={() => onOpen(same[0].key)}
              >
                <Mark kind={kind} />
                <span className="text-text-secondary tabular-nums">{same.length}</span>
              </Item>
            );
          })}
      </Ariakit.Toolbar>
    </Ariakit.ToolbarProvider>
  );
}
