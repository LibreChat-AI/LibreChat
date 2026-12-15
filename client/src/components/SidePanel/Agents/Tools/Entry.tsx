import { memo, useId } from 'react';
import { Check, Info, Plus, Settings, Star } from 'lucide-react';
import { Button, TooltipAnchor, VerifiedIcon } from '@librechat/client';
import type { AgentItem, ItemStatus } from './items/types';
import { KIND_LABEL_KEYS, useDisplayStrings } from './ToolCard';
import { hasConfigurableSettings } from './items/configurable';
import { ItemIcon } from '../Builder/Row';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

interface EntryProps {
  item: AgentItem;
  selected: boolean;
  onToggle: (item: AgentItem) => void;
  onConfigure?: (item: AgentItem) => void;
  isFavorited?: boolean;
  onToggleFavorite?: (item: AgentItem) => void;
  status?: ItemStatus;
}

/** One library item as a row: its tile, name over a line about it, then Favorite,
 *  Configure where it has settings, and Add, which reads Added once it is on the agent. */
function EntryImpl({
  item,
  selected,
  onToggle,
  onConfigure,
  isFavorited = false,
  onToggleFavorite,
  status,
}: EntryProps) {
  const localize = useLocalize();
  const nameId = useId();
  const { name, description } = useDisplayStrings(item);
  const canFavorite = onToggleFavorite !== undefined && item.kind !== 'action';
  const canConfigure = hasConfigurableSettings(item) && onConfigure !== undefined;
  /** Web search with nothing to set still explains itself. */
  const infoOnly =
    item.kind === 'builtin' && item.id === 'web_search' && !canConfigure && onConfigure != null;
  const DetailIcon = canConfigure ? Settings : Info;
  const detailLabel = localize(canConfigure ? 'com_ui_tools_configure' : 'com_ui_tools_info');
  const favoriteLabel = localize(isFavorited ? 'com_ui_unfavorite' : 'com_ui_favorite');
  const line = status?.label ?? (description || localize(KIND_LABEL_KEYS[item.kind]));

  return (
    <div className="hover:bg-surface-tertiary -mx-2 flex min-h-12 items-center gap-3 rounded-lg px-2 py-1">
      <ItemIcon item={item} />
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-center gap-1">
          <span id={nameId} className="text-text-primary truncate text-sm">
            {name}
          </span>
          {item.kind === 'builtin' && (
            <span className="text-status-verified shrink-0">
              <VerifiedIcon className="size-3.5" aria-label={localize('com_ui_tools_native')} />
            </span>
          )}
        </span>
        <span className="text-text-secondary flex min-w-0 items-center gap-1.5 text-xs">
          {status != null && (
            <span aria-hidden="true" className={cn('size-2 shrink-0 rounded-full', status.tone)} />
          )}
          <span className="truncate">{line}</span>
        </span>
      </div>
      {canFavorite && (
        <TooltipAnchor
          description={favoriteLabel}
          render={
            <Button
              type="button"
              variant="quiet"
              size="icon-sm"
              aria-pressed={isFavorited}
              aria-label={favoriteLabel}
              aria-describedby={nameId}
              onClick={() => onToggleFavorite?.(item)}
            >
              <Star className={cn('size-4', isFavorited && 'fill-current')} aria-hidden="true" />
            </Button>
          }
        />
      )}
      {(canConfigure || infoOnly) && (
        <TooltipAnchor
          description={detailLabel}
          render={
            <Button
              type="button"
              variant="quiet"
              size="icon-sm"
              aria-label={detailLabel}
              aria-describedby={nameId}
              onClick={() => onConfigure?.(item)}
            >
              <DetailIcon className="size-4" aria-hidden="true" />
            </Button>
          }
        />
      )}
      <Button
        type="button"
        variant={selected ? 'quiet' : 'outline'}
        size="sm"
        className="shrink-0"
        aria-pressed={selected}
        aria-label={localize('com_ui_add_item', { 0: name })}
        onClick={() => onToggle(item)}
      >
        {selected ? (
          <Check className="size-4" aria-hidden="true" />
        ) : (
          <Plus className="size-4" aria-hidden="true" />
        )}
        {localize(selected ? 'com_ui_added' : 'com_ui_add')}
      </Button>
    </div>
  );
}

const Entry = memo(EntryImpl);
export default Entry;
