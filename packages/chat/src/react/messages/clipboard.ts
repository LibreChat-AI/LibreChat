import { useCallback, useEffect, useRef } from 'react';
import copy from 'copy-to-clipboard';
import { useLocalize } from '@librechat/client';
import type { Dispatch, SetStateAction } from 'react';
import type { ClipboardContent, ClipboardSource } from '../../core/clipboard';
import { buildClipboardContent } from '../../core/clipboard';
import { visualWords } from '../../core/visual';
import { useMessagePartsHost } from '../host';

/** The `copy-to-clipboard` options a copy is written with, given the text it copies. */
export type ClipboardFormat = (content: ClipboardContent) => Parameters<typeof copy>[1];

const plain: ClipboardFormat = () => ({ format: 'text/plain' });

/** How long a row shows that its message was copied. */
const COPIED_MS = 3000;

/**
 * Copies a message's text, with its citations resolved and, where the host draws resources, their
 * markers left out, and flips `setIsCopied` on for three seconds.
 * Returns whether anything was copied. Plain text unless `format` adds another flavor.
 */
export default function useClipboardCopy(
  { text, content, searchResults, isCreatedByUser }: ClipboardSource,
  format: ClipboardFormat = plain,
): (setIsCopied: Dispatch<SetStateAction<boolean>>) => boolean {
  const localize = useLocalize();
  const { renderContentParts } = useMessagePartsHost();
  const resources = renderContentParts?.drawsResources === true;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current) {
        clearTimeout(timer.current);
      }
    },
    [],
  );

  return useCallback(
    (setIsCopied: Dispatch<SetStateAction<boolean>>): boolean => {
      const segments = buildClipboardContent({
        text,
        content,
        searchResults,
        resources,
        isCreatedByUser,
        words: visualWords(localize),
      });
      const value = segments.map((segment) => segment.text).join('\n');
      if (value.trim().length === 0 || !copy(value, format(segments))) {
        return false;
      }
      if (timer.current) {
        clearTimeout(timer.current);
      }
      setIsCopied(true);
      timer.current = setTimeout(() => setIsCopied(false), COPIED_MS);
      return true;
    },
    [text, content, searchResults, resources, isCreatedByUser, localize, format],
  );
}
