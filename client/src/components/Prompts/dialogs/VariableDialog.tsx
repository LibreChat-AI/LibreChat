import React, { useCallback, useMemo, useRef } from 'react';
import { useRecoilValue } from 'recoil';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { OGDialog, OGDialogTitle, OGDialogContent } from '@librechat/client';
import type { TPromptGroup } from 'librechat-data-provider';
import VariableForm from '../forms/VariableForm';
import { detectVariables } from '~/utils';
import store from '~/store';

interface VariableDialogProps extends Omit<DialogPrimitive.DialogProps, 'onOpenChange'> {
  onClose: () => void;
  group: TPromptGroup | null;
  /** Resolved prompt text; falls back to the production prompt when absent. */
  promptText?: string;
}

/** Reads the composer preference only while the dialog shows its form, and hands it down. */
function DialogForm(props: Omit<React.ComponentProps<typeof VariableForm>, 'enterToSend'>) {
  const enterToSend = useRecoilValue(store.enterToSend);
  return <VariableForm {...props} enterToSend={enterToSend} />;
}

const VariableDialog: React.FC<VariableDialogProps> = ({ open, onClose, group, promptText }) => {
  const handleOpenChange = (open: boolean) => {
    if (!open) {
      onClose();
    }
  };

  const typed = useRef(false);
  const handleTypedChange = useCallback((value: boolean) => {
    typed.current = value;
  }, []);

  const mainText = promptText ?? group?.productionPrompt?.prompt ?? '';
  const hasVariables = useMemo(() => detectVariables(mainText), [mainText]);
  if (!group) {
    return null;
  }

  if (!hasVariables) {
    return null;
  }

  return (
    <OGDialog open={open} onOpenChange={handleOpenChange}>
      <OGDialogContent
        className="text-text-primary max-h-[90vh] max-w-full overflow-y-auto md:max-w-[60vw]"
        /* A stray click must not drop typed text. Escape and the close button still close. */
        onInteractOutside={(event) => {
          if (typed.current) {
            event.preventDefault();
          }
        }}
      >
        <OGDialogTitle>{group.name}</OGDialogTitle>
        <DialogForm
          group={group}
          onClose={onClose}
          promptText={promptText}
          onTypedChange={handleTypedChange}
        />
      </OGDialogContent>
    </OGDialog>
  );
};

export default VariableDialog;
