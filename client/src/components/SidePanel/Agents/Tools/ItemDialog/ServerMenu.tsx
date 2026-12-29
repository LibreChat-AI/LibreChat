import { useRef, useState } from 'react';
import { Mail, Unlink } from 'lucide-react';
import { OGDialog, OGDialogContent, OGDialogTitle } from '@librechat/client';
import type { MCPServerDefinition } from '~/hooks';
import type { MCPServerInfo } from '~/common';
import { useMCPServerContactEnabled } from '~/components/MCP/MCPServerContact';
import More from '~/components/Workspace/Page/More';
import Revoke from '~/components/MCP/Revoke';
import { useLocalize } from '~/hooks';

interface Props {
  server: MCPServerInfo;
  definition?: MCPServerDefinition;
  connected: boolean;
  onRevoke?: () => void;
}

export default function ServerMenu({ server, definition, connected, onRevoke }: Props) {
  const localize = useLocalize();
  const [dialog, setDialog] = useState<'contact' | 'revoke'>();
  const contactRef = useRef<HTMLButtonElement>(null);
  const revokeRef = useRef<HTMLButtonElement>(null);
  const support = definition?.support_contact ?? server.support_contact;
  const email = support?.email?.trim();
  const name =
    support?.name?.trim() ||
    (!email && (definition?.owner_contact ?? server.owner_contact)?.name?.trim());
  const contact = useMCPServerContactEnabled() && Boolean(name || email);
  const close = (open: boolean) => {
    if (!open) setDialog(undefined);
  };
  if (!contact && !onRevoke) return null;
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
