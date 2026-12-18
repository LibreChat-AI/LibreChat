import { useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { parseDraft } from '@librechat/chat/react';
import useLocalize from '~/hooks/useLocalize';
import { draftArgsAtom } from './state';
import Drawing from './Drawing';
import Shell from './Shell';

/** Each step draws the whole artifact again, so this is also how long the browser gets to rest. */
const STEP_MS = 500;

/** The newest value, at most once in every step. */
function useSteps(value: string): string {
  const [shown, setShown] = useState(value);
  const latest = useRef(value);
  latest.current = value;
  const isBehind = shown !== value;
  useEffect(() => {
    if (!isBehind) {
      return;
    }
    const timer = setTimeout(() => setShown(latest.current), STEP_MS);
    return () => clearTimeout(timer);
  }, [isBehind, shown]);
  return shown;
}

/** The panel with a new artifact while its call is still writing it. */
export default function Draft({ onClose }: { onClose: () => void }) {
  const localize = useLocalize();
  const args = useSteps(useAtomValue(draftArgsAtom));
  const draft = useMemo(() => parseDraft(args), [args]);
  const title = draft.title ?? localize('com_ui_exhibit_untitled');
  return (
    <Shell title={title} kind={draft.kind} onClose={onClose} quiet>
      <Drawing draft={draft} title={title} />
    </Shell>
  );
}
