import { useSetAtom } from 'jotai';
import { Button } from '@librechat/client';
import { useNavigate } from 'react-router-dom';
import { Permissions, EModelEndpoint, PermissionTypes } from 'librechat-data-provider';
import type { EventSubscriptionSlotProps } from '@librechat/chat/react';
import { eventsFocusAtom } from '~/components/SidePanel/Agents/Events/focus';
import useWorkspacePresentation from '~/hooks/Nav/useWorkspacePresentation';
import { activePanelAtom } from '~/Providers/ActivePanelContext';
import { useEventSubscriptions } from '~/data-provider/Events';
import useSidebarToggle from '~/hooks/Nav/useSidebarToggle';
import { useGetEndpointsQuery } from '~/data-provider';
import { useHasAccess, useLocalize } from '~/hooks';

/**
 * The way from a turn an event started to the subscription it ran under: a button that opens
 * the agent builder on the conversation's agent with that subscription in view, or a note that
 * the subscription is gone. Shown only where the builder and its Events section are offered to
 * the reader, and only once the agent's subscriptions are read, so it never offers a way that
 * leads nowhere.
 */
export default function EventSubscription({ subscription, agentId }: EventSubscriptionSlotProps) {
  const localize = useLocalize();
  const { data: endpoints } = useGetEndpointsQuery();
  const canUseAgents = useHasAccess({
    permissionType: PermissionTypes.AGENTS,
    permission: Permissions.USE,
  });
  const canBuild = useHasAccess({
    permissionType: PermissionTypes.AGENTS,
    permission: Permissions.CREATE,
  });
  const canUseEvents = useHasAccess({
    permissionType: PermissionTypes.AGENT_EVENTS,
    permission: Permissions.USE,
  });
  const agents = endpoints?.[EModelEndpoint.agents];
  const offered =
    agents != null && agents.disableBuilder !== true && canUseAgents && canBuild && canUseEvents;
  const list = useEventSubscriptions(offered && agentId ? agentId : undefined);
  const setFocus = useSetAtom(eventsFocusAtom);
  const setPanel = useSetAtom(activePanelAtom);
  const { setSidebarOpen } = useSidebarToggle();
  const navigate = useNavigate();
  /* The workspace has no side panel to open: the builder is a page of its own there. */
  const workspace = useWorkspacePresentation();

  if (!offered || agentId == null || agentId === '' || !list.isSuccess) {
    return null;
  }
  if (!list.data.some((item) => item.id === subscription)) {
    return <span>{localize('com_ui_events_subscription_deleted')}</span>;
  }
  return (
    <Button
      type="button"
      variant="text-action"
      size="bare-xs"
      aria-label={localize('com_ui_events_open_subscription_label')}
      onClick={() => {
        setFocus({ agentId, subscription });
        if (workspace) {
          navigate(`/workspace/agents?agent=${encodeURIComponent(agentId)}`);
          return;
        }
        setPanel(EModelEndpoint.agents);
        setSidebarOpen(true);
      }}
    >
      {localize('com_ui_events_open_subscription')}
    </Button>
  );
}
