import { useEffect, useRef, useState } from 'react';
import copy from 'copy-to-clipboard';
import { Check, Copy } from 'lucide-react';
import { useLocalize } from '@librechat/client';
import type { ReactElement } from 'react';
import useLazyHighlight from '../parts/useLazyHighlight';

const COPIED_MS = 2000;

export function Code({
  children,
  language,
}: {
  children: string;
  language: 'sql' | 'json';
}): ReactElement {
  const localize = useLocalize();
  const highlighted = useLazyHighlight(children, language);
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();

  useEffect(() => () => clearTimeout(timer.current), []);

  const handleCopy = () => {
    copy(children, { format: 'text/plain' });
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), COPIED_MS);
  };

  return (
    <div className="ch-code overflow-auto">
      <div className="flex items-start">
        <pre dir="ltr" className="min-w-0 flex-1 break-words whitespace-pre-wrap">
          <code>{highlighted}</code>
        </pre>
        <button
          type="button"
          onClick={handleCopy}
          className="text-text-secondary hover:text-text-primary shrink-0 rounded p-1.5 pt-2 transition-colors"
          aria-label={localize(copied ? 'com_ui_copied' : 'com_ui_copy')}
        >
          {copied ? (
            <Check className="text-status-success size-3.5" aria-hidden="true" />
          ) : (
            <Copy className="size-3.5" aria-hidden="true" />
          )}
        </button>
      </div>
    </div>
  );
}
