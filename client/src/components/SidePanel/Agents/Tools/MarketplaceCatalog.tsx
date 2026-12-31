import { useState, useRef } from 'react';
import { Check, Search } from 'lucide-react';
import { Button, EmptyState, Skeleton } from '@librechat/client';
import type { AgentItem, ItemFilter, ItemStatus } from './items/types';
import type { TranslationKeys } from '~/hooks/useLocalize';
import { nameUnavailableTools } from './items/unavailable';
import { ScrollSentinel } from '~/components/ui';
import { itemKey } from './items/selectors';
import { useLocalize } from '~/hooks';
import { CompactEmpty } from './List';
import ToolCard from './ToolCard';
import { cn } from '~/utils';

type View = NonNullable<ItemFilter['view']>;

interface MarketplaceCatalogProps {
  items: AgentItem[];
  selectedIds: Set<string>;
  onToggle: (item: AgentItem) => void;
  onConfigure?: (item: AgentItem) => void;
  view?: View;
  loading?: boolean;

  onClear?: () => void;
  unavailable?: string[];
  attached?: string[];
  onRemoveMissing?: (id: string, next?: HTMLButtonElement | null) => void;
  hasMore?: boolean;
  loadMore?: () => void;
  failed?: boolean;
  readOnly?: boolean;
  /** Compound `kind:id` keys of the user's favorited items. */
  favoriteKeys?: Set<string>;
  onToggleFavorite?: (item: AgentItem) => void;
  /** Overrides the default per-view empty message (e.g. "No skills found"). */
  emptyKey?: TranslationKeys;
  /** Accessible label for the grid; defaults to the marketplace label. */
  ariaLabel?: string;
  /** Live state per item, such as an MCP server's connection. */
  statusFor?: (item: AgentItem) => ItemStatus | undefined;
}

const SKELETON_COUNT = 3;
const BATCH = 24;

const EMPTY_COPY_KEYS: Record<View, TranslationKeys> = {
  marketplace: 'com_ui_tools_search_no_results',
  mine: 'com_ui_tools_view_mine_empty',
  favorites: 'com_ui_tools_view_favorites_empty',
};

function ToolCardSkeleton() {
  return (
    <div className="border-border-light flex h-32 w-full flex-col gap-2 rounded-2xl border p-4">
      <div className="flex w-full items-start gap-3">
        <Skeleton className="h-10 w-10 shrink-0 rounded-xl" />
        <div className="min-w-0 flex-1 space-y-1.5">
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="h-3 w-1/3" />
        </div>
      </div>
      <Skeleton className="h-3 w-full" />
      <Skeleton className="h-3 w-4/5" />
    </div>
  );
}

export default function MarketplaceCatalog({
  items,
  selectedIds,
  onToggle,
  onConfigure,
  view = 'marketplace',
  loading = false,
  onClear,
  unavailable = [],
  attached,
  onRemoveMissing,
  hasMore = false,
  loadMore,
  failed,
  readOnly,
  favoriteKeys,
  onToggleFavorite,
  emptyKey,
  ariaLabel,
  statusFor,
}: MarketplaceCatalogProps) {
  const localize = useLocalize();
  const missing = useRef<Array<HTMLButtonElement | null>>([]);
  const [limit, setLimit] = useState(BATCH);
  // The composer also uses the grid, with its own loading and empty states.
  const library = onConfigure != null;
  const more = library && items.length > limit;
  const showSkeletons = !more && loading;
  if (!items.length && failed) return null;

  if (items.length === 0 && !unavailable.length && !showSkeletons && !hasMore) {
    if (!library)
      return (
        <div role="status">
          <EmptyState icon={Search} title={localize(emptyKey ?? EMPTY_COPY_KEYS[view])} />
        </div>
      );
    return (
      <div className="flex flex-col items-center pt-10">
        <div role="status">
          <CompactEmpty icon={Search} title={localize(emptyKey ?? EMPTY_COPY_KEYS[view])} />
        </div>
        {onClear && (
          <Button variant="outline-toggle" type="button" size="sm" onClick={onClear}>
            {localize('com_ui_clear_filters')}
          </Button>
        )}
      </div>
    );
  }

  return (
    <div className="relative min-h-10">
      <ul
        className={
          library
            ? 'grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3'
            : 'grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3'
        }
        aria-label={ariaLabel ?? localize('com_ui_tools_marketplace')}
        aria-busy={showSkeletons}
      >
        {(more ? items.slice(0, limit) : items).map((item) => (
          <li key={itemKey(item)}>
            <ToolCard
              item={item}
              readOnly={readOnly}
              selected={selectedIds.has(itemKey(item))}
              onToggle={onToggle}
              onConfigure={onConfigure}
              isFavorited={favoriteKeys?.has(itemKey(item)) ?? false}
              onToggleFavorite={onToggleFavorite}
              status={statusFor?.(item)}
            />
          </li>
        ))}
        {!more &&
          nameUnavailableTools(unavailable, localize).map(({ id, name }, index) => {
            const selected = attached?.includes(id) === true;
            return (
              <li key={`missing:${id}`}>
                <button
                  type="button"
                  aria-pressed={selected}
                  disabled={!selected}
                  ref={(node) => {
                    missing.current[index] = node;
                  }}
                  onClick={() =>
                    onRemoveMissing?.(
                      id,
                      missing.current.find((button, i) => i > index && button && !button.disabled),
                    )
                  }
                  className={cn(
                    'touch:h-36 focus-visible:ring-focus-control border-border-control flex h-32 w-full items-start justify-between rounded-2xl border p-4 text-start text-sm font-semibold whitespace-normal focus-visible:ring-2 focus-visible:ring-inset',
                    selected && 'border-status-success bg-status-success/10',
                  )}
                >
                  <span className="flex flex-col gap-1">
                    <span>{name}</span>
                    <span className="text-text-secondary font-normal">
                      {localize('com_ui_tools_unavailable_status')}
                    </span>
                  </span>
                  {selected && (
                    <Check className="text-status-success size-5 shrink-0" aria-hidden="true" />
                  )}
                </button>
              </li>
            );
          })}
        {showSkeletons &&
          Array.from({ length: SKELETON_COUNT }, (_, index) => (
            <li key={`skeleton:${index}`} aria-hidden="true">
              <ToolCardSkeleton />
            </li>
          ))}
      </ul>
      {/* The dialog clips the viewport observer's margin. Bring the sentinel
        two rows inside the grid so loading starts before the last card. */}
      {(more || hasMore) && (
        <div
          className="pointer-events-none absolute inset-x-0 bottom-0 flex h-full max-h-64 [&>div]:w-full"
          aria-hidden="true"
        >
          <ScrollSentinel
            key={limit}
            hasMore
            loading={false}
            disabled={!more && (loading || failed)}
            onReach={() => (more ? setLimit(limit + BATCH) : loadMore?.())}
          />
        </div>
      )}
    </div>
  );
}
