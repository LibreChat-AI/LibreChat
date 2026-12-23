import React from 'react';
import {
  Button,
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@librechat/client';
import { useMCPTitleMap } from '~/hooks/MCP/useMCPIconMap';
import { useLocalize } from '~/hooks';

export default function Revoke({
  serverName,
  kind,
  onConfirm,
  children,
  open,
  onOpenChange,
  triggerRef,
}: {
  serverName: string;
  kind: 'oauth' | 'credentials';
  onConfirm: () => void;
  children?: React.ReactElement;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  triggerRef?: React.RefObject<HTMLButtonElement>;
}) {
  const localize = useLocalize();
  const title = useMCPTitleMap().get(serverName) ?? serverName;
  return (
    <AlertDialog key={serverName} open={open} onOpenChange={onOpenChange}>
      {children && <AlertDialogTrigger asChild>{children}</AlertDialogTrigger>}
      <AlertDialogContent
        className="w-11/12 max-w-md"
        onCloseAutoFocus={(event) => {
          if (triggerRef?.current) {
            event.preventDefault();
            triggerRef.current.focus();
          }
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{localize('com_ui_mcp_revoke_title', { 0: title })}</AlertDialogTitle>
          <AlertDialogDescription>
            {localize(
              kind === 'oauth' ? 'com_ui_mcp_revoke_oauth' : 'com_ui_mcp_revoke_credentials',
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel asChild>
            <Button type="button" variant="outline">
              {localize('com_ui_cancel')}
            </Button>
          </AlertDialogCancel>
          <AlertDialogAction asChild>
            <Button type="button" variant="destructive" onClick={onConfirm}>
              {localize('com_ui_revoke')}
            </Button>
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
