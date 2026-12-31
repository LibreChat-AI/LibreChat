import { useMemo } from 'react';
import { Shapes } from 'lucide-react';
import { cn, useLocalize } from '@librechat/client';
import type { PartMetadata } from 'librechat-data-provider';
import type { CSSProperties } from 'react';
import type { ArtifactChangeArgs, ArtifactFileChange } from '../../core/parts/exhibit';
import {
  writingOf,
  artifactLine,
  parseRefusal,
  UNKNOWN_OUTCOME,
  parseFileChanges,
} from '../../core/parts/exhibit';
import DiffView, { buildEditPreviewDiff, diffPreviewText } from './DiffView';
import { toolPanelSpacingClassName } from '../../react/parts/disclosure';
import useFollowScroll from '../../react/parts/useFollowScroll';
import { useToolCallIntent } from '../../react/parts/intent';
import { ArtifactFollower, CallLink } from './ArtifactLink';
import CodeWindowHeader from './CodeWindowHeader';
import useToolCallState from './useToolCallState';
import useLazyHighlight from './useLazyHighlight';
import { langFromPath } from './ReadFileCall';
import { TOOL_ROW_CLASSES } from './rows';
import ProgressText from './ProgressText';
import BareStatus from './BareStatus';
import { RowNote } from './rating';

type RefusalLabel =
  | 'com_ui_exhibit_refused'
  | 'com_ui_exhibit_refused_gone'
  | 'com_ui_exhibit_refused_size'
  | 'com_ui_exhibit_refused_edits'
  | 'com_ui_exhibit_refused_syntax'
  | 'com_ui_exhibit_refused_build'
  | 'com_ui_exhibit_refused_builder'
  | 'com_ui_exhibit_refused_conflict'
  | 'com_ui_exhibit_refused_forbidden'
  | 'com_ui_exhibit_outcome_unknown';

const REFUSALS: ReadonlyMap<string, RefusalLabel> = new Map([
  ['not_found', 'com_ui_exhibit_refused_gone'],
  ['content_too_large', 'com_ui_exhibit_refused_size'],
  ['edits_failed', 'com_ui_exhibit_refused_edits'],
  ['syntax_error', 'com_ui_exhibit_refused_syntax'],
  ['build_failed', 'com_ui_exhibit_refused_build'],
  ['build_unavailable', 'com_ui_exhibit_refused_builder'],
  ['version_conflict', 'com_ui_exhibit_refused_conflict'],
  ['forbidden', 'com_ui_exhibit_refused_forbidden'],
  [UNKNOWN_OUTCOME, 'com_ui_exhibit_outcome_unknown'],
]);

const PANE = 'max-h-[18.75rem] overflow-auto font-mono text-xs';

/** A path that is gone from the new version. */
function RemovedFile({ path }: { path: string }) {
  const localize = useLocalize();
  return (
    <p className="border-border-light text-text-secondary rounded-lg border px-4 py-2 text-xs break-words">
      {localize('com_ui_exhibit_file_removed', { 0: path })}
    </p>
  );
}

/** One file of the change: its text as far as it has arrived, or what is replaced in it. */
function FileChange({
  path,
  content = '',
  edits,
  isLive,
}: ArtifactFileChange & { isLive: boolean }) {
  const diff = useMemo(() => (edits ? buildEditPreviewDiff(edits) : undefined), [edits]);
  const lang = langFromPath(path);
  const highlighted = useLazyHighlight(diff ? undefined : content, lang);
  const { ref, onScroll } = useFollowScroll<HTMLPreElement>(highlighted ?? content, isLive, true);
  return (
    <div className="border-border-light bg-surface-secondary rounded-theme-call overflow-hidden border">
      <CodeWindowHeader
        language={path}
        code={diff ? diffPreviewText(diff) : content}
        diffStats={diff}
      />
      {diff ? (
        <DiffView parsed={diff} />
      ) : (
        <pre
          dir="ltr"
          ref={ref}
          onScroll={onScroll}
          className={cn('bg-surface-code-body p-4', PANE)}
        >
          <code className={`hljs language-${lang} !whitespace-pre`}>{highlighted ?? content}</code>
        </pre>
      )}
    </div>
  );
}

/** A call that creates an artifact of the library or publishes a new version of one. */
export default function ArtifactCall({
  callId,
  toolName,
  args,
  output = '',
  isSubmitting,
  runStepStatus,
  initialProgress = 0.1,
  hideLink = false,
  onExpand,
}: {
  callId?: string;
  toolName: 'create_artifact' | 'update_artifact';
  args?: ArtifactChangeArgs;
  output?: string;
  isSubmitting: boolean;
  runStepStatus?: PartMetadata['runStepStatus'];
  initialProgress?: number;
  /** Set where the row that opens the artifact is drawn outside of a fold. */
  hideLink?: boolean;
  onExpand?: () => void;
}): React.JSX.Element {
  const localize = useLocalize();
  const intent = useToolCallIntent(args);
  const line = useMemo(() => artifactLine(toolName, args, output), [toolName, args, output]);
  const refusal = parseRefusal(output);
  const text =
    intent ?? localize(line.key, { 0: line.title ?? localize('com_ui_exhibit_untitled') });
  const hasArgs = typeof args === 'string' ? args.length > 0 : args != null;

  const { showCode, toggleCode, expandStyle, expandRef, phase, rowRef } = useToolCallState({
    initialProgress,
    isSubmitting,
    output,
    hasInput: hasArgs,
    /** The row says what was done to which artifact, which no header above it repeats. */
    keepRow: true,
    extraError: refusal !== undefined,
    onExpand,
    runStepStatus,
  });
  const changes = useMemo(() => (showCode ? parseFileChanges(args) : []), [showCode, args]);

  const writing =
    hideLink || !isSubmitting
      ? undefined
      : writingOf({ id: callId, name: toolName, args, output, runStepStatus });

  const finishedText = phase === 'cancelled' ? localize('com_ui_cancelled') : text;

  return (
    <>
      <BareStatus phase={phase} active={false} text={finishedText} />
      <div className={TOOL_ROW_CLASSES} ref={rowRef}>
        <ProgressText
          phase={phase}
          onClick={toggleCode}
          inProgressText={text}
          finishedText={finishedText}
          verdict={
            refusal === undefined
              ? undefined
              : localize(REFUSALS.get(refusal) ?? 'com_ui_exhibit_refused')
          }
          icon={
            <Shapes
              className={cn(
                'text-text-secondary size-4 shrink-0',
                phase === 'running' && 'motion-safe:animate-pulse',
              )}
              aria-hidden="true"
            />
          }
          hasInput={hasArgs}
          isExpanded={showCode}
        />
      </div>
      <RowNote open={showCode && phase === 'completed'} />
      <div
        className="tool-call-expand"
        style={
          {
            '--tool-expand-rows': expandStyle.gridTemplateRows,
            '--tool-expand-opacity': expandStyle.opacity,
            '--tool-expand-transition': expandStyle.transition,
          } as CSSProperties
        }
      >
        <div className="min-h-0 overflow-hidden" ref={expandRef}>
          {showCode && (
            <div className={cn(toolPanelSpacingClassName, 'flex flex-col gap-2')}>
              {changes.map((change, index) =>
                change.isRemoved ? (
                  <RemovedFile key={index} path={change.path} />
                ) : (
                  <FileChange
                    key={index}
                    {...change}
                    isLive={phase === 'running' && index === changes.length - 1}
                  />
                ),
              )}
              {/* A change of something else than files, such as the title alone. */}
              {changes.length === 0 && phase !== 'running' && (
                <pre dir="ltr" className={cn('break-words whitespace-pre-wrap', PANE)}>
                  {typeof args === 'string' ? args : JSON.stringify(args, null, 2)}
                </pre>
              )}
              {phase === 'failed' && output && (
                <pre
                  dir="ltr"
                  className={cn('text-status-error break-words whitespace-pre-wrap', PANE)}
                >
                  {output}
                </pre>
              )}
            </div>
          )}
        </div>
      </div>
      {!hideLink && <CallLink callId={callId} output={output} isSubmitting={isSubmitting} />}
      {writing && <ArtifactFollower {...writing} />}
    </>
  );
}
