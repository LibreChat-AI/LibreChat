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
} from '@librechat/client';
import type { MCPAuthValuesResponse, MCPServersListResponse } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { useMCPAuthValuesQuery } from '~/data-provider/Tools/queries';
import { useMCPServersQuery } from '~/data-provider';
import { useLocalize } from '~/hooks';

interface Copy {
  title: TranslationKeys;
  description: TranslationKeys;
  action: TranslationKeys;
}

/** Names what is removed. Until the saved values are read, everything the server can hold is. */
function describe(
  connected: boolean,
  server: MCPServersListResponse[string] | undefined,
  saved: MCPAuthValuesResponse | undefined,
): Copy {
  const fields = Object.values(server?.customUserVars ?? {});
  const values = saved ? Object.values(saved.authValueFlags).some(Boolean) : fields.length > 0;
  const usesSignIn = server?.requiresOAuth === true || server?.oauth != null;
  const signedIn = saved?.signedIn ?? (usesSignIn || !values);
  if (connected) {
    const action = 'com_ui_disconnect';
    const title = 'com_ui_mcp_disconnect_title';
    if (!values) return { title, action, description: 'com_ui_mcp_disconnect_sign_in' };
    return {
      title,
      action,
      description: signedIn ? 'com_ui_mcp_disconnect_both' : 'com_ui_mcp_disconnect_values',
    };
  }
  const action = 'com_ui_remove';
  if (!values) {
    return {
      action,
      title: 'com_ui_mcp_remove_sign_in_title',
      description: 'com_ui_mcp_remove_sign_in_description',
    };
  }
  const title = 'com_ui_mcp_remove_values_title';
  if (signedIn) return { title, action, description: 'com_ui_mcp_remove_both' };
  const required = fields.some((field) => field?.optional !== true);
  return {
    title,
    action,
    description: required ? 'com_ui_mcp_remove_required' : 'com_ui_mcp_remove_values_description',
  };
}

/** Confirms removing what the user has stored for a server. */
export default function Revoke({
  serverName,
  connected,
  onConfirm,
  open,
  onOpenChange,
  triggerRef,
}: {
  serverName: string;
  connected: boolean;
  onConfirm: () => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef?: React.RefObject<HTMLButtonElement>;
}) {
  const localize = useLocalize();
  const { data: servers } = useMCPServersQuery();
  const { data: saved } = useMCPAuthValuesQuery(serverName, { enabled: open });
  const server = servers?.[serverName];
  const name = { 0: server?.title?.trim() || serverName };
  const copy = describe(connected, server, saved);
  return (
    <AlertDialog key={serverName} open={open} onOpenChange={onOpenChange}>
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
          <AlertDialogTitle>{localize(copy.title, name)}</AlertDialogTitle>
          <AlertDialogDescription>{localize(copy.description, name)}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel asChild>
            <Button type="button" variant="outline">
              {localize('com_ui_cancel')}
            </Button>
          </AlertDialogCancel>
          {/* The action draws its own fill over a child's, so the red one is handed down to it. */}
          <Button asChild variant="destructive">
            <AlertDialogAction onClick={onConfirm}>{localize(copy.action)}</AlertDialogAction>
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
