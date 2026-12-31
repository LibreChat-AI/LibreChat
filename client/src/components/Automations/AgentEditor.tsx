import { useLayoutEffect, useRef } from 'react';
import { useQuery } from '@tanstack/react-query';
import { QueryKeys } from 'librechat-data-provider';
import type { SubscriptionsResponse } from 'librechat-data-provider';
import type { Ref } from 'react';
import type { Selection } from './useAgentEditor';
import { useEventConnections } from '~/data-provider/Events';
import SchedulePanelEditor from './SchedulePanelEditor';
import { useSchedulesQuery } from '~/data-provider';
import EventPanelEditor from './EventPanelEditor';
import './agent.css';

export default function AgentEditor({
  selection: { target, agentId },
  columns,
  onClose,
}: {
  selection: Selection;
  columns: Ref<HTMLDivElement>;
  onClose: (reason?: 'deleted') => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  // Follow the list's cached results even as the list moves between page sections.
  const { data } = useQuery<SubscriptionsResponse>([QueryKeys.agentEventSubscriptions, agentId], {
    enabled: false,
  });
  const schedules = useSchedulesQuery({ enabled: false });
  const connections = useEventConnections(false);
  useLayoutEffect(() => {
    if (!root.current?.contains(document.activeElement)) {
      root.current?.querySelector('button')?.focus({ preventScroll: true });
    }
  }, [target]);

  const schedule = target.kind === 'schedule' ? target.schedule : undefined;
  const subscription = target.kind === 'event' ? target.subscription : undefined;
  const live = subscription && data?.subscriptions.find((item) => item.id === subscription.id);
  return (
    <div data-agent-automation="" data-page-form="">
      <div ref={columns} data-agent-columns="">
        <div
          ref={root}
          data-agent-column="main"
          className="border-border-light bg-surface-primary pointer-events-auto rounded-xl border p-1"
        >
          {target.kind === 'schedule' ? (
            <SchedulePanelEditor
              schedule={
                schedules.data?.schedules.find((item) => item.id === schedule?.id) ?? schedule
              }
              agentId={agentId}
              consentEnabled={schedules.data?.limits.mcpConsent === true}
              onBack={() => onClose()}
              onDeleted={() => onClose('deleted')}
            />
          ) : (
            <EventPanelEditor
              subscription={live ?? subscription}
              removed={subscription != null && data != null && !live}
              initialProvider={target.provider}
              connections={connections.data ?? []}
              agentId={agentId}
              decided={data?.actors}
              placeholders={data?.placeholders === true}
              ruleLimit={data?.rules}
              manualRuns={data?.manualRuns === true && data.recorded !== false}
              onBack={() => onClose()}
              onDeleted={() => onClose('deleted')}
            />
          )}
        </div>
      </div>
    </div>
  );
}
