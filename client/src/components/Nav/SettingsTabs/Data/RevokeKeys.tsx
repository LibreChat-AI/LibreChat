import React, { useEffect, useRef, useState } from 'react';
import { useRevokeAllUserKeysMutation } from 'librechat-data-provider/react-query';
import {
  cn,
  OGDialogTemplate,
  Button,
  Label,
  OGDialog,
  OGDialogTrigger,
  Spinner,
  useToastContext,
} from '@librechat/client';
import { useLocalize } from '~/hooks';

export const RevokeKeys = ({
  disabled = false,
  setDialogOpen,
}: {
  disabled?: boolean;
  setDialogOpen?: (open: boolean) => void;
}) => {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const [open, setOpen] = useState(false);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const mountedRef = useRef(true);
  const restoreFocusRef = useRef(false);
  const revokeKeysMutation = useRevokeAllUserKeysMutation();
  const isLoading = revokeKeysMutation.isLoading;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) {
      restoreFocusRef.current = false;
      return;
    }
    if (!isLoading && restoreFocusRef.current) {
      restoreFocusRef.current = false;
      confirmRef.current?.focus();
    }
  }, [isLoading, open]);

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && isLoading) {
      return;
    }
    setOpen(nextOpen);
  };

  const onClick = () => {
    if (isLoading) {
      return;
    }
    restoreFocusRef.current = false;
    revokeKeysMutation.mutate(
      {},
      {
        onSuccess: () => {
          if (mountedRef.current) {
            setOpen(false);
            setDialogOpen?.(false);
          }
        },
        onError: () => {
          restoreFocusRef.current = true;
          showToast({
            message: localize('com_ui_revoke_key_error'),
            status: 'error',
          });
          if (mountedRef.current && confirmRef.current && !confirmRef.current.disabled) {
            restoreFocusRef.current = false;
            confirmRef.current.focus();
          }
        },
      },
    );
  };

  const revokeLabel = localize('com_ui_revoke');

  return (
    <div className="flex items-center justify-between">
      <Label variant="row" id="revoke-info-label">
        {localize('com_ui_revoke_info')}
      </Label>

      <OGDialog open={open} onOpenChange={handleOpenChange}>
        <OGDialogTrigger asChild>
          <Button
            variant="destructive-soft"
            disabled={disabled || isLoading}
            aria-labelledby="revoke-info-label"
          >
            {revokeLabel}
          </Button>
        </OGDialogTrigger>
        <OGDialogTemplate
          showCloseButton={false}
          title={localize('com_ui_revoke_keys')}
          className="max-w-[28.125rem] grid-cols-1"
          footerClassName="sm:flex-wrap"
          cancelDisabled={isLoading}
          onEscapeKeyDown={(event) => {
            if (isLoading) {
              event.preventDefault();
            }
          }}
          onInteractOutside={(event) => {
            if (isLoading) {
              event.preventDefault();
            }
          }}
          main={
            <Label className="text-start text-sm font-medium">
              {localize('com_ui_revoke_keys_confirm')}
            </Label>
          }
          selection={
            <Button
              ref={confirmRef}
              type="button"
              variant="destructive"
              onClick={onClick}
              disabled={isLoading}
              aria-busy={isLoading || undefined}
              aria-label={revokeLabel}
            >
              <span className="inline-grid place-items-center">
                <span
                  aria-hidden={isLoading || undefined}
                  className={cn('col-start-1 row-start-1', isLoading && 'opacity-0')}
                >
                  {revokeLabel}
                </span>
                {isLoading && <Spinner size={16} className="col-start-1 row-start-1 size-4" />}
              </span>
            </Button>
          }
        />
      </OGDialog>
    </div>
  );
};
