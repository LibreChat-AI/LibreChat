import { useCallback, useEffect, useState } from 'react';
import { useSetAtom } from 'jotai';
import { flushSync } from 'react-dom';
import { useFormContext } from 'react-hook-form';
import { EModelEndpoint } from 'librechat-data-provider';
import type { AgentForm } from '~/common';
import { activePanelAtom, retainedPanelAtom } from '~/Providers/ActivePanelContext';
import { useRegisterLeaveGuard } from '~/components/Workspace/Page/guard';
import { useAgentPanelContext } from '~/Providers/AgentPanelContext';
import Leave from '~/components/Workspace/Page/Leave';
import { useUnsaved } from './unsaved';
import { Panel } from '~/common';

type Target = { go: () => void; cancel?: () => void };

/** Holds on to the sidebar builder's unsaved edits: the builder stays mounted behind another
 *  section, and a move made from outside it, such as opening an automation editor, asks first. */
export default function Leaving({
  onSaveAndLeave,
  isSaving,
}: {
  /** Saves, then calls back once the save has landed. */
  onSaveAndLeave: (leave: () => void, onCancel?: () => void) => void;
  isSaving?: boolean;
}) {
  const unsaved = useUnsaved();
  const { reset } = useFormContext<AgentForm>();
  const retain = useSetAtom(retainedPanelAtom);
  const show = useSetAtom(activePanelAtom);
  const { setActivePanel } = useAgentPanelContext();
  const [target, setTarget] = useState<Target | null>(null);
  const guard = useCallback((go: () => void, cancel?: () => void) => setTarget({ go, cancel }), []);
  useRegisterLeaveGuard(unsaved, guard);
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
        /* The builder can outlive the move, so the edits are dropped here. */
        reset();
        target?.go();
      }}
      onSave={() => {
        setTarget(null);
        if (target != null) {
          reveal();
          onSaveAndLeave(target.go, target.cancel);
        }
      }}
    />
  );
}
