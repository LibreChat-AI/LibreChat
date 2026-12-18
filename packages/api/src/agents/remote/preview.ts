import { logger } from '@librechat/data-schemas';
import { ContentTypes, CHANNEL_PREVIEW_MAX_CHARS } from 'librechat-data-provider';
import type { MessageContentComplex } from '@librechat/agents';

/** Called with the answer's content parts after each answer event; writes at most once per interval. */
export type AnswerPreview = (parts: ReadonlyArray<MessageContentComplex | undefined>) => void;

/** The answer's text parts, joined as the final `output_text` items are, so a preview is its start. */
export function answerText(parts: ReadonlyArray<MessageContentComplex | undefined>): string {
  let text = '';
  for (const part of parts) {
    if (part?.type === ContentTypes.TEXT && typeof part.text === 'string') text += part.text;
  }
  return text;
}

/**
 * Publishes the answer so far for a reader in another process, without a write per token: at most
 * one write per `intervalMs`, never two at once, and only when the text changed. Text that arrives
 * inside an interval is written when it ends, so a long tool call does not hide the last sentence.
 * A failed write is logged once and never fails the run; the final answer comes from the stored
 * response.
 */
export function createAnswerPreview(options: {
  intervalMs: number;
  /** Text the run had written before it paused, which its final answer starts with. */
  prefix?: string;
  write: (preview: string, length: number) => Promise<void>;
  now?: () => number;
}): AnswerPreview {
  const now = options.now ?? Date.now;
  const prefix = options.prefix ?? '';
  let latest: ReadonlyArray<MessageContentComplex | undefined> = [];
  let last = -Infinity;
  let written = prefix.length > 0 ? undefined : '';
  let busy = false;
  let pending = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let warned = false;
  const schedule = (): void => {
    if (timer) return;
    timer = setTimeout(flush, Math.max(last + options.intervalMs - now(), 0));
    timer.unref?.();
  };
  function flush(): void {
    timer = undefined;
    if (busy) {
      pending = true;
      return;
    }
    if (now() - last < options.intervalMs) {
      schedule();
      return;
    }
    pending = false;
    const text = prefix + answerText(latest);
    if (text === written) return;
    busy = true;
    last = now();
    options
      .write(text.slice(0, CHANNEL_PREVIEW_MAX_CHARS), text.length)
      .then(() => {
        written = text;
      })
      .catch(() => {
        if (!warned) logger.warn('[AnswerPreview] The answer so far could not be published');
        warned = true;
      })
      .finally(() => {
        busy = false;
        if (pending) schedule();
      });
  }
  return (parts) => {
    latest = parts;
    if (busy) pending = true;
    else if (!timer) flush();
  };
}
