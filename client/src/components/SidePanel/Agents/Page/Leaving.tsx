import { useCallback, useState } from 'react';
import { useRegisterLeaveGuard } from '~/components/Workspace/Page/guard';
import Leave from '~/components/Workspace/Page/Leave';
import { useUnsaved } from './unsaved';

type Target = { go: () => void; cancel?: () => void };

/** Asks before a move made from outside the sidebar builder, such as opening an automation
 *  editor in its place, drops the agent's unsaved edits. */
export default function Leaving({
  onSaveAndLeave,
}: {
  /** Saves, then calls back once the save has landed. */
  onSaveAndLeave: (leave: () => void) => void;
}) {
  const unsaved = useUnsaved();
  const [target, setTarget] = useState<Target | null>(null);
  const guard = useCallback((go: () => void, cancel?: () => void) => setTarget({ go, cancel }), []);
  useRegisterLeaveGuard(unsaved, guard);
  return (
    <Leave
      open={target != null}
      onOpenChange={(open) => {
        if (!open) {
          target?.cancel?.();
          setTarget(null);
        }
      }}
      onDiscard={() => {
        setTarget(null);
        target?.go();
      }}
      onSave={() => {
        setTarget(null);
        if (target != null) {
          onSaveAndLeave(target.go);
        }
      }}
    />
  );
}
