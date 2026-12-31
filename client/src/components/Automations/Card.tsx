import { Chip } from '@librechat/client';
import { Clock, Webhook, Workflow } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { LocalizeFunction } from '~/common';
import type { AutomationItem } from './items';
import type { EntryProps } from './Menu';
import { Tile } from '~/components/Workspace/Tile';
import { useLocalize } from '~/hooks';
import { noteWarns } from './items';
import Menu from './Menu';
import Fix from './Fix';

function tileIcon(item: AutomationItem): LucideIcon {
  if (item.kind === 'schedule') {
    return Clock;
  }
  if (item.provider === 'webhook') {
    return Webhook;
  }
  return Workflow;
}

function renderTileBadge(item: AutomationItem, localize: LocalizeFunction) {
  if (item.note != null) return null;
  if (item.attention != null) {
    return (
      <Chip tone={item.attention.tone} className="shrink-0">
        {item.attention.label}
      </Chip>
    );
  }
  if (!item.enabled && item.finished !== true) {
    return (
      <span className="text-text-tertiary shrink-0 text-xs">
        {localize('com_ui_automations_state_off')}
      </span>
    );
  }
  return (
    <span className="text-text-tertiary shrink-0 text-xs tabular-nums">
      {item.next ?? localize('com_ui_automations_state_on')}
    </span>
  );
}

/** Room for what sits beside the menu: the step that gets a server back, or Tool access. */
function actionsGutter({ kind, missing, attention }: AutomationItem): string {
  if (missing?.step != null) return 'pe-20';
  return kind === 'event' && attention != null ? 'pe-12' : 'pe-2';
}

/** One schedule or event trigger on the page's grid. The card opens it; its menu is the row's. */
export default function Card({
  item,
  agentName,
  canWrite,
  canDelete,
  onOpen,
  onDeleted,
  onError,
  onActed,
}: EntryProps) {
  const localize = useLocalize();
  return (
    <div
      data-testid="automation-card"
      data-automation-id={item.id}
      data-automation-kind={item.kind}
      className="grid grid-cols-1"
    >
      <Tile
        icon={tileIcon(item)}
        title={item.name}
        description={[item.when, agentName].filter(Boolean).join(' · ')}
        badge={renderTileBadge(item, localize)}
        note={item.note}
        warning={noteWarns(item)}
        actionsGutter={actionsGutter(item)}
        onClick={onOpen}
        actions={
          <div className="flex items-end gap-1">
            {canWrite && item.schedule != null && item.missing?.step != null && (
              <Fix
                schedule={item.schedule}
                missing={item.missing}
                step={item.missing.step}
                onActed={onActed}
              />
            )}
            <Menu
              card={true}
              item={item}
              canWrite={canWrite}
              canDelete={canDelete}
              onOpen={onOpen}
              onDeleted={onDeleted}
              onError={onError}
            />
          </div>
        }
      />
    </div>
  );
}
