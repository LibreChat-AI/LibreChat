import { useCallback, useMemo } from 'react';
import { useRecoilValue } from 'recoil';
import { useClipboardCopy } from '@librechat/chat/react';
import { visualWords, buildClipboardText, getMessageClipboardSource } from '@librechat/chat';
import type { ClipboardContent, ClipboardSource as TextSource } from '@librechat/chat';
import type { ClipboardFormat } from '@librechat/chat/react';
import type { TMessage } from 'librechat-data-provider';
import type { MarkdownVariant, RichTextMode } from '~/utils/richtext';
import { markdownToHtml } from '~/utils/richtext';
import useLocalize from '~/hooks/useLocalize';
import store from '~/store';

export { getMessageClipboardSource };

type ClipboardSource = TextSource & {
  /**
   * Also place the markdown rendered as HTML on the clipboard, for paste
   * targets that ignore Markdown. The mode selects the message renderer to
   * mirror; omitting it copies plain text only.
   */
  richText?: RichTextMode;
};

export function hasCopyableText(source: TextSource): boolean {
  return buildClipboardText(source).trim().length > 0;
}

function buildCopyOptions(
  segments: ClipboardContent,
  richText: RichTextMode | undefined,
): ReturnType<ClipboardFormat> {
  if (!richText) {
    return { format: 'text/plain' };
  }

  let html = '';
  for (const segment of segments) {
    const serialized = markdownToHtml(segment.text, { ...richText, reserved: segment.reserved });
    if (serialized.length > 0) {
      html += html.length > 0 ? `\n${serialized}` : serialized;
    }
  }

  if (html.length === 0) {
    return { format: 'text/plain' };
  }

  return {
    format: 'text/plain',
    onCopy: (clipboardData) => {
      (clipboardData as DataTransfer | null)?.setData('text/html', html);
    },
  };
}

export default function useCopyToClipboard({
  text,
  content,
  searchResults,
  isCreatedByUser,
  richText,
}: ClipboardSource) {
  const localize = useLocalize();
  const words = useMemo(() => visualWords(localize), [localize]);
  const format = useCallback<ClipboardFormat>(
    (segments) => buildCopyOptions(segments, richText),
    [richText],
  );
  return useClipboardCopy({ text, content, searchResults, isCreatedByUser, words }, format);
}

type MessageClipboardSource = TextSource &
  Partial<Pick<TMessage, 'isCreatedByUser' | 'error'>> & {
    /** Set by callers that render through a fixed renderer rather than the authorship default. */
    variant?: MarkdownVariant;
  };

/**
 * Copies a message honoring the user's rich text preference. Kept apart from
 * `useCopyToClipboard` so the plain copies (share links, API keys, callback
 * URLs) never get wrapped in markup.
 *
 * A user message is only rendered as markdown when `enableUserMsgMarkdown` is
 * on, so with it off the HTML flavor is skipped: otherwise text that reads as
 * literal on screen would arrive formatted in the paste target. User turns that
 * do render go through `MarkdownLite`, which neither enables directives nor
 * preprocesses LaTeX, hence the lighter mode.
 */
export function useCopyMessageToClipboard({
  isCreatedByUser,
  error,
  variant,
  ...source
}: MessageClipboardSource) {
  const copyRichText = useRecoilValue(store.copyRichText);
  const enableUserMsgMarkdown = useRecoilValue(store.enableUserMsgMarkdown);
  const latexParsing = useRecoilValue(store.LaTeXParsing);
  const user = useRecoilValue(store.user);

  const richText = useMemo((): RichTextMode | undefined => {
    /** An errored row is rendered by `ErrorMessage`, not as markdown at all. */
    if (!copyRichText || error === true) {
      return undefined;
    }
    if (variant === 'lite') {
      return { variant: 'lite', latex: false, userId: user?.id };
    }
    if (variant === 'full' || isCreatedByUser !== true) {
      return { variant: 'full', latex: latexParsing, userId: user?.id };
    }
    return enableUserMsgMarkdown ? { variant: 'lite', latex: false, userId: user?.id } : undefined;
  }, [
    copyRichText,
    enableUserMsgMarkdown,
    error,
    isCreatedByUser,
    latexParsing,
    user?.id,
    variant,
  ]);

  /** The results of a task are drawn without resources and visuals, so they are copied as shown. */
  const typed = variant === 'lite' || isCreatedByUser === true;
  return useCopyToClipboard({ ...source, isCreatedByUser: typed, richText });
}
