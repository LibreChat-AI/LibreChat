import { Link } from 'react-router-dom';
import { Button } from '@librechat/client';
import { ChevronRight } from 'lucide-react';
import type { MouseEvent, ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import type { VirtualGridProps } from '~/components/ui/VirtualGrid';
import OverflowTooltip from '~/components/ui/OverflowTooltip';
import VirtualGrid from '~/components/ui/VirtualGrid';
import Picture from '~/components/ui/Picture';
import { cn } from '~/utils';

/** The workspace's collection layout: one column on a phone, then as many as the page
 *  column holds, so a wide screen shows more items instead of longer rows. Only the rows
 *  near the viewport are rendered, and each row takes the height of its tallest tile, so
 *  cards with a short description match the rest. Paging props are those of `VirtualGrid`. */
export function TileGrid(props: Omit<VirtualGridProps, 'tiles'>) {
  return <VirtualGrid {...props} tiles={true} />;
}

/** One item in a `TileGrid`: a mark, the name, two lines of description, and the whole
 *  card as the target. Pass `to` for a page of its own, `onClick` to open it in place. */
export function Tile({
  icon,
  mark,
  image,
  title,
  description,
  note,
  warning = false,
  singleLine = false,
  badge,
  titleBadge,
  meta,
  actions,
  actionsGutter = 'pe-24',
  to,
  state,
  onClick,
}: {
  icon: LucideIcon;
  /** A mark drawn in its own color in place of the icon, such as a prompt's category. */
  mark?: ReactNode;
  /** A picture the item already has, such as an agent's avatar, shown in place of the icon. */
  image?: string;
  title: string;
  description?: string;
  /** What there is to say about the item now, on the line under its title. It takes the place of
   *  a badge too long to stand beside the title, and leaves the description one line. */
  note?: string;
  /** Colors `note` as something to act on. */
  warning?: boolean;
  /** Keeps every tile one line tall in a grid of uniform items. */
  singleLine?: boolean;
  /** A small status mark beside the chevron, carrying its own accessible name. */
  badge?: ReactNode;
  /** A text badge that wraps under the title when the two cannot fit side by side. */
  titleBadge?: ReactNode;
  /** A line under the description, such as a date or a count. */
  meta?: ReactNode;
  /** Controls of the item's own, such as edit and delete, laid over the tile's last line (which
   *  keeps clear of them). On a tile that also opens they sit beside its target, never inside
   *  it, so each stays its own stop in the tab order. */
  actions?: ReactNode;
  /** Padding that keeps the tile's last line clear of `actions`, sized to how many there are. */
  actionsGutter?: string;
  to?: string;
  /** Router state carried with `to`, such as where the item was opened from. */
  state?: unknown;
  /** Opens the item in place, or is told before `to` leads away. */
  onClick?: (event: MouseEvent<HTMLElement>) => void;
}) {
  const interactive = to != null || onClick != null;
  const body = (
    <span className="flex w-full min-w-0 items-start gap-3">
      <Picture icon={icon} mark={mark} image={image} />
      <span className="min-w-0 flex-1 text-start">
        <span
          className={cn(
            'flex min-w-0 justify-start',
            titleBadge != null && 'flex-wrap items-center justify-between gap-x-3 gap-y-1',
          )}
        >
          {interactive ? (
            <span
              data-overflow-target=""
              dir="auto"
              className="max-w-full truncate text-sm font-medium"
            >
              {title}
            </span>
          ) : (
            <OverflowTooltip
              description={title}
              side="top"
              focusOutline="hidden"
              focusableWhenOverflowing={true}
              render={
                <span
                  dir="auto"
                  className="focus-visible:ring-text-primary max-w-full truncate rounded-xs text-sm font-medium focus-visible:ring-2"
                >
                  {title}
                </span>
              }
            />
          )}
          {titleBadge != null && (
            <span className="flex h-5 max-w-full items-center">{titleBadge}</span>
          )}
        </span>
        {note != null && (
          <span
            dir="auto"
            title={note}
            className={cn(
              'mt-1 block truncate text-xs leading-relaxed',
              warning ? 'text-text-warning' : 'text-text-secondary',
            )}
          >
            {note}
          </span>
        )}
        {singleLine || note != null ? (
          <span className="mt-1 flex min-w-0 justify-start">
            <span
              /* Clipped to one line, so the whole text shows on hover; a reader whose
                 tile offers no other way in, such as an item without edit access, still sees it. */
              dir="auto"
              title={description}
              className={cn(
                'text-text-secondary max-w-full truncate text-xs leading-relaxed',
                note != null && actions != null && actionsGutter,
              )}
            >
              {description}
            </span>
          </span>
        ) : (
          <span
            className={cn(
              'text-text-secondary mt-1 line-clamp-2 text-xs leading-relaxed wrap-anywhere',
              /* Keeps the lines a shorter description leaves empty, so every tile is as tall as
                 the next and as its loading shape. */
              meta != null ? 'min-h-5' : 'min-h-[2lh]',
            )}
          >
            <bdi
              /* Clipped to two lines, so the whole text shows on hover; a reader whose
                 tile offers no other way in, such as an item without edit access, still sees it. */
              dir="auto"
              title={description}
            >
              {description}
            </bdi>
          </span>
        )}
        {meta != null && (
          <span
            className={cn(
              'text-text-tertiary mt-1 block text-xs',
              actions != null && actionsGutter,
            )}
          >
            {meta}
          </span>
        )}
      </span>
      {badge}
      {interactive && (
        <ChevronRight
          className="text-text-tertiary mt-0.5 size-4 shrink-0 rtl:rotate-180"
          aria-hidden="true"
        />
      )}
    </span>
  );
  if (!interactive) {
    return (
      <div className="group border-border-light hover:bg-surface-hover relative flex items-start rounded-2xl border px-3.5 py-3">
        {body}
        {/* Laid over the card's last line rather than beside the text, so showing them never
            moves a word, and the text has the whole width while they rest. */}
        {actions != null && <div className="absolute inset-e-2 bottom-2">{actions}</div>}
      </div>
    );
  }
  return (
    <div className="border-border-light relative flex rounded-2xl border">
      {to != null ? (
        <OverflowTooltip
          description={title}
          side="top"
          render={
            <Button asChild variant="card" size="row" className="h-full w-full min-w-0 items-start">
              <Link to={to} state={state} onClick={onClick}>
                {body}
              </Link>
            </Button>
          }
        />
      ) : (
        <OverflowTooltip
          description={title}
          side="top"
          render={
            <Button
              variant="card"
              size="row"
              className="h-full w-full min-w-0 items-start"
              onClick={onClick}
            >
              {body}
            </Button>
          }
        />
      )}
      {actions != null && <div className="absolute inset-e-2 bottom-2">{actions}</div>}
    </div>
  );
}
