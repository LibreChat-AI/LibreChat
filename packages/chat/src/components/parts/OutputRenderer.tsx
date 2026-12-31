import { useRef, useState, useMemo, useCallback, useLayoutEffect } from 'react';
import copy from 'copy-to-clipboard';
import { ImageDelivery } from 'librechat-data-provider';
import { cn, Button, useLocalize } from '@librechat/client';
import type { UIEvent } from 'react';
import type { OutputVariant } from '../../core/parts/output';
import {
  isError,
  extractText,
  isStructuredText,
  lostCallVerdict,
  hasRenderableOutput,
} from '../../core/parts/output';
import { useToolContentPending } from '../../react/parts/disclosure';
import { NAV_CLEARANCE, PANE_COPY_REVEAL } from './rows';
import { usePanelChoice } from '../../react/parts/panel';
import CopyButton from './CopyButton';

export interface OutputSegment {
  text: string;
  className?: string;
}

export interface OutputRendererProps {
  text: string;
  copyText?: string;
  /** Forces error styling when the caller detected a failure the text itself does not mark. */
  error?: boolean;
  /** `terminal` renders command output: monospace and verbatim (no JSON reformatting). `data`
   *  renders all of what somebody else's tool returned. */
  variant?: OutputVariant;
  /** Terminal output split into styled runs whose texts join to `text` (for example stdout,
   *  stderr and an exit trailer). Rendered in place of the plain text. */
  segments?: OutputSegment[];
  /** Tells apart the outputs one card draws, so each keeps its own error details open. */
  name?: string;
}

export default function OutputRenderer({
  text,
  copyText,
  error: forceError = false,
  variant = 'default',
  segments,
  name = '',
}: OutputRendererProps): React.JSX.Element | null {
  const localize = useLocalize();
  const terminal = variant === 'terminal';
  const { extracted, notice } = useMemo(() => {
    const pending =
      text === ImageDelivery.pending || text.startsWith(ImageDelivery.pending + '\n\n');
    const partial = text.startsWith(ImageDelivery.partial);
    if (terminal || (!pending && !partial && !text.startsWith(ImageDelivery.failed))) {
      const read = extractText(text, variant);
      const lost = terminal ? undefined : lostCallVerdict(read.rawError || read.text, localize);
      return { extracted: lost ? { ...read, text: lost } : read };
    }
    const message = pending
      ? localize('com_ui_image_save_pending')
      : localize(partial ? 'com_ui_image_save_partial' : 'com_ui_image_save_failed');
    // Keep model guidance and saved IDs in the first paragraph out of chat.
    // The following MCP result can be successful even when its image failed.
    const boundary = text.indexOf('\n\n');
    const result = boundary < 0 ? '' : text.slice(boundary + 2);
    if (result.trim()) {
      return { extracted: extractText(result, 'data'), notice: { message, pending } };
    }
    return { extracted: { text: message, error: !pending, rawError: '', isJson: false } };
  }, [text, variant, terminal, localize]);
  const { text: displayText, rawError, isJson } = extracted;
  const error = extracted.error || forceError;
  const [showErrorDetails, setShowErrorDetails] = usePanelChoice(`output:${name}`);
  const [isCopied, setIsCopied] = useState(false);
  const outputRef = useRef<HTMLPreElement>(null);
  /** Whether the reader is at the bottom of the box; scrolling up stops the follow. */
  const followRef = useRef(true);

  /* Terminal output opens on its last lines, where failures, stack traces and the
     exit trailer land, and keeps following new output until the reader scrolls up. */
  useLayoutEffect(() => {
    const node = outputRef.current;
    if (terminal && node != null && followRef.current) {
      node.scrollTop = node.scrollHeight;
    }
  }, [terminal, displayText, segments]);

  const handleOutputScroll = useCallback((event: UIEvent<HTMLPreElement>) => {
    const node = event.currentTarget;
    followRef.current = node.scrollHeight - node.scrollTop - node.clientHeight <= 8;
  }, []);

  const contentPending = useToolContentPending();
  const handleCopy = useCallback(() => {
    if (contentPending) {
      return;
    }
    setIsCopied(true);
    const value = notice ? notice.message + '\n\n' + displayText : (copyText ?? displayText);
    copy(value, { format: 'text/plain' });
    setTimeout(() => setIsCopied(false), 3000);
  }, [contentPending, copyText, displayText, notice]);

  if (!displayText) {
    return null;
  }

  const structured = !isJson && (terminal || isStructuredText(displayText));
  const styled = terminal && segments != null && !error;

  return (
    <div className={NAV_CLEARANCE.pad}>
      <div className="group/copy relative">
        {notice && (
          <p
            className={cn(
              'mb-2 pe-6 text-xs',
              notice.pending ? 'text-text-secondary' : 'text-status-error',
            )}
          >
            {notice.message}
          </p>
        )}
        {isJson ? (
          <pre dir="ltr" className="max-h-[18.75rem] overflow-auto rounded pe-6 text-xs">
            <code className="hljs language-json !break-words !whitespace-pre-wrap">
              {displayText}
            </code>
          </pre>
        ) : (
          <pre
            dir="ltr"
            ref={outputRef}
            onScroll={terminal ? handleOutputScroll : undefined}
            className={cn(
              'max-h-[18.75rem] overflow-auto pe-6 text-xs break-words whitespace-pre-wrap',
              error && 'text-status-error font-mono',
              !error && structured && 'font-mono',
              !error && structured && (terminal ? 'text-text-primary' : 'text-text-secondary'),
              !error && !structured && 'text-text-primary font-sans text-sm',
            )}
          >
            {styled
              ? segments?.map((segment, i) =>
                  segment.text === '' ? null : (
                    <span key={i} className={segment.className}>
                      {segment.text}
                    </span>
                  ),
                )
              : displayText}
          </pre>
        )}
        <CopyButton
          isCopied={isCopied}
          onClick={handleCopy}
          disabled={contentPending}
          iconOnly
          compact
          label={localize('com_ui_copy')}
          /** Pinned to the top corner, 5px out from the text box, so it sits 0.5rem from
           *  the panel's top and end edges, its 1px border included, at any length. */
          className={cn(
            'bg-presentation absolute -inset-e-1.25 -top-1.25 z-[1] rounded-lg',
            PANE_COPY_REVEAL,
          )}
        />
      </div>
      {error && rawError && rawError !== displayText && (
        <Button
          variant="link"
          size="bare"
          className="text-text-secondary mt-1 block text-xs underline"
          onClick={() => setShowErrorDetails(!showErrorDetails)}
        >
          {localize('com_ui_details')}
        </Button>
      )}
      {showErrorDetails && rawError && (
        <pre
          dir="ltr"
          className="text-status-error mt-2 max-h-[12.5rem] overflow-auto font-mono text-xs break-words whitespace-pre-wrap"
        >
          {rawError}
        </pre>
      )}
    </div>
  );
}

export { isError, hasRenderableOutput };
