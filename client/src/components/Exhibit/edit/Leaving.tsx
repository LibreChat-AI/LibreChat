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
  const { hold, release } = edit;
  const guard = useCallback(
    (go: () => void, cancel?: () => void) => {
      hold();
      setTarget({ go, cancel });
    },
    [hold],
  );
  const guardId = useRegisterLeaveGuard(isUnsaved, guard);
  useUnloadGuard(isUnsaved, guardId);
  return (
    <>
      <LeaveHistoryGuard guardId={guardId} />
      <Leave
        open={target != null}
        description={localize(ended ? ENDED[ended] : 'com_ui_exhibit_editor_leave')}
        canSave={!ended}
        isSaving={edit.isSaving}
        onOpenChange={(open) => {
          if (!open) {
            target?.cancel?.();
            setTarget(null);
            release(true);
          }
        }}
        onDiscard={() => {
          setTarget(null);
          release(false);
          edit.drop();
          target?.go();
        }}
        onSave={() => {
          setTarget(null);
          /** A save that was running when the question came may have left nothing to save. */
          if (!isUnsaved) {
            release(false);
            target?.go();
            return;
          }
          /**
           * A save that did not land, or that more was typed during, keeps the person here, and
           * `onFailed` shows the editor.
           */
          void edit.save('').then((isSaved) => {
            if (isSaved) {
              release(false);
              target?.go();
              return;
            }
            target?.cancel?.();
            release(true);
            onFailed();
          });
        }}
      />
    </>
  );
}
