import { useMemo, useCallback } from 'react';
import { useAtom, useSetAtom } from 'jotai';
import {
  pendingQuotesByConvoId,
  pendingRepliesByConvoId,
  pendingManualSkillsByConvoId,
} from './composer';
import { replyTargetByConvoId } from './replies';

export type ComposerItemKind = 'quote' | 'skill';

/**
 * One piece of context staged for the next submission.
 *
 * Files are deliberately not here: they carry upload progress, previews and
 * their own delete-or-abort semantics, and `FileRow` already renders them as
 * cards. This covers the sources whose whole content is a line of text.
 */
export interface ComposerItem {
  id: string;
  kind: ComposerItemKind;
  label: string;
  /** Full text for the tooltip when `label` is truncated in the chip. */
  title: string;
  /** What was written under a quoted passage. */
  reply?: string;
  remove: () => void;
  /** Opens the reply to a quoted passage at its chip. */
  edit?: (chip: HTMLElement) => void;
}

/**
 * Merges the staged-text sources into a single ordered list in one pass each,
 * so the tray renders one homogeneous list instead of a row per source.
 *
 * `includeQuotes` is false on the endpoints whose client path cannot transmit
 * an excerpt: showing a quote as staged there promises something the send
 * would silently drop. `canReply` is true where a `SelectionMenu` serves the same conversation,
 * which is what shows the field a reply is written in.
 */
export default function useComposerItems(
  conversationId: string,
  includeQuotes = true,
  canReply = false,
): ComposerItem[] {
  const [quotes, setQuotes] = useAtom(pendingQuotesByConvoId(conversationId));
  const [replies, setReplies] = useAtom(pendingRepliesByConvoId(conversationId));
  const setTarget = useSetAtom(replyTargetByConvoId(conversationId));
  const [skills, setSkills] = useAtom(pendingManualSkillsByConvoId(conversationId));

  const removeQuoteAt = useCallback(
    (index: number) => setQuotes((prev) => prev.filter((_, i) => i !== index)),
    [setQuotes],
  );
  const removeReply = useCallback(
    (quote: string) => setReplies((prev) => prev.filter((entry) => entry.quote !== quote)),
    [setReplies],
  );
  const editReply = useCallback(
    (quote: string, chip: HTMLElement) =>
      setTarget({
        quote,
        dictate: false,
        touch: false,
        origin: chip,
        measure: () => (chip.isConnected ? chip.getBoundingClientRect() : null),
      }),
    [setTarget],
  );
  const removeSkill = useCallback(
    (name: string) => setSkills((prev) => prev.filter((skill) => skill !== name)),
    [setSkills],
  );

  return useMemo(() => {
    const items: ComposerItem[] = [];

    /* Keyed by content, with the index only breaking ties between two
       identical excerpts: an index in every id rewrote the ids of everything
       after a removal, remounting those chips and dropping focus. */
    const seen = new Map<string, number>();
    for (let i = 0; includeQuotes && i < quotes.length; i++) {
      const text = quotes[i];
      const repeat = seen.get(text) ?? 0;
      seen.set(text, repeat + 1);
      items.push({
        id: `quote:${JSON.stringify([text, repeat])}`,
        kind: 'quote',
        label: text,
        title: text,
        remove: () => removeQuoteAt(i),
        ...(canReply && { edit: (chip: HTMLElement) => editReply(text, chip) }),
      });
    }

    /* After the quotes, as in the message: they go above its text, and replies are part of it. */
    for (const { quote, reply } of includeQuotes ? replies : []) {
      items.push({
        id: `reply:${quote}`,
        kind: 'quote',
        label: quote,
        title: `${quote}\n\n${reply}`,
        reply,
        remove: () => removeReply(quote),
        ...(canReply && { edit: (chip: HTMLElement) => editReply(quote, chip) }),
      });
    }

    for (const name of skills) {
      items.push({
        id: `skill:${name}`,
        kind: 'skill',
        label: name,
        title: name,
        remove: () => removeSkill(name),
      });
    }

    return items;
  }, [
    quotes,
    replies,
    skills,
    canReply,
    includeQuotes,
    editReply,
    removeQuoteAt,
    removeReply,
    removeSkill,
  ]);
}
