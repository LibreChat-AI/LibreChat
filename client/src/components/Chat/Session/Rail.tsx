import { useCallback, useEffect, useId, useLayoutEffect, useRef } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { PanelRight, Square, X } from 'lucide-react';
import { getToolDisplayLabel, isDocumentId } from '@librechat/chat';
import {
  Button,
  ErrorCard,
  EmptyState,
  IconButton,
  TooltipAnchor,
  useFocusTrap,
} from '@librechat/client';
import {
  resolveChildAgent,
  activeSubagentPanel,
  useParentSubagents,
  readableSubagentType,
  useOpenSubagentPanel,
  readableSubagentTitle,
  durableSubagentSelection,
  resolvePendingSubagentAgentId,
} from '@librechat/chat/react';
import type { BackgroundTasksView } from '../BackgroundTasks/useTasks';
import type { TaskRow } from '../BackgroundTasks/rows';
import type { SessionFilesView } from './useFiles';
import { useAgentsMapContext } from '~/Providers/AgentsMapContext';
import { visitTaskTarget } from '../BackgroundTasks/jump';
import { retryAction } from '~/hooks/useLoadFailure';
import { useForegroundIdentity } from './foreground';
import Section from '../BackgroundTasks/Section';
import { sessionWorkspaceSlot } from './state';
import { SessionChanges } from '../Work/Entry';
import { SESSION_RAIL_ID } from './state';
import { useWork } from '../Work/state';
import { useLocalize } from '~/hooks';
import SessionRow from './Row';
import Files from './Files';
import './sheet.css';

const isActive = (row: TaskRow) => row.status === 'running' || row.status === 'stopping';

type RowProps = React.ComponentProps<typeof SessionRow>;

function SubagentRow({
  row,
  parentAgentId,
  ...props
}: Omit<RowProps, 'agent' | 'title' | 'source'> & { parentAgentId?: string | null }) {
  const localize = useLocalize();
  const agentsMap = useAgentsMapContext();
  const live = useForegroundIdentity(row);
  const type = live?.subagentType ?? row.subagentType;
  const kind = live?.subagentKind ?? row.subagentKind;
  const ownAgentId =
    live?.agentId ??
    row.agentId ??
    (row.foreground != null && row.status === 'running' && kind == null
      ? resolvePendingSubagentAgentId(type, agentsMap)
      : undefined);
  const agent = resolveChildAgent(
    ownAgentId,
    type,
    parentAgentId == null ? undefined : agentsMap?.[parentAgentId],
    agentsMap,
    kind,
  );
  const alias =
    row.foreground != null && kind == null && type != null && isDocumentId(type)
      ? undefined
      : readableSubagentType(type, ownAgentId, kind);
  const source = agent?.name || alias || localize('com_ui_background_tasks_subagent');
  return (
    <SessionRow
      {...props}
      row={row}
      title={readableSubagentTitle(row.name, ownAgentId, kind) ?? source}
      source={source}
      agent={agent}
    />
  );
}

/**
 * What a conversation has going on beside its messages, grouped by kind: the subagents it
 * dispatched, then the tools it left running in the background. `sheet` is the small-screen
 * form, which covers the conversation instead of sitting next to it.
 */
export default function SessionRail({
  view,
  files,
  conversationId,
  agentId,
  sheet,
  onClose,
}: {
  view: BackgroundTasksView;
  /** The conversation's files and which of them it leaves out of later turns. */
  files: SessionFilesView;
  conversationId: string;
  /** The conversation's own agent, which a self-spawned subagent runs as. */
  agentId?: string | null;
  sheet: boolean;
  /** `restoreFocus` is false when the reader is leaving for something the rail pointed at. */
  onClose: (restoreFocus?: boolean) => void;
}) {
  const localize = useLocalize();
  const work = useWork(conversationId);
  const titleId = useId();
  const rootRef = useRef<HTMLElement | null>(null);
  const setRoot = useCallback((element: HTMLElement | null) => {
    rootRef.current = element;
  }, []);
  const setWorkspaceSlot = useSetAtom(sessionWorkspaceSlot);
  const workspaceSlot = useCallback(
    (element: HTMLDivElement | null) => {
      if (element != null) {
        setWorkspaceSlot({ id: conversationId, element, sheet });
        return;
      }
      setWorkspaceSlot((current) => (current?.id === conversationId ? null : current));
    },
    [conversationId, setWorkspaceSlot, sheet],
  );
  const closeRef = useRef<HTMLButtonElement>(null);
  const parent = useParentSubagents();
  const openSubagentPanel = useOpenSubagentPanel();
  const selection = useAtomValue(activeSubagentPanel);
  const selectedThreadId = selection?.durable?.threadId;
  const { rows, canStop, stop, isStopping } = view;
  const subagents = rows.filter((row) => row.kind === 'subagent');
  const tools = rows.filter((row) => row.kind === 'tool');
  const selectedForeground = subagents.filter(
    (row) =>
      row.foreground != null &&
      selection?.host === 'conversation' &&
      selection.durable == null &&
      selection.parentConversationId === conversationId &&
      selection.parentMessageId === row.messageId &&
      selection.toolCallId === row.toolCallId &&
      (selection.sessionPart?.stepId == null ||
        selection.sessionPart.stepId === row.foreground.stepId),
  );
  const selectedForegroundRow =
    selectedForeground.find((row) =>
      selection?.sessionPart == null
        ? row.foreground?.position === selection?.partIndex
        : row.foreground?.partIndex === selection.partIndex,
    ) ??
    (selection?.sessionPart?.stepId != null && selectedForeground.length === 1
      ? selectedForeground[0]
      : undefined);
  // Foreground calls are controlled by the parent turn's Stop button.
  const running = rows.filter((row) => row.foreground == null && isActive(row));
  const anyStoppable = running.some(canStop);
  const partiallyStoppable = running.some((row) => row.status === 'running' && !canStop(row));
  let stopAllLabel = localize('com_ui_background_tasks_stop_all');
  if (!anyStoppable) {
    stopAllLabel = localize('com_ui_background_tasks_cancel_disabled');
  } else if (partiallyStoppable) {
    stopAllLabel = localize('com_ui_background_tasks_stop_available');
  }

  /**
   * The sheet covers the page, so it holds focus and answers Escape the way the other sheets
   * do; the docked rail sits beside the page and leaves focus where it is. The trap starts on
   * the first control, which while something runs is the one that stops everything, so focus is
   * then moved to the close button.
   */
  useFocusTrap(rootRef, sheet, onClose);
  useEffect(() => {
    if (sheet) closeRef.current?.focus({ preventScroll: true });
  }, [sheet]);

  const orderedIds = [...subagents, ...tools].map((row) => row.id);
  const prevIdsRef = useRef<string[]>(orderedIds);
  const activeRow =
    typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement.closest<HTMLElement>('[data-testid="session-row"]')
      : null;
  const activeIndex =
    activeRow != null && rootRef.current?.contains(activeRow) === true
      ? Array.from(
          rootRef.current.querySelectorAll<HTMLElement>('[data-testid="session-row"]'),
        ).indexOf(activeRow)
      : -1;
  const activeId = activeIndex >= 0 ? prevIdsRef.current[activeIndex] : undefined;
  const nextFocusId =
    activeId != null && !orderedIds.includes(activeId)
      ? (prevIdsRef.current.slice(activeIndex + 1).find((id) => orderedIds.includes(id)) ??
        [...prevIdsRef.current.slice(0, activeIndex)]
          .reverse()
          .find((id) => orderedIds.includes(id)) ??
        null)
      : undefined;

  useLayoutEffect(() => {
    const nextIds = [
      ...rows.filter((row) => row.kind === 'subagent'),
      ...rows.filter((row) => row.kind === 'tool'),
    ].map((row) => row.id);
    prevIdsRef.current = nextIds;
    if (nextFocusId === undefined) {
      return;
    }
    const allRows = Array.from(
      rootRef.current?.querySelectorAll<HTMLElement>('[data-testid="session-row"]') ?? [],
    );
    const nextIndex = nextFocusId == null ? -1 : nextIds.indexOf(nextFocusId);
    const candidate = nextIndex >= 0 ? allRows[nextIndex] : undefined;
    const nextRow = candidate?.closest('[inert]') == null ? candidate : undefined;
    const target =
      nextRow?.querySelector<HTMLElement>('button:not([disabled]):not([aria-disabled="true"])') ??
      closeRef.current;
    target?.focus({ preventScroll: true });
  }, [rows, nextFocusId]);

  const openRow = useCallback(
    (row: TaskRow): boolean => {
      if (row.kind === 'tool') {
        return visitTaskTarget(row, sheet ? () => onClose(false) : undefined);
      }
      if (row.foreground != null) {
        if (openSubagentPanel == null || row.messageId == null || row.toolCallId == null) {
          return false;
        }
        if (sheet) onClose(false);
        openSubagentPanel({
          host: 'conversation',
          parentConversationId: conversationId,
          parentMessageId: row.messageId,
          toolCallId: row.toolCallId,
          partIndex: row.foreground.partIndex,
          sessionPart: { stepId: row.foreground.stepId },
          subagentType: row.subagentType ?? '',
          initialProgress: 0,
          isSubmitting: false,
        });
        return true;
      }
      if (
        openSubagentPanel == null ||
        parent.conversationId !== conversationId ||
        row.threadId == null ||
        row.taskId == null
      ) {
        return false;
      }
      const child = parent.byThreadId.get(row.threadId);
      if (child == null) return false;
      const selection = durableSubagentSelection(conversationId, child, row.taskId);
      if (selection == null) return false;
      /** On a small screen the thread opens as a sheet of its own, where this one stands. */
      if (sheet) onClose(false);
      openSubagentPanel({ ...selection, isSubmitting: false });
      return true;
    },
    [conversationId, onClose, openSubagentPanel, parent.byThreadId, parent.conversationId, sheet],
  );

  const stopRow = useCallback((row: TaskRow) => void stop(row), [stop]);

  const summary = (group: TaskRow[]) => {
    const active = group.filter(isActive).length;
    const failed = group.filter((row) => row.status === 'error').length;
    if (active > 0) {
      return (
        <span className="text-text-secondary pe-1 text-xs tabular-nums">
          {localize(
            active === 1
              ? 'com_ui_subagent_count_running_one'
              : 'com_ui_subagent_count_running_other',
            { 0: String(active) },
          )}
        </span>
      );
    }
    if (failed === 0) return undefined;
    return (
      <span className="text-status-error pe-1 text-xs tabular-nums">
        {localize(
          failed === 1 ? 'com_ui_subagent_count_failed_one' : 'com_ui_subagent_count_failed_other',
          { 0: String(failed) },
        )}
      </span>
    );
  };

  const toolRow = (row: TaskRow) => {
    const source = getToolDisplayLabel(row.name, localize);
    return (
      <SessionRow
        key={row.id}
        row={row}
        title={row.title ?? source}
        source={source}
        canStop={canStop(row)}
        isStopping={isStopping}
        onStop={stopRow}
        onOpen={openRow}
      />
    );
  };

  const Root = sheet ? 'div' : 'aside';

  return (
    <Root
      id={SESSION_RAIL_ID}
      ref={setRoot}
      role={sheet ? 'dialog' : undefined}
      aria-modal={sheet || undefined}
      aria-labelledby={titleId}
      data-testid="session-rail"
      data-session-sheet={sheet ? '' : undefined}
      className="bg-surface-sidebar text-text-primary flex h-full w-full shrink-0 flex-col"
    >
      <div className="flex h-[3.25rem] shrink-0 items-center gap-1 ps-4 pe-2">
        <h2 id={titleId} className="min-w-0 flex-1 truncate text-sm font-semibold">
          {localize('com_ui_session')}
        </h2>
        {running.length > 0 && (
          <TooltipAnchor
            description={stopAllLabel}
            render={
              <span
                role={!anyStoppable ? 'group' : undefined}
                aria-label={!anyStoppable ? stopAllLabel : undefined}
                tabIndex={!anyStoppable ? 0 : undefined}
                className="inline-flex"
              >
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  aria-label={stopAllLabel}
                  disabled={!anyStoppable || isStopping}
                  onClick={() => void view.stopAll()}
                  data-testid="session-stop-all"
                >
                  <Square className="me-1.5 size-2.5 fill-current" aria-hidden="true" />
                  {localize('com_ui_session_stop_all')}
                </Button>
              </span>
            }
          />
        )}
        <IconButton
          ref={closeRef}
          variant="ghost"
          size="sm"
          label={localize('com_ui_session_close')}
          onClick={() => onClose()}
        >
          <X className="size-[1.0625rem]" aria-hidden="true" />
        </IconButton>
      </div>
      <div
        data-session-sheet-body={sheet ? '' : undefined}
        className="min-h-0 flex-1 space-y-4 overflow-y-auto px-2 pb-3"
      >
        {view.incomplete && (
          <p role="status" className="text-status-warning px-2 text-sm">
            {localize('com_ui_background_tasks_incomplete')}
          </p>
        )}
        {view.loadFailure && (
          <div className="px-2">
            <ErrorCard
              inline
              message={localize('com_ui_background_tasks_load_failed')}
              manualRetryFailed={view.loadFailure.manualRetryFailed}
              action={retryAction(view.loadFailure, localize('com_ui_retry'))}
            />
            {!view.incomplete && (
              <p className="text-text-secondary mt-1 text-xs">
                {localize('com_ui_background_tasks_load_failed_hint')}
              </p>
            )}
          </div>
        )}
        {view.stopFailed && (
          <p role="alert" className="text-status-error px-2 text-sm">
            {localize('com_ui_background_tasks_stop_failed')}
          </p>
        )}
        <div ref={workspaceSlot} className="peer empty:hidden" />
        {subagents.length > 0 && (
          <Section
            dense
            label={localize('com_ui_agent_subagents')}
            count={subagents.length}
            action={summary(subagents)}
          >
            {subagents.map((row) => (
              <SubagentRow
                key={row.id}
                row={row}
                parentAgentId={agentId}
                selected={
                  (row.threadId != null && row.threadId === selectedThreadId) ||
                  row === selectedForegroundRow
                }
                canStop={canStop(row)}
                isStopping={isStopping}
                onStop={stopRow}
                onOpen={openRow}
              />
            ))}
          </Section>
        )}
        {tools.length > 0 && (
          <Section
            dense
            label={localize('com_ui_background_tasks')}
            count={tools.length}
            action={summary(tools)}
          >
            {tools.map(toolRow)}
          </Section>
        )}
        <SessionChanges id={conversationId} close={sheet ? () => onClose(false) : undefined} />
        <Files view={files} />
        {!work?.files.length &&
          rows.length === 0 &&
          files.rows.length === 0 &&
          !view.loadFailed &&
          !view.incomplete && (
            <div className="peer-not-empty:hidden">
              <EmptyState icon={PanelRight} title={localize('com_ui_session_empty')} />
            </div>
          )}
      </div>
    </Root>
  );
}
