import { createContext, useCallback, useRef, useState } from 'react';
import type { ConnectionProvider, Subscription, TSchedule } from 'librechat-data-provider';
import { useAskBeforePanelSwitch } from '~/components/Workspace/Page/guard';
import { afterRemoval } from '~/components/SidePanel/Agents/Tools/List';
import useColumns from '~/components/SidePanel/Agents/Page/columns';

type Target =
  | { kind: 'schedule'; schedule?: TSchedule }
  | { kind: 'event'; subscription?: Subscription; provider?: ConnectionProvider };

export interface Selection {
  target: Target;
  agentId: string;
  trigger: HTMLElement | null;
  key: number;
  successor?: ReturnType<typeof afterRemoval>;
}

interface Access {
  canSchedules: boolean;
  canEvents: boolean;
  canCreateSchedules: boolean;
  canCreateEvents: boolean;
}

function allowed(target: Target, access: Access) {
  if (target.kind === 'schedule') {
    return access.canSchedules && (target.schedule != null || access.canCreateSchedules);
  }
  return access.canEvents && (target.subscription != null || access.canCreateEvents);
}

/** The list can move between columns or into the locked view without moving the editor. */
export function useAgentEditor(agentId: string | undefined, access: Access) {
  const section = useRef<HTMLElement>(null);
  const add = useRef<HTMLButtonElement | null>(null);
  const setAdd = useCallback((button: HTMLButtonElement | null) => {
    // A refresh below the schedule limit can replace the Add menu with a single button.
    if (!button && add.current === document.activeElement) {
      queueMicrotask(() => {
        if (document.activeElement === document.body) (add.current ?? section.current)?.focus();
      });
    }
    add.current = button;
  }, []);
  const [selection, select] = useState<Selection | null>(null);
  const sequence = useRef(0);
  const ask = useAskBeforePanelSwitch();
  const columns = useColumns();
  if (selection && (selection.agentId !== agentId || !allowed(selection.target, access))) {
    select(null);
  }
  function open(target: Target, trigger: HTMLElement | null = add.current) {
    if (!agentId || !allowed(target, access)) return;
    ask(() =>
      select({
        target,
        agentId,
        trigger,
        successor: afterRemoval(trigger),
        key: ++sequence.current,
      }),
    );
  }
  function close(reason?: 'deleted') {
    select(null);
    requestAnimationFrame(() => {
      const trigger =
        reason === 'deleted' ? selection?.successor?.(section.current) : selection?.trigger;
      (trigger?.isConnected && !trigger.matches(':disabled')
        ? trigger
        : (add.current ?? section.current)
      )?.focus();
    });
  }
  function beforeChange(change: () => void) {
    if (!selection) return change();
    ask(() => {
      select(null);
      change();
    });
  }
  return {
    section,
    add: setAdd,
    open,
    close,
    selection,
    columns,
    ask,
    beforeChange,
    returning: !selection && sequence.current > 0,
  };
}

export const AgentEditorContext = createContext<ReturnType<typeof useAgentEditor> | null>(null);
