import { useSetAtom } from 'jotai';
import { Button } from '@librechat/client';
import { useNavigate } from 'react-router-dom';
import { Permissions, PermissionTypes } from 'librechat-data-provider';
import type { EventSubscriptionSlotProps } from '@librechat/chat/react';
import useWorkspacePresentation from '~/hooks/Nav/useWorkspacePresentation';
import { useAskBeforeLeaving } from '~/components/Workspace/Page/guard';
import { automationsTargetAtom } from '~/components/Automations/state';
import { activePanelAtom } from '~/Providers/ActivePanelContext';
import { useEventSubscriptions } from '~/data-provider/Events';
import useSidebarToggle from '~/hooks/Nav/useSidebarToggle';
import { activityHref } from '~/components/Workspace/paths';
import { useGetStartupConfig } from '~/data-provider';
import { useHasAccess, useLocalize } from '~/hooks';

/**
 * The way from a turn an event started to the subscription it ran under: opens the subscription
 * directly in the Automations side panel (or its full-page editor in workspace mode), or shows a
 * note that the subscription is gone.
 */
export default function EventSubscription({ subscription, agentId }: EventSubscriptionSlotProps) {
  const localize = useLocalize();
  const { data: startupConfig } = useGetStartupConfig();
  const canUseEvents = useHasAccess({
    permissionType: PermissionTypes.AGENT_EVENTS,
    permission: Permissions.USE,
  });
  const offered =
    startupConfig?.agentEventsEnabled === true &&
    startupConfig.automationsUnavailable !== 'clustered' &&
    canUseEvents;
  const list = useEventSubscriptions(offered && agentId ? agentId : undefined);
  const setTarget = useSetAtom(automationsTargetAtom);
  const setPanel = useSetAtom(activePanelAtom);
  const { setSidebarOpen } = useSidebarToggle();
  const navigate = useNavigate();
  const workspace = useWorkspacePresentation();
  const askBeforeLeaving = useAskBeforeLeaving();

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
      onClick={() =>
        askBeforeLeaving(() => {
          if (workspace) {
            navigate(activityHref(`subscription=${encodeURIComponent(subscription)}`));
            return;
          }
          setTarget({ kind: 'event', id: subscription, agentId });
          setPanel('automations');
          setSidebarOpen(true);
        })
      }
    >
      {localize('com_ui_events_open_subscription')}
    </Button>
  );
}
