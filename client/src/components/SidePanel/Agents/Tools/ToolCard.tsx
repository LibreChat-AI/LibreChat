import { memo, useState } from 'react';
import { resolveAppUrl } from 'librechat-data-provider';
import { TooltipAnchor, VerifiedIcon } from '@librechat/client';
import { Check, Globe, Info, Settings, Star, User } from 'lucide-react';
import type { Ref } from 'react';
import type { TranslationKeys } from '~/hooks/useLocalize';
import type { AgentItem, ItemStatus } from './items/types';
import MCPServerContact, {
  shouldDisplayMCPServerContact,
  useMCPServerContactEnabled,
} from '~/components/MCP/MCPServerContact';
import { useWorkspace } from '~/components/Workspace/presentation';
import { hasConfigurableSettings } from './items/configurable';
import { useLocalize, useAuthContext } from '~/hooks';
import { getIconForItem } from './items/icons';
import { cn } from '~/utils';

interface ToolCardProps {
  item: AgentItem;
  selected: boolean;
  buttonRef?: Ref<HTMLButtonElement>;
  readOnly?: boolean;
  onToggle: (item: AgentItem) => void;
  onConfigure?: (item: AgentItem) => void;
  isFavorited?: boolean;
  onToggleFavorite?: (item: AgentItem) => void;
  /** A live state, such as an MCP server's connection, shown in place of the
   *  kind label, which is redundant wherever every card shares one kind. */
  status?: ItemStatus;
}

function useDisplayStrings(item: AgentItem): { name: string; description: string } {
  const localize = useLocalize();
  if (item.kind === 'builtin') {
    return {
      name: localize(item.name as TranslationKeys),
      description: item.description ? localize(item.description as TranslationKeys) : '',
    };
  }
  return { name: item.name, description: item.description ?? '' };
}

const KIND_LABEL_KEYS: Record<Exclude<AgentItem['kind'], 'skill'>, TranslationKeys> = {
  builtin: 'com_ui_tools_kind_official',
  tool: 'com_ui_tools_kind_tools',
  mcp: 'com_ui_tools_kind_mcp',
  action: 'com_ui_tools_kind_actions',
};

interface ItemIconProps {
  item: AgentItem;
  size: 'sm' | 'md';
}

function ItemIconView({ item, size }: ItemIconProps) {
  const { Icon, colorClass, iconUrl } = getIconForItem(item);
  const [imgError, setImgError] = useState(false);

  const tileClasses =
    size === 'md' ? 'h-10 w-10 rounded-xl text-base' : 'h-9 w-9 rounded-lg text-sm';
  const iconClasses = size === 'md' ? 'h-[1.125rem] w-[1.125rem]' : 'h-[1.125rem] w-[1.125rem]';

  if (iconUrl && !imgError) {
    return (
      <span
        className={cn(
          'bg-surface-fixed flex shrink-0 items-center justify-center overflow-hidden',
          tileClasses,
        )}
        aria-hidden="true"
      >
        <img
          src={resolveAppUrl(iconUrl)}
          alt=""
          className="h-full w-full object-cover"
          loading="lazy"
          onError={() => setImgError(true)}
        />
      </span>
    );
  }

  return (
    <span
      className={cn('flex shrink-0 items-center justify-center', tileClasses, colorClass)}
      aria-hidden="true"
    >
      <Icon className={iconClasses} strokeWidth={1.75} />
    </span>
  );
}

function ToolCardImpl({
  item,
  selected,
  buttonRef,
  readOnly,
  onToggle,
  onConfigure,
  isFavorited = false,
  onToggleFavorite,
  status,
}: ToolCardProps) {
  const localize = useLocalize();
  const { name, description } = useDisplayStrings(item);
  const { user } = useAuthContext();
  const mcpServerContactEnabled = useMCPServerContactEnabled();
  const isNative = item.kind === 'builtin';
  const isSkill = item.kind === 'skill';
  const workspace = useWorkspace();
  const serverStatus = item.kind === 'mcp' && onConfigure ? status : undefined;
  const serverCard = workspace && item.kind === 'mcp' && onConfigure != null;
  const kindLabel = isSkill
    ? null
    : localize(serverCard ? 'com_ui_mcp_server' : KIND_LABEL_KEYS[item.kind]);
  const canFavorite = onToggleFavorite !== undefined && item.kind !== 'action';
  const canConfigure = hasConfigurableSettings(item) && onConfigure !== undefined;
  const skill = item.kind === 'skill' ? item.skill : undefined;
  const isPublicSkill = skill?.isPublic === true;
  const isSharedSkill = skill != null && skill.author !== user?.id && Boolean(skill.authorName);
  const showInfoOnly = !canConfigure && !readOnly && onConfigure !== undefined;
  const showMcpContact =
    mcpServerContactEnabled && item.kind === 'mcp' && shouldDisplayMCPServerContact(item.server);
  const DetailIcon = canConfigure ? Settings : Info;

  return (
    /* touch:h-36 with touch:pb-9 on the content: where a coarse pointer exists the
     action cluster below is permanent rather than revealed on hover, so the card
     owes it a strip of its own. Without that the last line of a three-line
     description sits under the buttons for as long as the card is on screen. */
    <div
      className={cn(
        'group touch:h-36 relative flex h-32 w-full flex-col overflow-hidden rounded-2xl border',
        selected
          ? 'border-status-success bg-status-success/10 shadow-xs'
          : 'border-border-control hover:bg-surface-tertiary bg-transparent hover:shadow-xs',
      )}
    >
      <button
        type="button"
        ref={buttonRef}
        disabled={item.kind === 'tool' && item.unavailable && !selected}
        onClick={() => onToggle(item)}
        aria-pressed={readOnly ? undefined : selected}
        className={cn(
          'touch:pb-9 flex h-full w-full cursor-pointer flex-col gap-2 rounded-2xl p-4 text-start',
          isSkill && 'touch:pb-2.5 gap-1 py-2.5',
          isSkill && canFavorite && !isSharedSkill && !isPublicSkill && 'touch:pb-8 pb-8',
          showMcpContact && 'pb-9',
          'focus-visible:ring-focus-control focus:outline-hidden focus-visible:ring-2 focus-visible:ring-inset',
        )}
      >
        <div className="flex w-full items-start gap-3">
          {serverStatus?.label ? (
            <span className="relative shrink-0">
              <ItemIconView item={item} size="md" />
              <TooltipAnchor
                description={serverStatus.label}
                tabIndex={-1}
                render={
                  <span
                    aria-hidden="true"
                    className={cn(
                      'border-surface-dialog absolute end-0 bottom-0 size-3.5 rounded-full border-2',
                      serverStatus.tone,
                    )}
                  />
                }
              />
            </span>
          ) : (
            !isSkill && <ItemIconView item={item} size="md" />
          )}
          <div className="min-w-0 flex-1">
            <div className="flex items-start gap-1.5">
              <p className="text-text-primary flex min-w-0 flex-1 items-center gap-1 text-sm font-semibold">
                <span className="truncate">{name}</span>
                {isNative && (
                  <span className="text-status-verified shrink-0">
                    <VerifiedIcon
                      className="size-3.5"
                      aria-label={localize('com_ui_tools_native')}
                    />
                  </span>
                )}
              </p>
              <span
                className={cn('size-5 shrink-0', !selected && !onConfigure && 'hidden')}
                aria-hidden="true"
              >
                {selected && (
                  <span
                    className="bg-status-success-strong text-text-on-status flex size-5 shrink-0 items-center justify-center rounded-full"
                    aria-hidden="true"
                  >
                    <Check className="size-3" strokeWidth={3} />
                  </span>
                )}
              </span>
            </div>
            {serverStatus?.label && <span className="sr-only">{serverStatus.label}</span>}
            {status != null && !serverStatus?.label && (
              <p className="text-text-secondary flex min-w-0 items-center gap-1.5 text-xs">
                <span
                  aria-hidden="true"
                  className={cn('size-2 shrink-0 rounded-full', status.tone)}
                />
                {status.label && <span className="truncate">{status.label}</span>}
              </p>
            )}
            {(!status || serverCard) && kindLabel && (
              <p className="text-text-secondary text-2xs truncate tracking-wide uppercase">
                {kindLabel}
              </p>
            )}
          </div>
        </div>
        {description ? (
          <p
            className={cn(
              'text-text-secondary text-xs',
              isSkill ? 'line-clamp-4 leading-tight wrap-anywhere' : 'line-clamp-3 leading-snug',
              onConfigure && (isSkill ? 'line-clamp-3' : 'line-clamp-2'),
              serverCard && showMcpContact && 'line-clamp-1',
            )}
          >
            {description}
          </p>
        ) : (
          !serverCard &&
          kindLabel && (
            <p className="text-text-tertiary line-clamp-3 text-xs leading-snug italic">
              {isNative ? localize('com_ui_tools_native_short') : kindLabel}
            </p>
          )
        )}
        {(item.kind === 'action' && item.endpointCount > 0) || isPublicSkill || isSharedSkill ? (
          <div
            className={cn(
              'mt-auto flex w-full flex-wrap items-center gap-1.5',
              isSkill && canFavorite && (showInfoOnly ? 'pe-16' : 'pe-8'),
            )}
          >
            {item.kind === 'action' && item.endpointCount > 0 && (
              <span className="bg-surface-tertiary text-text-tertiary text-3xs inline-flex items-center gap-1 rounded-full px-2 py-0.5">
                {localize(
                  item.endpointCount === 1
                    ? 'com_ui_tools_endpoint_count_one'
                    : 'com_ui_tools_endpoint_count',
                  { count: item.endpointCount },
                )}
              </span>
            )}
            {isSharedSkill && skill && (
              <TooltipAnchor
                description={localize('com_ui_tools_shared_by', { name: skill.authorName })}
                tabIndex={-1}
                render={
                  <span
                    className="bg-surface-tertiary text-text-tertiary text-3xs inline-flex max-w-[60%] items-center gap-1 rounded-full px-2 py-0.5"
                    aria-label={localize('com_ui_tools_shared_by', { name: skill.authorName })}
                  >
                    <User className="size-2.5 shrink-0" aria-hidden="true" />
                    <span className="truncate">{skill.authorName}</span>
                  </span>
                }
              />
            )}
            {isPublicSkill && (
              <TooltipAnchor
                description={localize('com_ui_sr_public_skill')}
                tabIndex={-1}
                render={
                  <span
                    className="bg-surface-tertiary text-text-tertiary text-3xs inline-flex items-center gap-1 rounded-full px-1.5 py-0.5"
                    aria-label={localize('com_ui_sr_public_skill')}
                  >
                    <Globe className="size-2.5" aria-hidden="true" />
                  </span>
                }
              />
            )}
          </div>
        ) : null}
      </button>
      {showMcpContact && item.kind === 'mcp' && (
        <MCPServerContact
          server={item.server}
          className="[&_a]:!text-text-secondary pointer-events-none absolute inset-s-4 inset-e-20 bottom-3 z-10 text-xs [&_a]:pointer-events-auto [&_a]:font-normal"
        />
      )}
      {(canFavorite || canConfigure || showInfoOnly) && (
        <div
          className={cn(
            'absolute inset-e-2 flex items-center gap-1',
            isSkill ? 'bottom-1' : 'bottom-2',
          )}
        >
          {(canConfigure || showInfoOnly) && (
            <TooltipAnchor
              description={
                canConfigure ? localize('com_ui_tools_configure') : localize('com_ui_tools_info')
              }
              render={
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onConfigure?.(item);
                  }}
                  aria-label={
                    canConfigure
                      ? localize('com_ui_tools_configure')
                      : localize('com_ui_tools_info')
                  }
                  className={cn(
                    'text-text-secondary flex size-7 items-center justify-center rounded-lg',
                    'hover:bg-surface-hover hover:text-text-primary transition duration-150',
                    'no-touch:opacity-0 group-focus-within:opacity-100 group-hover:opacity-100',
                    'focus-visible:ring-focus-control focus:outline-hidden focus-visible:opacity-100 focus-visible:ring-2',
                  )}
                >
                  <DetailIcon className="size-4" aria-hidden="true" />
                </button>
              }
            />
          )}
          {canFavorite && (
            <TooltipAnchor
              description={localize(isFavorited ? 'com_ui_unfavorite' : 'com_ui_favorite')}
              render={
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleFavorite?.(item);
                  }}
                  aria-pressed={isFavorited}
                  aria-label={localize(isFavorited ? 'com_ui_unfavorite' : 'com_ui_favorite')}
                  className={cn(
                    'text-text-secondary flex size-7 items-center justify-center rounded-lg',
                    'hover:bg-surface-hover hover:text-text-primary transition duration-150',
                    'group-focus-within:opacity-100 group-hover:opacity-100',
                    'focus-visible:ring-focus-control focus:outline-hidden focus-visible:opacity-100 focus-visible:ring-2',
                    !isFavorited && 'no-touch:opacity-0',
                    isFavorited && 'text-series-4 hover:text-series-4',
                  )}
                >
                  <Star
                    className={cn('size-4', isFavorited && 'fill-current')}
                    aria-hidden="true"
                  />
                </button>
              }
            />
          )}
        </div>
      )}
    </div>
  );
}

const ToolCard = memo(ToolCardImpl);
export default ToolCard;
