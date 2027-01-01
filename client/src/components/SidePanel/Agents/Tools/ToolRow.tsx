import { memo, useId, useLayoutEffect, useRef, useState } from 'react';
import { resolveAppUrl } from 'librechat-data-provider';
import { Button, TooltipAnchor } from '@librechat/client';
import { Info, KeyRound, Settings, X } from 'lucide-react';
import type { SecretLine } from '~/components/Secrets/line';
import type { TranslationKeys } from '~/hooks/useLocalize';
import type { AgentItem, ItemStatus } from './items/types';
import { CompactStatusDot } from '~/components/MCP/MCPServerStatusIcon';
import { useWorkspace } from '~/components/Workspace/presentation';
import { isTextTruncated } from '~/components/MCP/mcpServerUtils';
import { hasConfigurableSettings } from './items/configurable';
import { getIconForItem } from './items/icons';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

interface Props {
  item: AgentItem;
  onInfo: (item: AgentItem) => void;
  /** Left out for an item that is always listed. */
  onRemove?: (item: AgentItem) => void;
  /** Which secrets of the agent it uses, in a few words. */
  secrets?: SecretLine;
  status?: Required<ItemStatus>;
}

function getSuffix(item: AgentItem): string | null {
  if (item.kind === 'action' && item.endpointCount > 0) return `· ${item.endpointCount}`;
  return null;
}

function getDescription(item: AgentItem, localize: (key: TranslationKeys) => string): string {
  if (item.kind === 'mcp') return item.description.trim();
  if (item.kind === 'tool' && item.unavailable) return item.description.trim();
  if (item.kind === 'builtin' && item.detail) return localize(item.detail);
  return '';
}

function RowIcon({ item }: { item: AgentItem }) {
  const { Icon, colorClass, iconUrl } = getIconForItem(item);
  const [imgError, setImgError] = useState(false);

  if (iconUrl && !imgError) {
    return (
      <span
        className="bg-surface-fixed flex size-7 shrink-0 items-center justify-center overflow-hidden rounded-md"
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
      className={cn('flex size-7 shrink-0 items-center justify-center rounded-md', colorClass)}
      aria-hidden="true"
    >
      <Icon className="size-3.5" strokeWidth={1.75} />
    </span>
  );
}

function ToolRowImpl({ item, onInfo, onRemove, secrets, status }: Props) {
  const localize = useLocalize();
  const workspace = useWorkspace();
  const hintId = useId();
  const descriptionRef = useRef<HTMLSpanElement>(null);
  const [isDescriptionTruncated, setIsDescriptionTruncated] = useState(false);
  const suffix = getSuffix(item);
  const displayName = item.kind === 'builtin' ? localize(item.name as TranslationKeys) : item.name;
  const detail = getDescription(item, localize);
  const description = workspace
    ? detail ||
      (item.kind === 'builtin' && item.description
        ? localize(item.description as TranslationKeys)
        : item.description)
    : detail;
  /** A tool that takes secrets has settings to choose them in. */
  const configurable = hasConfigurableSettings(item) || secrets != null;
  const DetailIcon = configurable ? Settings : Info;

  useLayoutEffect(() => {
    const element = descriptionRef.current;
    if (!element || !description) {
      setIsDescriptionTruncated(false);
      return;
    }
    const update = () => {
      setIsDescriptionTruncated(isTextTruncated(element));
    };
    update();

    let cancelled = false;
    document.fonts?.ready?.then(() => {
      if (!cancelled) {
        update();
      }
    });

    if (typeof ResizeObserver === 'undefined') {
      return () => {
        cancelled = true;
      };
    }

    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [description]);

  if (workspace) {
    const hint = secrets?.text || description;
    const action = configurable
      ? localize('com_ui_tools_configure')
      : localize('com_ui_tools_info');
    const remove = localize('com_agents_remove_tool', { name: displayName });
    return (
      <div className="hover:bg-surface-secondary flex h-12 items-center rounded-lg has-[[data-row-remove]:hover]:bg-transparent">
        <TooltipAnchor
          description={
            [status?.label, isDescriptionTruncated && hint].filter(Boolean).join(' · ') || action
          }
          enabled={!!status || isDescriptionTruncated}
          render={
            <button
              type="button"
              onClick={() => onInfo(item)}
              aria-describedby={hint ? hintId : undefined}
              aria-label={[displayName, status?.label, action].filter(Boolean).join(', ')}
              className="focus-visible:ring-focus-control flex h-full min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 text-start focus:outline-hidden focus-visible:ring-2 focus-visible:ring-inset"
            >
              <span className="relative shrink-0">
                <RowIcon item={item} />
                {status && (
                  <span
                    aria-hidden="true"
                    className={cn(
                      'border-surface-dialog absolute -end-0.5 -bottom-0.5 size-3 rounded-full border-2',
                      status.tone,
                    )}
                  />
                )}
                {!status && item.status === 'needs_setup' && (
                  <span className="absolute -inset-e-0.5 -bottom-0.5 flex">
                    <CompactStatusDot
                      isInitializing={false}
                      serverStatus={{ connectionState: 'error', requiresOAuth: false }}
                    />
                  </span>
                )}
              </span>
              <span className="min-w-0 flex-1">
                <span className="text-text-primary block truncate text-sm font-medium">
                  {displayName}
                </span>
                {hint && (
                  <span
                    className={cn(
                      'flex items-center gap-1 text-xs',
                      secrets?.alert ? 'text-status-error' : 'text-text-secondary',
                    )}
                  >
                    {secrets?.text && <KeyRound className="size-3 shrink-0" aria-hidden="true" />}
                    <span id={hintId} ref={descriptionRef} className="truncate">
                      {hint}
                    </span>
                  </span>
                )}
              </span>
            </button>
          }
        />
        {!status && item.status === 'needs_setup' && (
          <span role="status" className="sr-only">
            {localize('com_ui_tools_needs_setup')}
          </span>
        )}
        {onRemove && (
          <TooltipAnchor
            description={remove}
            render={
              <Button
                type="button"
                variant="quiet"
                size="icon-xs"
                shape="nested"
                className="me-2 shrink-0"
                data-row-remove=""
                onClick={() => onRemove(item)}
                aria-label={remove}
              >
                <X className="size-3.5" aria-hidden="true" />
              </Button>
            }
          />
        )}
      </div>
    );
  }

  return (
    <div className="group hover:bg-surface-secondary relative flex w-full items-center gap-2 rounded-lg px-2 py-1.5">
      <div
        className={cn(
          'flex min-w-0 flex-1 gap-2.5',
          description || secrets ? 'items-start' : 'items-center',
        )}
      >
        <RowIcon item={item} />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="text-text-primary flex min-w-0 items-center gap-1 truncate text-sm">
            <span className="truncate font-medium">{displayName}</span>
            {suffix && <span className="text-text-secondary shrink-0">{suffix}</span>}
          </span>
          {description && (
            <TooltipAnchor
              description={description}
              side="bottom"
              role={isDescriptionTruncated ? 'note' : undefined}
              focusable={isDescriptionTruncated}
              tabIndex={isDescriptionTruncated ? 0 : undefined}
              showOnHover={isDescriptionTruncated}
              enabled={isDescriptionTruncated}
              className="cursor-default"
              render={
                <span
                  ref={descriptionRef}
                  className="text-text-secondary text-xs max-sm:line-clamp-2 sm:truncate"
                >
                  {description}
                </span>
              }
            />
          )}
          {secrets?.text && (
            <span
              className={cn(
                'flex items-center gap-1 text-xs',
                secrets.alert ? 'text-status-error' : 'text-text-secondary',
              )}
            >
              <KeyRound className="size-3 shrink-0" aria-hidden="true" />
              <span className="min-w-0 truncate">{secrets.text}</span>
            </span>
          )}
        </div>
      </div>
      {status != null ? (
        <TooltipAnchor
          description={status.label}
          render={
            <span role="status" className="flex shrink-0 items-center">
              <span className={cn('size-1.5 rounded-full', status.tone)} aria-hidden="true" />
              <span className="sr-only">{status.label}</span>
            </span>
          }
        />
      ) : (
        item.status === 'needs_setup' && (
          <span role="status" className="flex shrink-0 items-center">
            <span className="bg-status-error size-1.5 rounded-full" aria-hidden="true" />
            <span className="sr-only">{localize('com_ui_tools_needs_setup')}</span>
          </span>
        )
      )}
      <div
        className={cn(
          'flex shrink-0 items-center gap-0.5',
          'no-touch:opacity-0 group-focus-within:opacity-100 group-hover:opacity-100',
        )}
      >
        <TooltipAnchor
          description={
            configurable ? localize('com_ui_tools_configure') : localize('com_ui_tools_info')
          }
          render={
            <Button
              variant="ghost"
              size="icon-xs"
              onClick={() => onInfo(item)}
              aria-label={
                configurable ? localize('com_ui_tools_configure') : localize('com_ui_tools_info')
              }
              className={cn(
                'text-text-secondary rounded-md',
                'hover:text-text-secondary focus-visible:opacity-100',
              )}
            >
              <DetailIcon className="size-3.5" aria-hidden="true" />
            </Button>
          }
        />
        {onRemove && (
          <TooltipAnchor
            description={localize('com_ui_tools_remove')}
            render={
              <Button
                variant="ghost"
                size="icon-xs"
                onClick={() => onRemove(item)}
                aria-label={localize('com_ui_tools_remove')}
                className={cn(
                  'text-text-secondary rounded-md',
                  'hover:text-text-secondary focus-visible:opacity-100',
                )}
              >
                <X className="size-3.5" aria-hidden="true" />
              </Button>
            }
          />
        )}
      </div>
    </div>
  );
}

const ToolRow = memo(ToolRowImpl);
export default ToolRow;
