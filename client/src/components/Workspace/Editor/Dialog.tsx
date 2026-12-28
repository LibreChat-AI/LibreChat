import { createContext, useContext, useEffect, useState } from 'react';
import { Button, OGDialog, OGDialogClose, OGDialogTemplate } from '@librechat/client';
import type { ReactNode } from 'react';
import { useUnloadGuard } from '~/components/Workspace/Page/guard';
import Leave from '~/components/Workspace/Page/Leave';
import { useLocalize } from '~/hooks';

/** In the dialog, focus starts on the form's first field, which may only exist once the
 *  item has loaded. */
export function useEditorFocus(fieldId: string, enabled: boolean) {
  useEffect(() => {
    if (enabled) {
      document.getElementById(fieldId)?.focus();
    }
    // Only on mount: later renders must not pull focus back from wherever the person went.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

const OpenerContext = createContext<HTMLElement | null>(null);

/** Remembers what had focus when the editor opened, so closing hands it back to that list
 *  row even though the dialog itself is replaced once the item has loaded. */
export function EditorOpener({ children }: { children: ReactNode }) {
  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  return <OpenerContext.Provider value={opener}>{children}</OpenerContext.Provider>;
}

/** The shell a skill or a prompt is edited in beside the sidebar: the template every
 *  dialog uses, with who has access beside the title, and a footer that holds what can be
 *  done to the item on the left and Cancel and Save on the right. Closing it any way asks
 *  first while there are unsaved edits. */
export default function EditorDialog({
  title,
  className,
  dirty,
  focusId,
  leaveDescription,
  main,
  headerAction,
  leftButtons,
  buttons,
  readOnly = false,
  onClose,
  onSaveAndClose,
}: {
  title: string;
  className: string;
  /** Whether the form holds edits the stored item does not have. */
  dirty: boolean;
  /** The field focus starts in. */
  focusId: string;
  /** What is lost by closing, when it is not an agent's edits. */
  leaveDescription?: string;
  main: ReactNode;
  headerAction?: ReactNode;
  leftButtons?: ReactNode;
  buttons?: ReactNode;
  /** Without Save, the footer offers Close alone. */
  readOnly?: boolean;
  onClose: () => void;
  /** Saves, then calls back once the save has landed. */
  onSaveAndClose?: (close: () => void) => void;
}) {
  const localize = useLocalize();
  const [asking, setAsking] = useState(false);
  const opener = useContext(OpenerContext);
  useUnloadGuard(dirty);

  const onOpenChange = (open: boolean) => {
    if (open) {
      return;
    }
    if (dirty) {
      setAsking(true);
      return;
    }
    onClose();
  };

  return (
    <>
      <OGDialog open={true} onOpenChange={onOpenChange}>
        <OGDialogTemplate
          title={title}
          showCloseButton={false}
          showCancelButton={!readOnly}
          className={className}
          /* Start in the name, the first thing to fill in. Left to itself the dialog focuses
             the first control, which can be an info button that opens its card on focus. */
          onOpenAutoFocus={(event) => {
            const field = document.getElementById(focusId);
            if (field != null) {
              event.preventDefault();
              field.focus();
            }
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            opener?.focus();
          }}
          main={main}
          headerAction={headerAction}
          leftButtons={leftButtons}
          buttons={
            readOnly ? (
              <OGDialogClose asChild>
                <Button
                  id="editor-close"
                  type="button"
                  variant="outline"
                  aria-label={localize('com_ui_close')}
                >
                  {localize('com_ui_close')}
                </Button>
              </OGDialogClose>
            ) : (
              buttons
            )
          }
        />
      </OGDialog>
      <Leave
        open={asking}
        onOpenChange={setAsking}
        description={leaveDescription}
        onDiscard={() => {
          setAsking(false);
          onClose();
        }}
        onSave={() => {
          setAsking(false);
          onSaveAndClose?.(onClose);
        }}
      />
    </>
  );
}
