import { useState } from 'react';
import { Check, Link } from 'lucide-react';
import { Button, TooltipAnchor, useToastContext } from '@librechat/client';
import useCopyToClipboard from '~/hooks/Messages/useCopyToClipboard';
import useLocalize from '~/hooks/useLocalize';

/** Copies the address of an artifact. Who can open it is decided by sharing, not by the link. */
export default function CopyLink({ url }: { url: string }) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const [isCopied, setCopied] = useState(false);
  const copy = useCopyToClipboard({ text: url });
  const label = localize(isCopied ? 'com_ui_link_copied' : 'com_ui_copy_link');
  const Icon = isCopied ? Check : Link;
  return (
    <TooltipAnchor
      side="bottom"
      description={label}
      render={
        <Button
          size="icon"
          type="button"
          variant="ghost"
          className="size-9"
          aria-label={label}
          onClick={() => {
            if (!isCopied && copy(setCopied)) {
              showToast({ status: 'success', message: localize('com_ui_exhibit_link_copied') });
            }
          }}
        >
          <Icon className="size-4" aria-hidden="true" />
        </Button>
      }
    />
  );
}
