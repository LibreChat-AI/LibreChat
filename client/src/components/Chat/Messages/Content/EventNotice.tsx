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
import {
  accessEnd,
  accessRequest,
  accessTime,
  hoursUntil,
  readAsked,
} from '~/components/MCP/access';
import { grantWarning } from '~/components/SidePanel/Agents/Events/labels';
import EventGrant from '~/components/SidePanel/Agents/Events/EventGrant';
import { ChatContext, useChatContext } from '~/Providers/ChatContext';
import { subscriptionTitle } from '~/components/Automations/items';
import { useAgentsMapContext } from '~/Providers/AgentsMapContext';
import { useHasAccess, useLocalize } from '~/hooks';
import ToolNames from '~/components/MCP/ToolNames';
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
  const { ask, isSubmitting, conversation, getMessages } = useChatContext();
  const canConfirm = useHasAccess({
    permissionType: PermissionTypes.AGENT_EVENTS,
    permission: Permissions.CREATE,
  });
  const agents = useAgentsMapContext();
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
  /** Sent beside the composer: what is typed or staged there stays for the user's own message. */
  const goOn = () =>
    ask(
      { text: localize('com_ui_events_notice_continue_text') },
      { overrideFiles: [], overrideQuotes: [], overrideManualSkills: [], overrideReasoning: null },
    );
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
    <div
      role="status"
      className="border-border-light text-text-secondary mt-1 flex flex-wrap items-center justify-between gap-2 border-t pt-2 text-xs"
    >
      <p className="min-w-0 flex-1 basis-48">{localize(says)}</p>
      {asksTools && (
        <div className="flex w-full flex-col gap-2">
          {watch?.needs?.why && (
            <p className="wrap-anywhere">
              {localize('com_ui_follow_why', {
                why: watch.needs.why,
                agent: agents?.[subscription.agentId]?.name ?? localize('com_ui_agent'),
              })}
            </p>
          )}
          <ToolNames whole items={missing} tools={grant.data.tools} />
          <p>
            {localize('com_ui_access_who', { who: localize(sendersOf(subscription, watch)) })}{' '}
            {localize('com_ui_access_until', { time: accessTime(accessEnd(grant.data, wanted)) })}
          </p>
        </div>
      )}
      {(confirm.isError || allow.isError) && !isBusy && (
        <p role="alert" className="text-status-warning w-full">
          {localize('com_ui_events_error_grant')}
        </p>
      )}
      <div className="flex flex-wrap gap-2 empty:hidden">
        {asksTools && (
          <Button type="button" variant="outline" size="xs" disabled={isBusy} onClick={allowAsked}>
            {localize('com_ui_events_notice_allow', { count: missing.length })}
          </Button>
        )}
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
        {allowed && (
          <Button type="button" variant="outline" size="xs" disabled={isSubmitting} onClick={goOn}>
            {localize('com_ui_events_notice_continue')}
          </Button>
        )}
        {!allowed && canConfirm && (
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
        )}
      </div>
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
  if (!agentId || chat?.latestMessageId == null || chat.getMessages == null) return null;
  const { latestMessageId, getMessages } = chat;
  const latest =
    latestMessageId === messageId ||
    getMessages()?.find((message) => message.messageId === latestMessageId)?.parentMessageId ===
      messageId;
  return latest ? (
    <Latest subscription={subscription} agentId={agentId} messageId={messageId} />
  ) : null;
}
