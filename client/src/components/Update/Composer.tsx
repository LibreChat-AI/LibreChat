import { useState, useEffect } from 'react';
import { useAtomValue } from 'jotai';
import { useWatch } from 'react-hook-form';
import {
  replyDraftsByConvoId,
  pendingQuotesByConvoId,
  pendingRepliesByConvoId,
} from '@librechat/chat/react';
import type { ExtendedFile } from '~/common';
import { useChatFormContext } from '~/Providers';
import useReportLosses from './useReportLosses';
import { changedAtom } from './state';

/** Past the delay with which the composer saves its text. */
const SETTLE_MS = 100;

interface ComposerProps {
  conversationId: string;
  /** The chat can be opened again after a reload. */
  reachable: boolean;
  files: Map<string, ExtendedFile>;
  /** Whether the saved draft holds these words and files, so that a reload brings them back. */
  isStored: (text: string, files: Map<string, ExtendedFile>) => { text: boolean; files: boolean };
}

function Composer({ conversationId, reachable, files, isStored }: ComposerProps) {
  const { control } = useChatFormContext();
  const text = useWatch({ control, name: 'text' }) ?? '';
  const quotes = useAtomValue(pendingQuotesByConvoId(conversationId));
  const replies = useAtomValue(pendingRepliesByConvoId(conversationId));
  const drafts = useAtomValue(replyDraftsByConvoId(conversationId));
  const [stored, setStored] = useState(() => isStored(text, files));

  useEffect(() => {
    const timer = setTimeout(() => setStored(isStored(text, files)), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [text, files, isStored]);

  const kept = reachable ? stored : { text: false, files: false };
  /** Quotes and the replies written to them are kept in memory alone. */
  useReportLosses({
    text: (text.trim() !== '' && !kept.text) || replies.length > 0 || drafts.size > 0,
    files: files.size > 0 && !kept.files,
    quotes: quotes.length > 0,
  });
  return null;
}

/** Reports what the composer holds, and only looks while an update is there to be offered. */
export default function UpdateComposer(props: ComposerProps) {
  return useAtomValue(changedAtom) ? <Composer {...props} /> : null;
}
