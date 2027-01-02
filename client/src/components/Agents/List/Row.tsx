import { memo, useId } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Button, buttonVariants } from '@librechat/client';
import type { MouseEvent, ReactNode } from 'react';
import type { Entry, Layout } from './types';
import OverflowTooltip from '~/components/ui/OverflowTooltip';
import { columns, FOLDED, MIDDLE, WIDE } from './columns';
import { TITLE } from '~/components/Workspace/rows';
import Picture from '~/components/ui/Picture';
import { cn, formatTimeAgo } from '~/utils';
import { ABILITIES } from './abilities';
import { useLocalize } from '~/hooks';
import Icons from './Icons';

function Text({
  overflow,
  className,
  children,
}: {
  overflow?: boolean;
  className?: string;
  children: string;
}) {
  return (
    <span className={cn('flex min-w-0 justify-start', className)}>
      <span
        data-overflow-target={overflow ? '' : undefined}
        dir="auto"
        className="max-w-full truncate"
      >
        {children}
      </span>
    </span>
  );
}

function Cell({
  label,
  className,
  children,
}: {
  label: string;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <div className={cn('text-text-secondary min-w-0 text-sm', className)}>
      {children != null && children !== '' && (
        <>
          <span className="sr-only">{label}: </span>
          {children}
        </>
      )}
    </div>
  );
}

const Row = memo(function Row({
  entry,
  layout,
  now,
  onOpen,
}: {
  entry: Entry;
  layout: Layout;
  now: number;
  onOpen?: (id: string) => void;
}) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const can = useId();
  const { id, name, description, author, category, updated, to, badge } = entry;
  const abilities = layout === 'agents' ? (entry.abilities ?? []) : [];
  const date = updated != null ? formatTimeAgo(new Date(updated), now, i18n.language) : undefined;
  const open = (event: MouseEvent<HTMLElement>) => {
    /* A new tab or a window over the list leaves the list where it is. */
    if (!entry.dialog && !(event.metaKey || event.ctrlKey || event.shiftKey)) {
      onOpen?.(id);
    }
    entry.onOpen?.(event);
  };
  const described = abilities.length > 0 ? can : undefined;
  const title = <Text overflow>{name}</Text>;

  return (
    <div
      data-entry={id}
      className={cn(columns(layout), 'group/entry relative isolate min-h-13 py-2')}
    >
      <div className={TITLE}>
        <Picture icon={entry.icon} image={entry.image} size="sm" />
        <div className="min-w-0 flex-1">
          <OverflowTooltip
            description={name}
            side="top"
            focusOutline="hidden"
            render={
              to != null ? (
                <Link
                  to={to}
                  state={entry.state}
                  aria-describedby={described}
                  onClick={open}
                  className={cn(buttonVariants({ variant: 'row-title', size: 'bare' }))}
                >
                  {title}
                </Link>
              ) : (
                <Button
                  variant="row-title"
                  size="bare"
                  aria-haspopup={entry.dialog ? 'dialog' : undefined}
                  aria-describedby={described}
                  onClick={open}
                >
                  {title}
                </Button>
              )
            }
          />
          <div className={cn(FOLDED, 'pt-1')}>
            {description ? (
              <Text className="text-text-secondary mb-1 text-xs">{description}</Text>
            ) : null}
            {/* As high as a mark is here, so a row is no higher for having one. */}
            <div className="text-text-secondary flex h-5 min-w-0 items-center gap-3 text-xs empty:hidden">
              {badge != null && (
                <span className="flex shrink-0 gap-1 *:min-h-5 *:py-0">{badge}</span>
              )}
              {author ? <span className="min-w-0 truncate">{author}</span> : null}
              {category ? <span className={cn(MIDDLE, 'truncate')}>{category}</span> : null}
              {date ? <span className="min-w-0 truncate @xl:hidden">{date}</span> : null}
            </div>
          </div>
        </div>
      </div>
      <div className={cn(WIDE, 'min-w-0')}>
        <div className="flex min-w-0 items-center gap-3">
          <Cell label={localize('com_ui_description')} className="flex-1">
            {description ? <Text>{description}</Text> : null}
          </Cell>
          {badge != null && <span className="flex shrink-0 gap-1">{badge}</span>}
        </div>
      </div>
      <Cell label={localize('com_agents_list_creator')} className={WIDE}>
        {author ? <span className="block truncate">{author}</span> : null}
      </Cell>
      <Cell label={localize('com_ui_category')} className={WIDE}>
        {category ? <span className="block truncate">{category}</span> : null}
      </Cell>
      {layout === 'all' && (
        <Cell label={localize('com_marketplace_kind_filter')} className={cn(MIDDLE, 'truncate')}>
          {entry.kind}
        </Cell>
      )}
      {layout === 'agents' ? (
        <div className={cn(MIDDLE, 'min-w-0')}>
          {abilities.length > 0 && (
            <>
              <span id={can} className="sr-only">
                {localize('com_marketplace_capabilities')}:{' '}
                {abilities.map((ability) => localize(ABILITIES[ability].name)).join(', ')}
              </span>
              <Icons abilities={abilities} onClick={open} />
            </>
          )}
        </div>
      ) : (
        <Cell
          label={localize('com_marketplace_installs_label')}
          className={cn(MIDDLE, 'tabular-nums')}
        >
          {entry.installs}
        </Cell>
      )}
      <Cell label={localize('com_ui_sort_updated')} className={cn(MIDDLE, 'whitespace-nowrap')}>
        {date}
      </Cell>
    </div>
  );
});

export default Row;
