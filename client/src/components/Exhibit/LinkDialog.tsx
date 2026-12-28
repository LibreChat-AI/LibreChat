import { useRef, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import { Button, OGDialog, OGDialogTemplate } from '@librechat/client';
import useLocalize from '~/hooks/useLocalize';

/**
 * Asks before a link of an embedded frame opens, always and with the whole address: a script can
 * ask by itself, and an address can carry what the frame contains to another site.
 */
export default function LinkDialog({
  url,
  description,
  onApprove,
  onClose,
  onClosed,
}: {
  url: string | null;
  description?: string;
  /** Called when the user confirms opening the link; defaults to `onClose`. */
  onApprove?: () => void;
  onClose: () => void;
  /** The dialog is gone and focus has to go somewhere. */
  onClosed: () => void;
}) {
  const localize = useLocalize();
  /** Kept while the dialog closes: the browser follows the link after its click has closed it. */
  const [target, setTarget] = useState(url);
  if (url !== null && url !== target) {
    setTarget(url);
  }
  const isOpen = url !== null;
  const address = useRef<HTMLParagraphElement>(null);
  const confirm = onApprove ?? onClose;
  return (
    <OGDialog open={isOpen} onOpenChange={(open) => !open && onClose()}>
      <OGDialogTemplate
        title={localize('com_ui_exhibit_link_title')}
        description={description ?? localize('com_ui_exhibit_link_info')}
        className="max-w-lg"
        /* The embedded frame decides when this appears, so no button may take a key already on its way. */
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          address.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          onClosed();
        }}
        main={
          <p
            ref={address}
            tabIndex={-1}
            dir="ltr"
            className="bg-surface-secondary text-text-primary max-h-40 overflow-y-auto rounded-lg p-3 font-mono text-sm break-all focus-visible:outline-hidden"
          >
            {target}
          </p>
        }
        selection={
          <Button asChild>
            <a
              href={target ?? undefined}
              target="_blank"
              rel="noopener noreferrer"
              onClick={confirm}
              onAuxClick={(event) => {
                if (event.button === 1) {
                  confirm();
                }
              }}
            >
              {localize('com_ui_open_link')}
              <ExternalLink className="size-theme-icon shrink-0" aria-hidden="true" />
            </a>
          </Button>
        }
      />
    </OGDialog>
  );
}
