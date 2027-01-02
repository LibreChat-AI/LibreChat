import {
  Alert,
  Button,
  ErrorCard,
  Spinner,
  AlertDialog,
  AlertDialogCancel,
  AlertDialogTitle,
  AlertDialogHeader,
  AlertDialogFooter,
  AlertDialogContent,
  AlertDialogDescription,
} from '@librechat/client';
import type { ReactNode, RefObject } from 'react';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import { useEventConnectionUsage } from '~/data-provider/Events';
import { useLocalize } from '~/hooks';

/**
 * Asks before something stops working, with a solid red action held open until it settles.
 * With `connection`, it always says that connection's events stop, then counts what uses it.
 */
export default function Confirm({
  open,
  title,
  children,
  connection,
  action,
  pending,
  error,
  triggerRef,
  onOpenChange,
  onConfirm,
}: {
  open: boolean;
  title: string;
  children?: ReactNode;
  connection?: string;
  action: string;
  pending: boolean;
  error?: string;
  /** The button that asked, which takes the focus back: no `AlertDialogTrigger` opens this. */
  triggerRef?: RefObject<HTMLButtonElement | null>;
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
      <AlertDialogContent
        className="w-11/12 max-w-md"
        onCloseAutoFocus={(event) => {
          if (triggerRef == null) return;
          event.preventDefault();
          triggerRef.current?.focus();
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          {(children != null || connection != null) && (
            <AlertDialogDescription asChild>
              <div className="text-text-secondary text-sm">
                {children}
                {connection != null && <Usage id={connection} open={open} />}
              </div>
            </AlertDialogDescription>
          )}
        </AlertDialogHeader>
        {error != null && <Alert variant="error">{error}</Alert>}
        <AlertDialogFooter className="justify-between">
          <AlertDialogCancel asChild>
            <Button type="button" variant="outline" disabled={pending}>
              {localize('com_ui_cancel')}
            </Button>
          </AlertDialogCancel>
          {/* A plain Button, not AlertDialogAction, which would close the dialog before the
              request settles. */}
          <Button
            type="button"
            variant="destructive"
            shape="nested"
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

function Usage({ id, open }: { id: string; open: boolean }) {
  const localize = useLocalize();
  const usage = useEventConnectionUsage(id, open);
  const usageFailure = useQueryFailure(usage, `${id}:${open}`);
  return (
    <div className="space-y-2">
      <p>{localize('com_ui_integrations_events_stop')}</p>
      {usage.isLoading && usageFailure == null && (
        <p>{localize('com_ui_events_connection_usage_loading')}</p>
      )}
      {usage.data != null && (
        <p>
          {localize('com_ui_events_connection_usage', {
            0: usage.data.subscriptions,
            1: usage.data.watches,
          })}
        </p>
      )}
      {usageFailure != null && (
        <ErrorCard
          inline
          message={localize('com_ui_events_connection_usage_error')}
          manualRetryFailed={usageFailure.manualRetryFailed}
          action={retryAction(usageFailure, localize('com_ui_retry'))}
        />
      )}
    </div>
  );
}
