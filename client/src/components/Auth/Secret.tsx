import { useEffect, useRef, useState } from 'react';
import copy from 'copy-to-clipboard';
import { Check, Copy } from 'lucide-react';
import { Button, TooltipAnchor } from '@librechat/client';
import { useLocalize } from '~/hooks';

/** The setup key in groups of four for reading, with a button that copies it whole. */
export default function Secret({ value }: { value: string }) {
  const localize = useLocalize();
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current) {
        clearTimeout(timer.current);
      }
    },
    [],
  );

  const handleCopy = () => {
    if (!copy(value, { format: 'text/plain' })) {
      return;
    }
    setCopied(true);
    if (timer.current) {
      clearTimeout(timer.current);
    }
    timer.current = setTimeout(() => setCopied(false), 2000);
  };

  const label = localize(copied ? 'com_ui_copied' : 'com_ui_copy');

  return (
    <div className="flex items-center gap-1">
      <span className="text-text-secondary font-mono text-sm tracking-wider">
        {value.match(/.{1,4}/g)?.join(' ')}
      </span>
      <TooltipAnchor
        description={label}
        side="top"
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-button-sm"
            aria-label={label}
            onClick={handleCopy}
          >
            {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
          </Button>
        }
      />
    </div>
  );
}
