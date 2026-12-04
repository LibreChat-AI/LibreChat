import { useNavigate } from 'react-router-dom';
import { Button, Spinner, OGDialog, OGDialogTemplate } from '@librechat/client';
import type { TSchedule } from 'librechat-data-provider';
import ScheduleMCPRecovery from './ScheduleMCPRecovery';
import { useLocalize } from '~/hooks';
import useScheduleForm from './form';
import { FORM_ID } from './values';
import Timing from './Timing';
import Fields from './Fields';
import Tools from './Tools';

interface ScheduleDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  schedule?: TSchedule;
  triggerRef?: React.MutableRefObject<HTMLButtonElement | null>;
  /** A new schedule's agent to start from, as when made from that agent's builder. */
  agentId?: string;
}

/** The editor in the sidebar, where there is no room for a page: the same fields and
 *  cadence sections the page uses, stacked in a dialog. */
export default function ScheduleDialog({
  open,
  onOpenChange,
  schedule,
  triggerRef,
  agentId,
}: ScheduleDialogProps) {
  const navigate = useNavigate();
  const localize = useLocalize();
  const f = useScheduleForm({ schedule, agentId, onDone: () => onOpenChange(false) });
  const saveLabel = localize(schedule ? 'com_ui_save' : 'com_ui_create');

  return (
    <OGDialog open={open} onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <OGDialogTemplate
        title={localize(schedule ? 'com_ui_schedule_edit' : 'com_ui_schedule_new')}
        showCloseButton={false}
        className="w-11/12 md:max-w-2xl"
        /* Start in the name, the first thing to fill in. Left to itself the dialog focuses
           the first control, the section's info button, which opens its card on focus. */
        onOpenAutoFocus={(event) => {
          const name = document.getElementById('schedule-name');
          if (name != null) {
            event.preventDefault();
            name.focus();
          }
        }}
        main={
          <form
            id={FORM_ID}
            noValidate={true}
            onSubmit={(event) => {
              // The dialog can open from inside another form, such as the agent builder's: React
              // carries a submit through the portal to that form, which would save it too.
              event.stopPropagation();
              void f.submit(event);
            }}
            className="flex flex-col gap-6"
          >
            <ScheduleMCPRecovery
              outcomes={f.mcpRecoveryOutcomes}
              fallbackAgentId={schedule?.agent_id ?? f.values.selectedAgentId}
              agentNames={f.agents.names}
              onOpenAgent={(ownerId) => {
                onOpenChange(false);
                navigate(`/c/new?agent_id=${encodeURIComponent(ownerId)}`);
              }}
            />
            <Fields f={f} dialog={true} />
            <Timing f={f} dialog={true} />
            <Tools f={f} />
          </form>
        }
        buttons={
          <Button
            type="submit"
            form={FORM_ID}
            variant="submit"
            disabled={!f.canSubmit}
            aria-label={saveLabel}
          >
            {f.isLoading ? <Spinner className="size-4" /> : saveLabel}
          </Button>
        }
      />
    </OGDialog>
  );
}
