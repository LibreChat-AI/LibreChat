import { useState } from 'react';
import { CopyButton } from '@librechat/chat/components';
import { Input, useToastContext } from '@librechat/client';
import OverflowTooltip from '~/components/ui/OverflowTooltip';
import { useCopyToClipboard, useLocalize } from '~/hooks';
import { useLiveAnnouncer } from '~/Providers';

/** An ID shown in full with the app's copy button beside it. Its tooltip shows the whole value,
 *  but only once the row is too narrow to show it all. */
export default function Identifier({
  value,
  label,
  field,
}: {
  value: string;
  label: string;
  field?: string;
}) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const { announcePolite } = useLiveAnnouncer();
  const [copied, setCopied] = useState(false);
  const copy = useCopyToClipboard({ text: value });

  const onCopy = () => {
    if (copied) {
      return;
    }
    if (!copy(setCopied)) {
      showToast({ message: localize('com_ui_copy_failed'), status: 'error' });
      return;
    }
    announcePolite({ message: localize('com_ui_copied'), isStatus: true });
  };

  return (
    <div
      className={
        field
          ? 'flex min-w-0 items-center gap-1'
          : '-me-1 flex max-w-full min-w-0 items-center gap-1'
      }
    >
      {field ? (
        <Input
          readOnly
          value={value}
          aria-label={field}
          dir="ltr"
          onFocus={(event) => event.target.select()}
          variant="code"
          className="min-w-0"
        />
      ) : (
        <OverflowTooltip
          description={value}
          focusableWhenOverflowing
          render={
            <code className="min-w-0 truncate font-mono text-xs" dir="ltr">
              {value}
            </code>
          }
        />
      )}
      <CopyButton
        iconOnly
        compact={!field}
        label={label}
        isCopied={copied}
        onClick={onCopy}
        className={
          field ? 'size-9 shrink-0 max-md:size-11' : 'shrink-0 max-md:min-h-11 max-md:min-w-11'
        }
      />
    </div>
  );
}
