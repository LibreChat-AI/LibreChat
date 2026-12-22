import { useRef, useState } from 'react';
import type { TArtifact } from 'librechat-data-provider';
import type { Dialog } from './Menu';
import Dialogs from './Dialogs';
import Menu from './Menu';

/** The menu of an artifact on its own page, with its dialogs. */
export default function Options({
  artifact,
  managed,
  shown,
}: {
  artifact: TArtifact;
  /** See `Menu`. */
  managed?: boolean;
  /** See `Dialogs`. */
  shown?: number;
}) {
  const trigger = useRef<HTMLButtonElement | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  return (
    <>
      <Menu
        managed={managed}
        artifact={artifact}
        shown={shown}
        isAsking={dialog !== null}
        onAsk={(_artifact, next, button) => {
          trigger.current = button;
          setDialog(next);
        }}
      />
      {dialog && (
        <Dialogs
          dialog={dialog}
          artifact={artifact}
          shown={shown}
          triggerRef={trigger}
          onClose={() => setDialog(null)}
        />
      )}
    </>
  );
}
