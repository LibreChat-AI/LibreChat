import { memo, useCallback, useMemo, useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { Button, cn, useLocalize } from '@librechat/client';
import type { CSSProperties, NamedExoticComponent, ReactElement, ReactNode } from 'react';
import type { TranslationKeys } from '@librechat/client';
import type { WakeupSlotProps } from '../../react/messages/host';
import type { WakeupTask } from '../../core/parts/wakeup';
import { subagentStatusIcon, subagentStatusLabelKey } from '../../react/subagents/status';
import useLazyCollapseBody from '../../react/parts/useLazyCollapseBody';
import { renderMarkdown as defaultRenderMarkdown } from '../renderers';
import SystemEventHeader, { SystemEventIcon } from './SystemEvent';
import { useSubagentTaskPanel } from '../../react/subagents/task';
import { getToolDisplayLabel } from '../../core/parts/toolLabels';
import BackgroundTaskCard from '../parts/BackgroundTaskCard';
import useExpandCollapse from '../parts/useExpandCollapse';
import { localizeTaskResult } from '../subagents/notice';
import StackedToolIcons from '../parts/StackedToolIcons';
import { useMessagePartsHost } from '../../react/host';
import useServerIcons from '../../react/parts/icons';

const SUBAGENT_HEADER_KEYS = {
  completed: 'com_ui_wakeup_subagent_completed',
  error: 'com_ui_wakeup_subagent_errored',
  cancelled: 'com_ui_wakeup_subagent_cancelled',
} as const satisfies Record<WakeupTask['status'], TranslationKeys>;

const threadStatus = (status: WakeupTask['status']): 'completed' | 'failed' | 'cancelled' =>
  status === 'error' ? ('failed' as const) : status;

/** The outcome glyph, colored for success only: a failure already paints the
 *  header label with the warning role. */
function SubagentOutcomeIcon({
  status,
}: {
  status: ReturnType<typeof threadStatus>;
}): ReactElement {
  const StatusIcon = subagentStatusIcon(status);
  return (
    <SystemEventIcon>
      <StatusIcon size={14} className={cn(status === 'completed' && 'text-status-success')} />
    </SystemEventIcon>
  );
}

function WakeupTaskCard({
  task,
  conversationId,
}: {
  task: WakeupTask;
  conversationId?: string | null;
}): ReactElement {
  const localize = useLocalize();
  const { renderMarkdown = defaultRenderMarkdown } = useMessagePartsHost();
  const durableTask = useMemo(
    () => ({
      threadId: task.threadId,
      taskId: task.taskId,
      subagentType: task.subagentType,
      settled: task.status === 'completed',
    }),
    [task.status, task.subagentType, task.taskId, task.threadId],
  );
  const { selection, open: openActivity } = useSubagentTaskPanel(durableTask, conversationId);
  const status = threadStatus(task.status);
  const StatusIcon = subagentStatusIcon(status);
  const hasResult = task.result.trim() !== '';

  return (
    <div className="my-1.5 min-w-0">
      <div className="text-text-secondary flex min-h-6 items-center gap-1.5 text-xs">
        <StatusIcon
          size={13}
          aria-hidden
          className={cn('shrink-0', status === 'failed' && 'text-status-error')}
        />
        <span className="shrink-0">{localize(subagentStatusLabelKey(status))}</span>
        {selection != null && openActivity != null && (
          /** The trigger identity attributes let the panel's close handler
           *  return keyboard focus to this button. */
          <Button
            type="button"
            variant="quiet"
            size="xs"
            className="ms-auto shrink-0"
            onClick={openActivity}
            data-subagent-tool-call={selection.toolCallId}
            data-subagent-parent-message={selection.parentMessageId}
            data-subagent-part-index={selection.partIndex}
          >
            {localize('com_ui_wakeup_view_activity')}
            <ArrowUpRight className="size-3.5 rtl:-scale-x-100" aria-hidden="true" />
          </Button>
        )}
      </div>
      {hasResult && (
        <div className="markdown prose prose-sm message-content light text-text-primary mt-2 max-h-96 w-full max-w-none overflow-y-auto pe-1 break-words">
          {renderMarkdown({
            content: localizeTaskResult(task.result, localize),
            variant: 'lite',
            isLatestMessage: false,
            codeExecution: false,
          })}
        </div>
      )}
    </div>
  );
}

/**
 * Collapsible task card for a host-authored wake-up continuation: the durable
 * result that woke this agent, rendered in the tool-call visual family instead
 * of the raw model-facing prompt.
 */
const Wakeup: NamedExoticComponent<WakeupSlotProps> = memo(function Wakeup({
  display,
  conversationId,
}: WakeupSlotProps): ReactElement {
  const localize = useLocalize();
  const { names: mcpServerNames, icons: mcpIconMap } = useServerIcons();
  const autoExpand = useMessagePartsHost().useAutoExpandTools();
  const [isExpanded, setIsExpanded] = useState(autoExpand);
  const { style: expandStyle, ref: expandRef } = useExpandCollapse(isExpanded);
  const { shouldRenderBody, mountBody, handleTransitionEnd } = useLazyCollapseBody(isExpanded);

  const handleToggle = useCallback(() => {
    mountBody();
    setIsExpanded((previous) => !previous);
  }, [mountBody]);

  const anyFailed = display.tasks.some((task) => task.status !== 'completed');
  const headerLabel = useMemo(() => {
    if (display.kind === 'subagent') {
      const status = display.tasks[0]?.status ?? 'completed';
      return localize(SUBAGENT_HEADER_KEYS[status]);
    }
    if (display.tasks.length > 1) {
      return localize('com_ui_wakeup_tasks_finished', { 0: String(display.tasks.length) });
    }
    if (display.tasks[0]?.status === 'cancelled') {
      return localize('com_ui_wakeup_task_cancelled');
    }
    if (display.tasks[0]?.status === 'error') {
      return localize('com_ui_wakeup_task_errored');
    }
    return localize('com_ui_wakeup_task_finished');
  }, [display.kind, display.tasks, localize]);

  /** A subagent's report is headed by the agent's own name and face on its row,
   *  so its header line carries only the outcome. */
  const nameSummary = useMemo(() => {
    if (display.kind === 'subagent') {
      return '';
    }
    const seen = new Set<string>();
    const labels: string[] = [];
    for (const task of display.tasks) {
      if (task.toolName == null || task.toolName === '') continue;
      const label = getToolDisplayLabel(task.toolName, localize, mcpServerNames);
      if (seen.has(label)) continue;
      seen.add(label);
      labels.push(label);
    }
    if (labels.length > 3) {
      return `${labels.slice(0, 3).join(', ')}, +${labels.length - 3}`;
    }
    return labels.join(', ');
  }, [display.kind, display.tasks, localize, mcpServerNames]);

  const toolIconNames = useMemo(
    () => display.tasks.map((task) => task.toolName ?? ''),
    [display.tasks],
  );

  return (
    <div className={cn('max-w-full', shouldRenderBody && 'w-[36rem]')}>
      {/** The header line's ink and spacing; the button itself takes no fill or padding. */}
      <div className="text-text-secondary py-1">
        <Button
          variant="disclosure"
          size="bare"
          type="button"
          onClick={handleToggle}
          aria-expanded={isExpanded}
          aria-label={headerLabel}
        >
          <SystemEventHeader
            live
            icon={
              display.kind === 'subagent' ? (
                <SubagentOutcomeIcon
                  status={threadStatus(display.tasks[0]?.status ?? 'completed')}
                />
              ) : (
                <StackedToolIcons
                  toolNames={toolIconNames}
                  mcpIconMap={mcpIconMap}
                  mcpServerNames={mcpServerNames}
                  maxIcons={4}
                />
              )
            }
            label={headerLabel}
            detail={nameSummary}
            expanded={isExpanded}
            warning={anyFailed}
          />
        </Button>
      </div>
      <div
        className="tool-call-expand"
        style={
          {
            '--tool-expand-rows': expandStyle.gridTemplateRows,
            '--tool-expand-opacity': expandStyle.opacity,
            '--tool-expand-transition': expandStyle.transition,
          } as CSSProperties
        }
        onTransitionEnd={handleTransitionEnd}
        aria-hidden={!isExpanded}
        data-testid="wakeup-panel"
      >
        {shouldRenderBody && (
          <div className="overflow-hidden" ref={expandRef}>
            <div className="pb-1">
              {display.kind === 'subagent' && (
                <div className="text-text-secondary mt-1 text-xs">
                  {localize('com_ui_wakeup_explainer')}
                </div>
              )}
              {display.tasks.map((task) =>
                display.kind === 'background_tool' ? (
                  <div key={task.taskId} className="my-2 ps-7">
                    <BackgroundTaskCard
                      task={{
                        taskId: task.taskId,
                        toolName: task.toolName ?? '',
                        status: task.status,
                        result: task.result,
                      }}
                      mcpIconMap={mcpIconMap}
                      mcpServerNames={mcpServerNames}
                    />
                  </div>
                ) : (
                  <WakeupTaskCard key={task.taskId} task={task} conversationId={conversationId} />
                ),
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
});

Wakeup.displayName = 'Wakeup';

export default Wakeup;

/** How a row draws a wake-up when its host names no renderer: the package's `Wakeup`. */
export function renderWakeup(props: WakeupSlotProps): ReactNode {
  return <Wakeup {...props} />;
}
