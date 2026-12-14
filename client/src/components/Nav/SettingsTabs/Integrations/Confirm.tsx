import {
  Alert,
  Button,
  Spinner,
  AlertDialog,
  AlertDialogCancel,
  AlertDialogTitle,
  AlertDialogHeader,
  AlertDialogFooter,
  AlertDialogContent,
  AlertDialogDescription,
} from '@librechat/client';
import type { ReactNode } from 'react';
import { useLocalize } from '~/hooks';

/** Asks before something stops working, with a solid red action held open until it settles. */
export default function Confirm({
  open,
  title,
  children,
  action,
  pending,
  error,
  onOpenChange,
  onConfirm,
}: {
  open: boolean;
  title: string;
  children?: ReactNode;
  action: string;
  pending: boolean;
  error?: string;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}) {
  const localize = useLocalize();
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && pending) return;
        onOpenChange(next);
      }}
    >
      <AlertDialogContent className="w-11/12 max-w-md">
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          {children != null && (
            <AlertDialogDescription asChild>
              <div className="text-text-secondary text-sm">{children}</div>
            </AlertDialogDescription>
          )}
        </AlertDialogHeader>
        {error != null && <Alert variant="error">{error}</Alert>}
        <AlertDialogFooter>
          <AlertDialogCancel asChild>
            <Button type="button" variant="outline" disabled={pending}>
              {localize('com_ui_cancel')}
            </Button>
          </AlertDialogCancel>
          {/* A plain Button, not AlertDialogAction, whose own classes replace the destructive
              fill and which would close the dialog before the request settles. */}
          <Button
            type="button"
            variant="destructive"
            disabled={pending}
            aria-busy={pending}
            onClick={() => onConfirm()}
          >
            {pending && <Spinner className="size-4" aria-hidden="true" />}
            {action}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
