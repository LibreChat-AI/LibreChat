import { useCallback, useState } from 'react';
import type { Edit, Ended } from './useEdit';
import {
  useUnloadGuard,
  LeaveHistoryGuard,
  useRegisterLeaveGuard,
} from '~/components/Workspace/Page/guard';
import Leave from '~/components/Workspace/Page/Leave';
import useLocalize from '~/hooks/useLocalize';
import { ENDED } from './useEdit';

type Target = { go: () => void; cancel?: () => void };

/**
 * Asks before unsaved edits are dropped: by leaving the page or the chat, by closing the panel, by
 * showing another version, or by reloading, which the browser asks about itself.
 */
export default function Leaving({
  edit,
  ended,
  onFailed,
}: {
  edit: Edit;
  /** Saving is over: the question says why, and offers no save. */
  ended?: Ended;
  onFailed: () => void;
}) {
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
        description={localize(ended ? ENDED[ended] : 'com_ui_exhibit_editor_leave')}
        canSave={!ended}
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
