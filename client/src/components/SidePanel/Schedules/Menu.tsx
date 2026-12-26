import { useRef, useState } from 'react';
import { Button, Spinner, TooltipAnchor } from '@librechat/client';
import { Play, RotateCcw, ShieldCheck, Trash2 } from 'lucide-react';
import type { TSchedule } from 'librechat-data-provider';
import type { MenuItemProps } from '~/common/menus';
import More, { hasItems } from '~/components/Workspace/Page/More';
import DeleteSchedule from './DeleteSchedule';
import useScheduleActions from './actions';
import { useLocalize } from '~/hooks';
import Consent from './Consent';

/** What can be done to a schedule besides editing it. Delete and Run now sit in the bar
 *  as their own buttons; its MCP authorization and discarding edits stay behind "...". */
export default function Menu({
  schedule,
  canWrite,
  canInspectConsent,
  dirty,
  busy = false,
  actions,
  onDiscard,
  onDeleted,
}: {
  schedule: TSchedule;
  canWrite: boolean;
  canInspectConsent: boolean;
  /** Whether the form holds edits the stored schedule does not have. */
  dirty: boolean;
  /** Whether a save or Active toggle is in flight against this schedule's revision. */
  busy?: boolean;
  actions: ReturnType<typeof useScheduleActions>;
  onDiscard: () => void;
  onDeleted: () => void;
}) {
  const localize = useLocalize();
  const [deleting, setDeleting] = useState(false);
  const [consenting, setConsenting] = useState(false);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const consentRef = useRef<HTMLButtonElement>(null);

  const items: MenuItemProps[] = [
    {
      label: localize('com_ui_schedule_consent_title'),
      icon: <ShieldCheck className="text-text-secondary size-4" aria-hidden="true" />,
      show: canInspectConsent,
      disabled: busy,
      ariaHasPopup: 'dialog',
      hideOnClick: false,
      ref: consentRef,
      onClick: () => setConsenting(true),
    },
    {
      label: localize('com_agents_editor_leave_discard'),
      icon: <RotateCcw className="text-text-secondary size-4" aria-hidden="true" />,
      show: dirty,
      disabled: busy,
      onClick: onDiscard,
    },
  ];

  return (
    <>
      {hasItems(items) && <More items={items} />}
      {canWrite && (
        <>
          <TooltipAnchor
            description={localize('com_ui_delete')}
            render={
              <Button
                ref={deleteRef}
                type="button"
                variant="outline"
                size="icon-button-sm"
                disabled={busy}
                aria-label={localize('com_ui_delete')}
                onClick={() => setDeleting(true)}
              >
                <Trash2 className="text-text-destructive size-4" aria-hidden="true" />
              </Button>
            }
          />
          <DeleteSchedule
            open={deleting}
            onOpenChange={setDeleting}
            triggerRef={deleteRef}
            scheduleId={schedule.id}
            scheduleName={schedule.name}
            onDeleted={onDeleted}
          />
          {/* Labeled like the agent page's Start Chat: the one thing to do with a saved item. */}
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={actions.running || busy || schedule.mcpWait != null}
            onClick={() => actions.runNow()}
          >
            {actions.running ? (
              <Spinner className="size-4" />
            ) : (
              <Play className="size-4" aria-hidden="true" />
            )}
            <span className="max-md:sr-only">{localize('com_ui_schedule_run_now')}</span>
          </Button>
        </>
      )}
      {consenting && (
        <Consent
          canConfirm={canWrite}
          id={schedule.id}
          name={schedule.name}
          onOpenChange={setConsenting}
          triggerRef={consentRef}
        />
      )}
    </>
  );
}
