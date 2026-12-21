import { useState } from 'react';
import { Copy, CopyCheck } from 'lucide';
import { resolveAppUrl } from 'librechat-data-provider';
import {
  Label,
  Input,
  Button,
  MorphIcon,
  useToastContext,
  OGDialog,
  OGDialogTitle,
  OGDialogHeader,
  OGDialogFooter,
  OGDialogContent,
} from '@librechat/client';
import { useLocalize, useCopyToClipboard } from '~/hooks';

/** Shown once an OAuth server is created: the callback address the provider must allow. */
export default function RedirectDialog({
  serverName,
  onClose,
}: {
  /** The created server's name, or null while no dialog is due. */
  serverName: string | null;
  onClose: () => void;
}) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const [isCopying, setIsCopying] = useState(false);
  const redirectUri = serverName
    ? new URL(resolveAppUrl(`/api/mcp/${serverName}/oauth/callback`), window.location.origin).href
    : '';
  const copyLink = useCopyToClipboard({ text: redirectUri });

  return (
    <OGDialog
      open={serverName != null}
      onOpenChange={(isOpen) => {
        if (!isOpen) {
          onClose();
        }
      }}
    >
      <OGDialogContent showCloseButton={false} className="w-11/12 max-w-lg">
        <OGDialogHeader>
          <OGDialogTitle>{localize('com_ui_mcp_server_created')}</OGDialogTitle>
        </OGDialogHeader>
        <div className="space-y-4">
          <p className="text-sm">{localize('com_ui_redirect_uri_instructions')}</p>

          <div className="space-y-2">
            <Label htmlFor="redirect-uri-input" className="text-sm font-medium">
              {localize('com_ui_redirect_uri')}
            </Label>
            <div className="flex items-center gap-2">
              <Input
                id="redirect-uri-input"
                type="text"
                readOnly
                value={redirectUri}
                className="flex-1"
              />
              <Button
                size="icon"
                variant="outline"
                onClick={() => {
                  if (isCopying) return;
                  if (!copyLink(setIsCopying)) return;
                  showToast({ message: localize('com_ui_copied_to_clipboard') });
                }}
                disabled={isCopying || !redirectUri}
                aria-label={localize('com_ui_copy_link')}
              >
                <MorphIcon icon={isCopying ? CopyCheck : Copy} className="size-4" />
              </Button>
            </div>
          </div>
          <OGDialogFooter>
            <Button variant="default" onClick={onClose}>
              {localize('com_ui_done')}
            </Button>
          </OGDialogFooter>
        </div>
      </OGDialogContent>
    </OGDialog>
  );
}
