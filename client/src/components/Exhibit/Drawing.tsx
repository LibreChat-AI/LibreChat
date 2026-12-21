import { useMemo } from 'react';
import { Spinner } from '@librechat/client';
import { useFollowScroll } from '@librechat/chat/react';
import type { ArtifactDraft } from '@librechat/chat/react';
import { buildHostStyleVariables, readHostTheme } from '~/hooks/MCP/styles';
import MarkdownLite from '~/components/Chat/Messages/Content/MarkdownLite';
import { buildPreview, PREVIEW_LENGTH } from './preview';
import useLocalize from '~/hooks/useLocalize';
import Diagram from './Diagram';
import Inert from './Inert';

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

/** Code as it is being written. A component that is not finished cannot be built, so it is not run. */
function Source({ text, path }: { text: string; path?: string }) {
  const localize = useLocalize();
  const { ref, onScroll } = useFollowScroll<HTMLPreElement>(text, true, true);
  return (
    <pre
      ref={ref}
      dir="ltr"
      tabIndex={0}
      onScroll={onScroll}
      aria-label={path ? localize('com_ui_exhibit_file_content', { 0: path }) : undefined}
      className="bg-surface-code-body text-text-primary min-h-0 flex-1 overflow-auto p-4 font-mono text-xs"
    >
      {text}
    </pre>
  );
}

const isImage = (path: string | undefined): boolean => /\.svg$/i.test(path ?? '');

/**
 * What a call that creates an artifact has written so far. At this point it is the agent's reply to
 * this person, so documents and diagrams are drawn as in a message. A page is drawn without its
 * scripts, and React as its code.
 */
export default function Drawing({ draft, title }: { draft: ArtifactDraft; title: string }) {
  const localize = useLocalize();
  const { kind, path, content } = draft;
  const isPage = kind === 'html' || isImage(path);
  const page = useMemo(
    () =>
      isPage
        ? buildPreview(content, { theme: readHostTheme(), variables: buildHostStyleVariables() })
        : null,
    [isPage, content],
  );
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
    if (!text.trim()) {
      return waiting;
    }
    return kind === 'react' ? (
      <Source key={path} text={content.slice(-PREVIEW_LENGTH)} path={path} />
    ) : (
      <Document text={text} />
    );
  };
  const label = () => {
    if (kind === 'react') {
      return path
        ? localize('com_ui_exhibit_preview_file', { 0: path })
        : localize('com_ui_exhibit_preview_code');
    }
    return localize(isPage ? 'com_ui_exhibit_preview_inert' : 'com_ui_preview');
  };

  return (
    <>
      <p className="border-border-light text-text-secondary shrink-0 border-b px-3 py-2 text-xs">
        {label()}
      </p>
      {draw()}
    </>
  );
}
