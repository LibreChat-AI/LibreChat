import { useCallback, useEffect, useRef, useState } from 'react';
import { useSetAtom } from 'jotai';
import { flushSync } from 'react-dom';
import { useFormContext } from 'react-hook-form';
import { EModelEndpoint } from 'librechat-data-provider';
import type { AgentForm } from '~/common';
import { useRegisterLeaveGuard, useUnloadGuard } from '~/components/Workspace/Page/guard';
import { activePanelAtom, retainedPanelAtom } from '~/Providers/ActivePanelContext';
import { useAgentPanelContext } from '~/Providers/AgentPanelContext';
import Leave from '~/components/Workspace/Page/Leave';
import { useSending, useUnsaved } from './unsaved';
import { Panel } from '~/common';

type Target = { go: (drop?: () => void) => void; cancel?: () => void; reason?: 'restore' };

/** Holds on to the sidebar builder's unsaved edits: the builder stays mounted behind another
 *  section, and a move that would lose them asks first, such as logging out, putting another
 *  agent in the builder, or reloading, which the browser asks about itself. */
export default function Leaving({
  onSaveAndLeave,
  isSaving,
  sent,
}: {
  /** Saves, then calls back once the save has landed. */
  onSaveAndLeave: (leave: () => void, onCancel?: () => void) => void;
  isSaving?: boolean;
  /** The form as the running save sent it. */
  sent?: AgentForm;
}) {
  const unsaved = useUnsaved();
  const sending = useSending(sent);
  const { reset, getValues } = useFormContext<AgentForm>();
  const retain = useSetAtom(retainedPanelAtom);
  const show = useSetAtom(activePanelAtom);
  const { setActivePanel } = useAgentPanelContext();
  const [target, setTarget] = useState<Target | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const guard = useCallback((go: Target['go'], cancel?: () => void, reason?: 'restore') => {
    opener.current = document.activeElement as HTMLElement | null;
    setTarget({ go, cancel, reason });
  }, []);
  const guardId = useRegisterLeaveGuard(unsaved, guard, {
    form: EModelEndpoint.agents,
    sending,
  });
  useUnloadGuard(unsaved, guardId);
  useEffect(() => {
    if (!unsaved) {
      return;
    }
    retain(EModelEndpoint.agents);
    return () => retain(null);
  }, [unsaved, retain]);
  /** The builder may be behind another section or the version history, where its fields are not
   *  mounted and so would be saved unchecked. It is brought forward before they are used. */
  const reveal = () =>
    flushSync(() => {
      show(EModelEndpoint.agents);
      setActivePanel((current) => (current === Panel.version ? Panel.builder : current));
    });
  return (
    <Leave
      isSaving={isSaving}
      triggerRef={opener}
      restoring={target?.reason === 'restore'}
      open={target != null}
      onOpenChange={(open) => {
        if (!open) {
          reveal();
          target?.cancel?.();
          setTarget(null);
        }
      }}
      onDiscard={() => {
        setTarget(null);
        /* The builder can outlive the move, so its edits are dropped as the move happens. */
        target?.go(() => reset());
      }}
      onSave={() => {
        setTarget(null);
        if (target != null) {
          reveal();
          onSaveAndLeave(() => {
            /* All of it is stored, so nothing is left to ask about or to hold over what the
               move loads. */
            reset(getValues());
            target.go();
          }, target.cancel);
        }
      }}
    />
  );
}
