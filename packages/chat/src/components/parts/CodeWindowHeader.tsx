import { useRef, useState, useCallback, useEffect } from 'react';
import copy from 'copy-to-clipboard';
import { useLocalize } from '@librechat/client';
import { useToolContentPending } from '../../react/parts/disclosure';
import { NAV_CLEARANCE } from './rows';
import CopyButton from './CopyButton';
import { classes } from './classes';
import LangIcon from './LangIcon';

export interface CodeWindowHeaderProps {
  language: string;
  /** Shown in place of `language`, such as a file's full path. */
  label?: string;
  code: string;
  diffStats?: { additions: number; deletions: number };
}

export default function CodeWindowHeader({
  language,
  label,
  code,
  diffStats,
}: CodeWindowHeaderProps): React.JSX.Element {
  const localize = useLocalize();
  const [isCopied, setIsCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout>>();

  useEffect(() => () => clearTimeout(timerRef.current), []);

  const contentPending = useToolContentPending();
  const handleCopy = useCallback(() => {
    if (contentPending) {
      return;
    }
    setIsCopied(true);
    copy(code.trim(), { format: 'text/plain' });
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setIsCopied(false), 3000);
  }, [code, contentPending]);

  return (
    <div
      className={classes(
        'text-text-secondary flex items-center justify-between p-1.75 font-sans text-xs',
        NAV_CLEARANCE.pad,
      )}
    >
      <span className="flex min-w-0 items-center gap-1.5 ps-1.5 text-xs font-medium">
        <LangIcon lang={language} className="size-3.5 shrink-0" />
        <span className="min-w-0 truncate" dir="ltr">
          {label ?? language}
        </span>
        {diffStats && (
          <>
            <span className="flex items-center gap-1 font-normal tabular-nums" aria-hidden="true">
              <span className="text-status-success">+{diffStats.additions}</span>
              <span className="text-status-error">-{diffStats.deletions}</span>
            </span>
            {/* The glyphs above carry the meaning visually through color and
                sign, which neither reaches a screen reader, so the counts are
                announced as words instead of being dropped. */}
            <span className="sr-only">
              {localize('com_ui_diff_stats', {
                0: String(diffStats.additions),
                1: String(diffStats.deletions),
              })}
            </span>
          </>
        )}
      </span>
      <CopyButton
        isCopied={isCopied}
        onClick={handleCopy}
        disabled={contentPending}
        label={localize('com_ui_copy_code')}
        className="shrink-0 rounded-lg whitespace-nowrap"
      />
    </div>
  );
}
