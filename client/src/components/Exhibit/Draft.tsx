import { useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { Spinner } from '@librechat/client';
import { parseDraft, useFollowScroll } from '@librechat/chat/react';
import { buildHostStyleVariables, readHostTheme } from '~/hooks/MCP/styles';
import MarkdownLite from '~/components/Chat/Messages/Content/MarkdownLite';
import { buildPreview, PREVIEW_LENGTH } from './preview';
import useLocalize from '~/hooks/useLocalize';
import { draftArgsAtom } from './state';
import Diagram from './Diagram';
import Inert from './Inert';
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

/** Text that is being written, kept at its end unless the reader scrolls up. */
function Document({ text }: { text: string }) {
  const { ref, onScroll } = useFollowScroll<HTMLDivElement>(text, true, true);
  return (
    <div ref={ref} onScroll={onScroll} dir="auto" className="min-h-0 flex-1 overflow-auto p-6">
      <div className="markdown prose light text-text-primary mx-auto w-full max-w-3xl break-words">
        <MarkdownLite content={text} codeExecution={false} />
      </div>
    </div>
  );
}

const isImage = (path: string | undefined): boolean => /\.svg$/i.test(path ?? '');

/**
 * A new artifact while its call is still writing it. At this point it is the agent's reply to this
 * person, so documents and diagrams are drawn as in a message. A page is drawn without its scripts.
 */
export default function Draft({ onClose }: { onClose: () => void }) {
  const localize = useLocalize();
  const args = useSteps(useAtomValue(draftArgsAtom));
  const { title: given, kind, path, content } = useMemo(() => parseDraft(args), [args]);
  const isPage = kind === 'html' || isImage(path);
  const page = useMemo(
    () =>
      isPage
        ? buildPreview(content, { theme: readHostTheme(), variables: buildHostStyleVariables() })
        : null,
    [isPage, content],
  );
  const title = given ?? localize('com_ui_exhibit_untitled');
  const text = content.slice(0, PREVIEW_LENGTH);
  const waiting = (
    <div
      role="status"
      className="text-text-secondary flex min-h-0 flex-1 items-center justify-center gap-2 text-sm"
    >
      <Spinner className="size-4" aria-hidden="true" />
      {localize('com_ui_exhibit_writing')}
    </div>
  );

  const draw = () => {
    if (isPage) {
      return page === null ? waiting : <Inert html={page} title={title} />;
    }
    if (kind === 'diagram') {
      return (
        <Diagram source={text} title={title}>
          {waiting}
        </Diagram>
      );
    }
    return text.trim() ? <Document text={text} /> : waiting;
  };

  return (
    <Shell title={title} kind={kind} onClose={onClose} quiet>
      <p className="border-border-light text-text-secondary shrink-0 border-b px-3 py-2 text-xs">
        {localize(isPage ? 'com_ui_exhibit_preview_inert' : 'com_ui_preview')}
      </p>
      {draw()}
    </Shell>
  );
}
