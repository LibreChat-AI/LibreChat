import { useContext, useRef, useState } from 'react';
import { Button } from '@librechat/client';
import { parseEventOrigin } from '@librechat/chat';
import { Permissions, PermissionTypes } from 'librechat-data-provider';
import type { Subscription, Watch } from 'librechat-data-provider';
import type { EventNoticeSlotProps } from '@librechat/chat/react';
import type { TranslationKeys } from '~/hooks';
import {
  useAllowWatch,
  useEventGrant,
  useEventWatches,
  useEventConnections,
  useEventGrantMutations,
  useEventSubscriptions,
} from '~/data-provider/Events';
import { accessRequest, hoursUntil, readAsked } from '~/components/MCP/access';
import { grantWarning } from '~/components/SidePanel/Agents/Events/labels';
import EventGrant from '~/components/SidePanel/Agents/Events/EventGrant';
import { ChatContext, useChatContext } from '~/Providers/ChatContext';
import { subscriptionTitle } from '~/components/Automations/items';
import AccessNotice, { isLatestTurn } from './AccessNotice';
import { useHasAccess, useLocalize } from '~/hooks';
import useEventsOffered from './useEventsOffered';

/** Who can start the turns of this item, in the words of the card that asked to follow it. */
function sendersOf({ actors, bots }: Subscription, watch?: Watch): TranslationKeys {
  const hasBots = bots || watch?.bots === true;
  if (actors === 'any') {
    return hasBots ? 'com_ui_approval_subscribe_anyone' : 'com_ui_approval_subscribe_people';
  }
  return hasBots ? 'com_ui_approval_subscribe_write' : 'com_ui_approval_subscribe_people_write';
}

/** Mounted for the latest event turn alone, so a long chat asks about one grant. */
function Notice({ subscription, messageId }: { subscription: Subscription; messageId: string }) {
  const localize = useLocalize();
  const { conversation, getMessages } = useChatContext();
  const canConfirm = useHasAccess({
    permissionType: PermissionTypes.AGENT_EVENTS,
    permission: Permissions.CREATE,
  });
  const grant = useEventGrant(subscription.id);
  const [open, setOpen] = useState(false);
  /** Set once this turn was seen to lack tools, so allowing them offers to go on with it. */
  const [asked, setAsked] = useState(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const { confirm } = useEventGrantMutations(subscription.id);
  const watches = useEventWatches(conversation?.conversationId ?? undefined);
  const allow = useAllowWatch();
  const message = getMessages()?.find((entry) => entry.messageId === messageId);
  const origin = message && parseEventOrigin(message);
  /** By its key, since a repository can get another name. Only older turns have none. */
  const watch = watches.data?.find(
    ({ subscription: id, item, label }) =>
      id === subscription.id &&
      (origin?.key == null ? label === origin?.item : item === origin.key),
  );
  const connections = useEventConnections(open);
  const workspaces =
    connections.data?.find((item) => item.id === subscription.connection)?.shape?.codeWorkspaces ===
    true;
  const lack = grant.data != null ? grantWarning(grant.data) : undefined;
  const { held, missing } = readAsked(grant.data, watch?.needs?.tools);
  const isShort = lack == null && missing.length > 0;
  /** The person's choice for this item, which access given for the others leaves as it is. */
  const isWithout = lack == null && !isShort && watch?.tools === false;
  const allowed = asked && grant.data?.state === 'active' && !isShort && !isWithout;
  if (!open && lack == null && !isShort && !isWithout && !allowed) return null;
  const asksTools = canConfirm && grant.data != null && missing.length > 0;
  const isBusy = confirm.isLoading || allow.isLoading || grant.isFetching;
  const wanted = watch == null ? 1 : hoursUntil(watch.expiresAt);
  const allowAsked = () => {
    const request = grant.data && accessRequest(grant.data, [...held, ...missing], wanted);
    if (!request) return;
    setAsked(true);
    confirm.mutate(request);
  };
  /** Access that ended is named as the trigger's own page names it. */
  let says: TranslationKeys =
    lack === 'com_ui_events_grant_expired' ? lack : 'com_ui_events_notice_no_tools';
  if (allowed) says = 'com_ui_events_notice_allowed';
  else if (isWithout) says = 'com_ui_events_notice_without';
  else if (isShort) says = 'com_ui_events_notice_short';
  return (
    <>
      <AccessNotice
        says={says}
        isBusy={isBusy}
        triggerRef={trigger}
        hasFailed={confirm.isError || allow.isError}
        continueText={allowed ? 'com_ui_events_notice_continue_text' : undefined}
        onChoose={
          !allowed && canConfirm
            ? () => {
                setAsked(true);
                setOpen(true);
              }
            : undefined
        }
        ask={
          asksTools
            ? {
                wanted,
                missing,
                view: grant.data,
                why: watch?.needs?.why,
                agentId: subscription.agentId,
                who: sendersOf(subscription, watch),
                onAllow: allowAsked,
              }
            : undefined
        }
      >
        {isWithout && canConfirm && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={isBusy}
            onClick={() => {
              setAsked(true);
              allow.mutate(watch.id);
            }}
          >
            {localize('com_ui_events_notice_use')}
          </Button>
        )}
      </AccessNotice>
      {open && (
        <EventGrant
          fromChat
          canConfirm={canConfirm}
          subscription={subscription}
          workspaces={workspaces}
          name={subscriptionTitle(subscription, localize)}
          onOpenChange={setOpen}
          triggerRef={trigger}
        />
      )}
    </>
  );
}

function Latest({
  subscription,
  agentId,
  messageId,
}: {
  subscription: string;
  agentId: string;
  messageId: string;
}) {
  const offered = useEventsOffered();
  const list = useEventSubscriptions(offered ? agentId : undefined);
  const found = offered ? list.data?.find((item) => item.id === subscription) : undefined;
  return found == null ? null : (
    <Notice key={found.id} subscription={found} messageId={messageId} />
  );
}

/**
 * Says on an event's turn that the agent could read the event but use no tools, with the way to
 * allow them. Only on the latest turn: an older one is past acting on. A shared chat has no live
 * chat around it, and its reader has nothing to allow.
 */
export default function EventNotice({ subscription, agentId, messageId }: EventNoticeSlotProps) {
  const chat = useContext(ChatContext);
  return agentId && isLatestTurn(chat, messageId) ? (
    <Latest subscription={subscription} agentId={agentId} messageId={messageId} />
  ) : null;
}
