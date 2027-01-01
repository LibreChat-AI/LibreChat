import { useContext, useRef, useState } from 'react';
import { Permissions, PermissionTypes } from 'librechat-data-provider';
import type { ScheduleNoticeSlotProps } from '@librechat/chat/react';
import type { TSchedule } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import {
  useScheduleMCPConsent,
  useScheduleMCPConsentMutations,
} from '~/data-provider/Schedules/consent';
import { accessRequest, readAsked, scheduleHours } from '~/components/MCP/access';
import { grantWarning } from '~/components/SidePanel/Agents/Events/labels';
import Consent from '~/components/SidePanel/Schedules/Consent';
import AccessNotice, { isLatestTurn } from './AccessNotice';
import { ChatContext } from '~/Providers/ChatContext';
import { useSchedulesQuery } from '~/data-provider';
import { useHasAccess } from '~/hooks';

function Notice({ schedule }: { schedule: TSchedule }) {
  const { id, agent_id: agentId, needs, endsAt, finishedAt, name } = schedule;
  const canConfirm = useHasAccess({
    permissionType: PermissionTypes.SCHEDULES,
    permission: Permissions.CREATE,
  });
  const grant = useScheduleMCPConsent(id);
  const { confirm } = useScheduleMCPConsentMutations(id);
  const [open, setOpen] = useState(false);
  /** Set once this turn was seen to lack tools, so allowing them offers to go on with it. */
  const [asked, setAsked] = useState(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const view = grant.data;
  /** Made before access was asked for here, such a schedule runs with all its agent has. */
  const isFree = view?.state === 'missing' && !view.required;
  const lack = view != null && !isFree ? grantWarning(view) : undefined;
  const { held, missing } = readAsked(view, needs?.tools);
  const lacks = view != null && !isFree && (lack != null || missing.length > 0);
  const allowed = asked && view?.state === 'active' && !lacks;
  if (!open && !lacks && !allowed) return null;
  /** With no run to come there is nothing to allow, and a turn of the person needs no leave. */
  const isLast = finishedAt != null;
  const wanted = scheduleHours(endsAt);
  let says: TranslationKeys = 'com_ui_events_notice_short';
  if (allowed) says = 'com_ui_schedule_notice_allowed';
  else if (isLast) says = 'com_ui_schedule_notice_last';
  else if (view?.state === 'expired') says = 'com_ui_schedule_notice_expired';
  else if (lack != null) says = 'com_ui_schedule_notice_no_tools';
  return (
    <div className="border-border-light bg-surface-secondary mt-2 w-fit max-w-full min-w-0 self-end rounded-xl border px-3 pb-2">
      <AccessNotice
        says={says}
        hasFailed={confirm.isError}
        isBusy={confirm.isLoading || grant.isFetching}
        continueText={allowed || isLast ? 'com_ui_schedule_notice_continue_text' : undefined}
        triggerRef={trigger}
        onChoose={
          canConfirm && !allowed && !isLast
            ? () => {
                setAsked(true);
                setOpen(true);
              }
            : undefined
        }
        ask={
          canConfirm && !isLast && view != null && missing.length > 0
            ? {
                view,
                wanted,
                missing,
                agentId,
                why: needs?.why,
                onAllow: () => {
                  const request = accessRequest(view, [...held, ...missing], wanted);
                  if (!request) return;
                  setAsked(true);
                  confirm.mutate(request);
                },
              }
            : undefined
        }
      />
      {open && (
        <Consent
          id={id}
          name={name}
          canConfirm={canConfirm}
          onOpenChange={setOpen}
          triggerRef={trigger}
        />
      )}
    </div>
  );
}

function Latest({ schedule }: { schedule: string }) {
  const canUse = useHasAccess({
    permissionType: PermissionTypes.SCHEDULES,
    permission: Permissions.USE,
  });
  const { data } = useSchedulesQuery({ enabled: canUse, refetchInterval: false });
  const found = data?.schedules.find((item) => item.id === schedule);
  /** One made by hand got its tools on its own page. */
  return found?.origin == null ? null : <Notice key={found.id} schedule={found} />;
}

/** Says on a scheduled turn that the agent lacked tools, with the way to allow them. */
export default function ScheduleNotice({ schedule, messageId }: ScheduleNoticeSlotProps) {
  const chat = useContext(ChatContext);
  return isLatestTurn(chat, messageId) ? <Latest schedule={schedule} /> : null;
}
