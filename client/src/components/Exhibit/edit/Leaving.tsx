import { useCallback, useState } from 'react';
import type { Edit } from './useEdit';
import {
  useUnloadGuard,
  LeaveHistoryGuard,
  useRegisterLeaveGuard,
} from '~/components/Workspace/Page/guard';
import Leave from '~/components/Workspace/Page/Leave';
import useLocalize from '~/hooks/useLocalize';

type Target = { go: () => void; cancel?: () => void };

/**
 * Asks before unsaved edits are dropped: by leaving the page or the chat, by closing the panel, by
 * showing another version, or by reloading, which the browser asks about itself.
 */
export default function Leaving({ edit, onFailed }: { edit: Edit; onFailed: () => void }) {
  const localize = useLocalize();
  const isUnsaved = edit.changed.length > 0;
  const [target, setTarget] = useState<Target | null>(null);
  const guard = useCallback((go: () => void, cancel?: () => void) => setTarget({ go, cancel }), []);
  useUnloadGuard(isUnsaved);
  const guardId = useRegisterLeaveGuard(isUnsaved, guard);
  return (
    <>
      <LeaveHistoryGuard guardId={guardId} />
      <Leave
        open={target != null}
        description={localize('com_ui_exhibit_editor_leave')}
        onOpenChange={(open) => {
          if (!open) {
            target?.cancel?.();
            setTarget(null);
          }
        }}
        onDiscard={() => {
          setTarget(null);
          edit.drop();
          target?.go();
        }}
        onSave={() => {
          setTarget(null);
          /** A save that did not land keeps the person here, and `onFailed` shows the editor saying why. */
          void edit.save('').then((isSaved) => {
            if (isSaved) {
              target?.go();
              return;
            }
            target?.cancel?.();
            onFailed();
          });
        }}
      />
    </>
  );
}
