import {
  Button,
  Spinner,
  AlertDialog,
  AlertDialogTitle,
  AlertDialogHeader,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
} from '@librechat/client';
import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { useLocalize } from '~/hooks';

/**
 * The confirmation of the Slack and Discord dialogs: it asks in the title, names what it acts on,
 * and puts Cancel and a button named after the action together at the end.
 */
export default function Confirm({
  open,
  title,
  subject,
  description,
  action,
  variant = 'destructive',
  loading,
  disabled,
  onConfirm,
  onClose,
  onRestore,
  failure,
  children,
}: {
  open: boolean;
  title: string;
  /** The workspace, app, server or channel the action is for. */
  subject?: string;
  description: string;
  action: string;
  variant?: 'destructive' | 'submit';
  loading: boolean;
  disabled: boolean;
  onConfirm: () => void;
  onClose: () => void;
  /** Puts focus back on the control that opened this. */
  onRestore: () => void;
  /** A read that failed, with its Retry; once it is back, focus returns to Cancel. */
  failure?: ReactNode;
  /** Why the action cannot run, shown above the buttons. */
  children?: ReactNode;
}) {
  const localize = useLocalize();
  const cancel = useRef<HTMLButtonElement>(null);
  const failed = Boolean(failure);
  const recovered = useRef(failed);
  // The Retry that held focus is gone once the read is back.
  useEffect(() => {
    if (recovered.current && !failed) cancel.current?.focus();
    recovered.current = failed;
  }, [failed]);
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !loading) onClose();
      }}
    >
      <AlertDialogContent
        className="w-11/12 max-w-md"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          onRestore();
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            {/* A name a person typed may be one long word. */}
            <div className="min-w-0 space-y-1 text-sm [overflow-wrap:anywhere]">
              {subject && <p className="text-text-primary font-medium">{subject}</p>}
              <p className="text-text-secondary">{description}</p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        {failure}
        {children}
        <AlertDialogFooter>
          <AlertDialogCancel asChild className="mt-0">
            <Button ref={cancel} type="button" variant="outline" disabled={loading}>
              {localize('com_ui_cancel')}
            </Button>
          </AlertDialogCancel>
          <Button
            type="button"
            variant={variant}
            disabled={disabled || loading}
            aria-busy={loading}
            onClick={onConfirm}
          >
            {loading && <Spinner className="size-4" aria-hidden="true" />}
            {action}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
