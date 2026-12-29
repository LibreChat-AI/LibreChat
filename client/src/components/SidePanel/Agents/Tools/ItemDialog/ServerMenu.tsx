import { useRef, useState } from 'react';
import { Mail, Pencil, Unlink } from 'lucide-react';
import { OGDialog, OGDialogContent, OGDialogTitle } from '@librechat/client';
import {
  PermissionBits,
  Permissions,
  PermissionTypes,
  hasPermissions,
} from 'librechat-data-provider';
import type { MCPServerDefinition } from '~/hooks';
import type { MCPServerInfo } from '~/common';
import MCPServerDialog from '~/components/SidePanel/MCPBuilder/MCPServerDialog';
import { useMCPServerContactEnabled } from '~/components/MCP/MCPServerContact';
import More from '~/components/Workspace/Page/More';
import { useHasAccess, useLocalize } from '~/hooks';
import Revoke from '~/components/MCP/Revoke';

interface Props {
  server: MCPServerInfo;
  definition?: MCPServerDefinition;
  connected: boolean;
  onRevoke?: () => void;
  onDelete: () => void;
}

export default function ServerMenu({ server, definition, connected, onRevoke, onDelete }: Props) {
  const localize = useLocalize();
  const [dialog, setDialog] = useState<'contact' | 'edit' | 'revoke'>();
  const contactRef = useRef<HTMLButtonElement>(null);
  const editRef = useRef<HTMLButtonElement>(null);
  const revokeRef = useRef<HTMLButtonElement>(null);
  const permissionType = PermissionTypes.MCP_SERVERS;
  const canUse = useHasAccess({ permissionType, permission: Permissions.USE });
  const canCreate = useHasAccess({ permissionType, permission: Permissions.CREATE });
  const canEdit =
    canUse &&
    canCreate &&
    definition != null &&
    hasPermissions(definition.effectivePermissions, PermissionBits.EDIT);
  const support = definition?.support_contact ?? server.support_contact;
  const email = support?.email?.trim();
  const name =
    support?.name?.trim() ||
    (!email && (definition?.owner_contact ?? server.owner_contact)?.name?.trim());
  const contact = useMCPServerContactEnabled() && Boolean(name || email);
  const close = (open: boolean) => {
    if (!open) setDialog(undefined);
  };
  if (!contact && !canEdit && !onRevoke) return null;
  return (
    <>
      <More
        items={[
          {
            label: localize('com_ui_mcp_contact'),
            show: contact,
            icon: <Mail className="size-4" aria-hidden="true" />,
            ref: contactRef,
            hideOnClick: false,
            ariaHasPopup: 'dialog',
            onClick: () => setDialog('contact'),
          },
          {
            label: localize('com_ui_edit_mcp_server'),
            show: canEdit,
            icon: <Pencil className="size-4" aria-hidden="true" />,
            ref: editRef,
            hideOnClick: false,
            ariaHasPopup: 'dialog',
            onClick: () => setDialog('edit'),
          },
          {
            label: localize(connected ? 'com_ui_disconnect' : 'com_ui_mcp_remove_sign_in'),
            show: onRevoke != null,
            icon: <Unlink className="size-4" aria-hidden="true" />,
            ref: revokeRef,
            hideOnClick: false,
            ariaHasPopup: 'dialog',
            onClick: () => setDialog('revoke'),
          },
        ]}
      />
      {contact && (
        <OGDialog open={dialog === 'contact'} onOpenChange={close} triggerRef={contactRef}>
          <OGDialogContent className="w-11/12 max-w-sm gap-3" aria-describedby={undefined}>
            <div className="pe-8">
              <OGDialogTitle>{localize('com_ui_mcp_contact')}</OGDialogTitle>
            </div>
            <dl className="flex min-w-0 flex-col gap-2 text-sm wrap-anywhere">
              {name && (
                <div>
                  <dt className="text-text-secondary">{localize('com_ui_name')}</dt>
                  <dd>{name}</dd>
                </div>
              )}
              {email && (
                <div>
                  <dt className="text-text-secondary">
                    {localize('com_ui_support_contact_email')}
                  </dt>
                  <dd>
                    <a href={`mailto:${email}`} className="text-link hover:underline">
                      {email}
                    </a>
                  </dd>
                </div>
              )}
            </dl>
          </OGDialogContent>
        </OGDialog>
      )}
      {canEdit && (
        <MCPServerDialog
          open={dialog === 'edit'}
          onOpenChange={close}
          server={definition}
          triggerRef={editRef}
          onDelete={onDelete}
        />
      )}
      {onRevoke && (
        <Revoke
          open={dialog === 'revoke'}
          onOpenChange={close}
          triggerRef={revokeRef}
          serverName={server.serverName}
          connected={connected}
          onConfirm={onRevoke}
        />
      )}
    </>
  );
}
