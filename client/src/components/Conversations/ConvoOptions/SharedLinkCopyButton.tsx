import { useState } from 'react';
import { CopyButton } from '@librechat/chat/components';
import { Input, useToastContext } from '@librechat/client';
import { useCopyToClipboard, useLocalize } from '~/hooks';
import { useLiveAnnouncer } from '~/Providers';

/** A read-only value with its copy action at the end. Without `id` or `labelledBy` it names
 *  itself the shared link, as in the Share dialog. */
export default function SharedLinkCopyButton({
  sharedLink,
  inputRef,
  id,
  labelledBy,
  describedBy,
  copyLabel,
  copiedMessage,
  variant,
  align = 'end',
}: {
  sharedLink: string;
  inputRef?: React.Ref<HTMLInputElement>;
  id?: string;
  labelledBy?: string;
  describedBy?: string;
  copyLabel?: string;
  copiedMessage?: string;
  variant?: 'code';
  /** `end` keeps a long link's end in view; `start` suits values read from their start. */
  align?: 'start' | 'end';
}) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const { announcePolite } = useLiveAnnouncer();
  const [isCopied, setIsCopied] = useState(false);
  const copyLink = useCopyToClipboard({ text: sharedLink });

  const handleCopy = () => {
    if (isCopied) {
      return;
    }

    if (!copyLink(setIsCopied)) {
      showToast({ message: localize('com_ui_copy_failed'), status: 'error' });
      return;
    }

    announcePolite({ message: copiedMessage ?? localize('com_ui_link_copied'), isStatus: true });
  };

  return (
    /** The URL is an LTR island in either direction, and the copy button sits at its end. */
    <div className="relative" dir="ltr">
      <Input
        ref={inputRef}
        type="text"
        variant={variant}
        readOnly
        id={id}
        value={sharedLink}
        aria-label={id || labelledBy ? undefined : localize('com_ui_shared_link')}
        aria-labelledby={labelledBy}
        aria-describedby={describedBy}
        onFocus={(event) => event.currentTarget.select()}
        data-align={align === 'start' ? 'start' : undefined}
        className="bg-surface-secondary text-text-primary h-11 rounded-xl pr-12 text-end text-sm data-[align=start]:text-start"
        data-testid="shared-link-url"
      />
      <CopyButton
        iconOnly
        isCopied={isCopied}
        label={copyLabel ?? localize('com_ui_copy_link')}
        copiedLabel={localize('com_ui_copied')}
        onClick={handleCopy}
        className="absolute inset-e-1.5 top-1/2 size-8 -translate-y-1/2"
      />
    </div>
  );
}
