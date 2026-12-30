import { useId, useRef } from 'react';
import { Clock } from 'lucide-react';
import { Button, Chip, TooltipAnchor } from '@librechat/client';
import type { EntryProps } from './Menu';
import { statusDot } from '~/components/SidePanel/Agents/ChannelStatus';
import { ProviderIcon } from '~/components/Events/Provider';
import { useLocalize } from '~/hooks';
import { noteWarns } from './items';
import { cn } from '~/utils';
import Menu from './Menu';
import Fix from './Fix';

interface RowProps extends Omit<EntryProps, 'onOpen'> {
  /** `div` inside a list that draws the list items itself. */
  as?: 'li' | 'div';
  onOpen: (opener: HTMLButtonElement | null) => void;
}

/** Reserve the menu button's space so the status stays put on hover and focus. */
export default function Row({
  as: Root = 'li',
  item,
  agentName,
  canWrite,
  canDelete,
  onOpen,
  onDeleted,
  onError,
  onActed,
}: RowProps) {
  const localize = useLocalize();
  const statusId = useId();
  const openerRef = useRef<HTMLButtonElement | null>(null);
  const open = () => onOpen(openerRef.current);
  const state = localize(
    item.enabled ? 'com_ui_automations_state_on' : 'com_ui_automations_state_off',
  );
  const scheduled = item.kind === 'schedule';
  const renderStatus = () => {
    if (item.note != null) return null;
    if (item.attention != null) {
      return <Chip tone={item.attention.tone}>{item.attention.label}</Chip>;
    }
    if (scheduled && !item.next) {
      return null;
    }
    return <span className="text-text-tertiary tabular-nums">{item.next ?? state}</span>;
  };

  return (
    <Root
      data-testid="automation-row"
      data-automation-id={item.id}
      data-automation-kind={item.kind}
      className="group hover:bg-surface-hover focus-within:bg-surface-hover has-data-open:bg-surface-hover relative flex items-center rounded-lg"
    >
      <Button
        ref={openerRef}
        type="button"
        variant="row-content"
        aria-describedby={statusId}
        className="min-w-0 flex-1"
        onClick={open}
      >
        <span className="flex min-w-0 flex-1 items-center gap-3 py-2">
          <span
            aria-hidden="true"
            className="bg-surface-tertiary text-text-primary relative flex size-8 shrink-0 items-center justify-center rounded-lg"
          >
            {scheduled ? (
              <>
                <Clock className="size-4" aria-hidden="true" />
                <TooltipAnchor
                  description={state}
                  focusable={false}
                  render={<span className={statusDot(item.enabled ? 'active' : 'disabled')} />}
                />
              </>
            ) : (
              <ProviderIcon provider={item.provider ?? 'webhook'} className="size-4" />
            )}
          </span>
          <span className="flex min-w-0 flex-1 flex-col">
            <span
              dir="auto"
              className={cn(
                'truncate text-sm font-medium',
                item.enabled ? 'text-text-primary' : 'text-text-secondary',
              )}
            >
              {item.name}
            </span>
            <span
              dir="auto"
              className={cn(
                'truncate text-xs font-normal',
                noteWarns(item) ? 'text-text-warning' : 'text-text-secondary',
              )}
            >
              {item.note ?? [item.when, agentName].filter(Boolean).join(' · ')}
            </span>
          </span>
        </span>
      </Button>
      <span className="me-2 flex max-w-40 shrink-0 items-center gap-1">
        <span id={statusId} className="truncate text-xs">
          {scheduled &&
            item.finished !== true &&
            (item.enabled || item.note == null || item.attention != null) && (
              <span className="sr-only">{state} </span>
            )}
          {renderStatus()}
        </span>
        {canWrite && item.schedule != null && item.missing?.step != null && (
          <Fix
            schedule={item.schedule}
            missing={item.missing}
            step={item.missing.step}
            onActed={onActed}
          />
        )}
        <Menu
          item={item}
          canWrite={canWrite}
          canDelete={canDelete}
          onOpen={open}
          onDeleted={onDeleted}
          onError={onError}
        />
      </span>
    </Root>
  );
}
