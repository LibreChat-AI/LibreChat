import { useContext, useRef, useState } from 'react';
import { Button } from '@librechat/client';
import { Permissions, PermissionTypes } from 'librechat-data-provider';
import type { EventNoticeSlotProps } from '@librechat/chat/react';
import type { Subscription } from 'librechat-data-provider';
import { useEventGrant, useEventConnections, useEventSubscriptions } from '~/data-provider/Events';
import { grantWarning } from '~/components/SidePanel/Agents/Events/labels';
import EventGrant from '~/components/SidePanel/Agents/Events/EventGrant';
import { ChatContext, useChatContext } from '~/Providers/ChatContext';
import { subscriptionTitle } from '~/components/Automations/items';
import { useHasAccess, useLocalize } from '~/hooks';
import useEventsOffered from './useEventsOffered';

/** Mounted for the latest event turn alone, so a long chat asks about one grant. */
function Notice({ subscription }: { subscription: Subscription }) {
  const localize = useLocalize();
  const { ask, isSubmitting } = useChatContext();
  const canConfirm = useHasAccess({
    permissionType: PermissionTypes.AGENT_EVENTS,
    permission: Permissions.CREATE,
  });
  const grant = useEventGrant(subscription.id);
  const [open, setOpen] = useState(false);
  /** Set once this turn was seen to lack tools, so allowing them offers to go on with it. */
  const [asked, setAsked] = useState(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const connections = useEventConnections(open);
  const workspaces =
    connections.data?.find((item) => item.id === subscription.connection)?.shape?.codeWorkspaces ===
    true;
  /** Sent beside the composer: what is typed or staged there stays for the user's own message. */
  const goOn = () =>
    ask(
      { text: localize('com_ui_events_notice_continue_text') },
      { overrideFiles: [], overrideQuotes: [], overrideManualSkills: [], overrideReasoning: null },
    );
  const lack = grant.data != null ? grantWarning(grant.data) : undefined;
  const allowed = asked && grant.data?.state === 'active';
  if (!open && lack == null && !allowed) return null;
  /** Access that ended is named as the trigger's own page names it. */
  const shown = lack === 'com_ui_events_grant_expired' ? lack : 'com_ui_events_notice_no_tools';
  return (
    <div
      role="status"
      className="border-border-light text-text-secondary mt-1 flex flex-wrap items-center justify-between gap-2 border-t pt-2 text-xs"
    >
      <p className="min-w-0 flex-1 basis-48">
        {localize(allowed ? 'com_ui_events_notice_allowed' : shown)}
      </p>
      {allowed ? (
        <Button type="button" variant="outline" size="xs" disabled={isSubmitting} onClick={goOn}>
          {localize('com_ui_events_notice_continue')}
        </Button>
      ) : (
        canConfirm && (
          <Button
            ref={trigger}
            type="button"
            variant="outline"
            size="xs"
            onClick={() => {
              setAsked(true);
              setOpen(true);
            }}
          >
            {localize('com_ui_events_notice_choose')}
          </Button>
        )
      )}
      {open && (
        <EventGrant
          canConfirm={canConfirm}
          subscription={subscription}
          workspaces={workspaces}
          name={subscriptionTitle(subscription, localize)}
          onOpenChange={setOpen}
          triggerRef={trigger}
        />
      )}
    </div>
  );
}

function Latest({ subscription, agentId }: { subscription: string; agentId: string }) {
  const offered = useEventsOffered();
  const list = useEventSubscriptions(offered ? agentId : undefined);
  const found = offered ? list.data?.find((item) => item.id === subscription) : undefined;
  return found == null ? null : <Notice key={found.id} subscription={found} />;
}

/**
 * Says on an event's turn that the agent could read the event but use no tools, with the way to
 * allow them. Only on the latest turn: an older one is past acting on. A shared chat has no live
 * chat around it, and its reader has nothing to allow.
 */
export default function EventNotice({ subscription, agentId, messageId }: EventNoticeSlotProps) {
  const chat = useContext(ChatContext);
  if (!agentId || chat?.latestMessageId == null || chat.getMessages == null) return null;
  const { latestMessageId, getMessages } = chat;
  const latest =
    latestMessageId === messageId ||
    getMessages()?.find((message) => message.messageId === latestMessageId)?.parentMessageId ===
      messageId;
  return latest ? <Latest subscription={subscription} agentId={agentId} /> : null;
}
