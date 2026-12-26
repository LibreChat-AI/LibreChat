import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Spinner } from '@librechat/client';
import type { ScheduleMCPOutcome } from 'librechat-data-provider';
import type { LocalizeFunction } from '~/common';
import { isServerBack, needsRunToTell, recoveryOf, scheduleMCPStatusLabel } from './errors';
import { useClockFormat, useLocalize, useMCPServerManager } from '~/hooks';
import MCPConfigDialog from '~/components/MCP/MCPConfigDialog';
import { useMCPRefresh } from '~/hooks/MCP/useMCPRefresh';
import { getMessageTimestamp } from '~/utils';

interface RecoveryProps {
  outcomes: ScheduleMCPOutcome[];
  /** When the run that went without these servers started. */
  at?: string;
  /** The run did not take place for want of these servers, rather than going without them. */
  passed?: boolean;
  fallbackAgentId: string;
  agentNames?: Record<string, string>;
  /** Starts the schedule now, offered once the servers a run missed are back or only it can tell. */
  onRunAgain?: () => void;
  onOpenAgent: (agentId: string) => void;
}

/** What to say about a server a run went without, now that its connection is known. */
function describe(
  item: ScheduleMCPOutcome,
  title: string,
  time: string | undefined,
  passed: boolean,
  back: boolean,
  /** Trying it from here just failed, which the notice says rather than looking untouched. */
  tried: boolean,
  localize: LocalizeFunction,
): string {
  if (back && item.skipped !== true) return `${title}: ${localize('com_ui_schedule_mcp_ready')}`;
  if (!back && tried) return localize('com_ui_schedule_mcp_still_offline', { 0: title });
  if (item.status === 'mcp_unavailable' && item.skipped === true && time != null) {
    const offline = passed ? 'com_ui_schedule_mcp_offline_skipped' : 'com_ui_schedule_mcp_offline';
    return localize(back ? 'com_ui_schedule_mcp_back' : offline, {
      0: title,
      1: time,
    });
  }
  if (back) return localize('com_ui_schedule_mcp_connected', { 0: title });
  return `${title}: ${localize(scheduleMCPStatusLabel(item))}`;
}

/**
 * The servers a schedule's run went without, or was refused for: what happened, whether it still
 * holds, and the one step that fixes it, taken here. The connection is read only while there is
 * such a server to show, and the notice changes by itself once it is back.
 */
function Servers({
  outcomes,
  at,
  passed = false,
  fallbackAgentId,
  agentNames,
  onRunAgain,
  onOpenAgent,
}: RecoveryProps) {
  const localize = useLocalize();
  const hour12 = useClockFormat();
  const { i18n } = useTranslation();
  const {
    availableMCPServersMap,
    connectionViews,
    initializeServer,
    isInitializing,
    getServerStatusIconProps,
    getConfigDialogProps,
  } = useMCPServerManager({ observeToolAuthorization: true });
  useMCPRefresh({ enabled: true });
  const [tried, setTried] = useState<ReadonlySet<string>>(new Set());
  /** The run went ahead without these: a note for the owner, not a failure to announce. */
  const skipped = outcomes.every((item) => item.skipped === true);
  const time = getMessageTimestamp(at, i18n.language, hour12)?.absolute;
  const dialog = getConfigDialogProps();
  const missed = outcomes.filter((item) => item.skipped === true);
  const worthRunning =
    missed.length > 0 &&
    missed.every((item) => {
      const view = connectionViews[item.server];
      return isServerBack(item, view) || needsRunToTell(item, view);
    });

  const connect = async (item: ScheduleMCPOutcome) => {
    const response = await initializeServer(item.server);
    if (item.status !== 'mcp_unavailable' || response?.success === true) return;
    setTried((previous) => new Set(previous).add(item.server));
  };

  return (
    <div className="space-y-2" role={skipped ? 'status' : 'alert'}>
      {outcomes.map((item, index) => {
        const ownerId = item.agentId ?? fallbackAgentId;
        const known = availableMCPServersMap?.[item.server];
        const title = known?.title?.trim() || item.server;
        const view = connectionViews[item.server];
        const back = isServerBack(item, view);
        const step = back || needsRunToTell(item, view) ? undefined : recoveryOf(item);
        const busy = isInitializing(item.server);
        const owner = agentNames?.[ownerId] ?? ownerId;
        return (
          <div
            key={`${item.server}:${ownerId}:${item.status}:${index}`}
            className="text-text-secondary flex flex-wrap items-center justify-between gap-2 text-xs"
          >
            <p className="min-w-0 flex-1 basis-40">
              {describe(item, title, time, passed, back, !busy && tried.has(item.server), localize)}
              {/* Only for a subagent's server: the schedule's own agent is on the same screen. */}
              {ownerId !== fallbackAgentId && ` (${owner})`}
            </p>
            {step != null && known == null && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => onOpenAgent(ownerId)}
              >
                {localize('com_ui_schedule_mcp_open_agent')}
              </Button>
            )}
            {step != null && known != null && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={busy}
                aria-busy={busy}
                aria-label={`${title}: ${localize(step.label)}`}
                onClick={(event) => {
                  if (step.kind === 'configure') {
                    getServerStatusIconProps(item.server).onConfigClick(event);
                  } else {
                    void connect(item);
                  }
                }}
              >
                {busy && <Spinner className="size-3" aria-hidden="true" />}
                {localize(step.label)}
              </Button>
            )}
          </div>
        );
      })}
      {worthRunning && onRunAgain != null && (
        <Button type="button" variant="outline" size="xs" onClick={onRunAgain}>
          {localize(passed ? 'com_ui_schedule_run_now' : 'com_ui_schedule_mcp_run_again')}
        </Button>
      )}
      {dialog != null && (
        /* A portal's events still reach the schedule's form in React: saving there must not
           save the schedule. */
        <div onSubmit={(event) => event.stopPropagation()}>
          <MCPConfigDialog {...dialog} />
        </div>
      )}
    </div>
  );
}

export default function ScheduleMCPRecovery({ outcomes, ...props }: RecoveryProps) {
  const failures = outcomes.filter((item) => item.status !== 'ready');
  return failures.length === 0 ? null : <Servers {...props} outcomes={failures} />;
}
