import { useMemo } from 'react';
import { SquareTerminal } from 'lucide-react';
import { cn, useLocalize } from '@librechat/client';
import type { TAttachment, PartMetadata } from 'librechat-data-provider';
import type { CSSProperties } from 'react';
import { parseBackgroundHandle, splitBackgroundAttachments } from '../../core/parts/handle';
import { toolPanelSpacingClassName } from '../../react/parts/disclosure';
import useFollowScroll from '../../react/parts/useFollowScroll';
import CommandTime, { useCommandClock } from './CommandTime';
import { useToolCallIntent } from '../../react/parts/intent';
import { useMessagePartsHost } from '../../react/host';
import CodeWindowHeader from './CodeWindowHeader';
import useLazyHighlight from './useLazyHighlight';
import useToolCallState from './useToolCallState';
import { AttachmentGroup } from './Attachment';
import { TOOL_ROW_CLASSES } from './rows';
import ProgressText from './ProgressText';
import PtcToolTrace from './PtcToolTrace';
import BareStatus from './BareStatus';
import { RowNote } from './rating';
import Stdout from './Stdout';

export interface ParsedArgs {
  lang?: string;
  code?: string;
}

export function useParseArgs(args?: string | Record<string, unknown>): ParsedArgs | null {
  return useMemo(() => {
    if (typeof args === 'object' && args !== null) {
      return { lang: String(args.lang ?? ''), code: String(args.code ?? '') };
    }
    let parsedArgs: ParsedArgs | string | undefined | null = args;
    try {
      parsedArgs = JSON.parse(args || '');
    } catch {
      // console.error('Failed to parse args:', e);
    }
    if (typeof parsedArgs === 'object') {
      return parsedArgs;
    }
    const langMatch = args?.match(/"lang"\s*:\s*"(\w+)"/);
    const codeMatch = args?.match(/"code"\s*:\s*"(.+?)(?="\s*,\s*"(session_id|args)"|"\s*})/s);

    let code = '';
    if (codeMatch) {
      code = codeMatch[1];
      if (code.endsWith('"}')) {
        code = code.slice(0, -2);
      }
      code = code.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }

    return {
      lang: langMatch ? langMatch[1] : '',
      code,
    };
  }, [args]);
}

export const ERROR_PATTERNS: RegExp = /^(Traceback|Error:|Exception:|.*Error:)/m;

export default function ExecuteCode({
  isSubmitting,
  runStepStatus,
  runStepDurationMs,
  backgrounded,
  backgroundCancelled = false,
  initialProgress = 0.1,
  args,
  output = '',
  attachments,
  hideAttachments = false,
  onExpand,
  toolCallId,
  stepId,
}: {
  initialProgress: number;
  isSubmitting: boolean;
  runStepStatus?: PartMetadata['runStepStatus'];
  runStepDurationMs?: PartMetadata['runStepDurationMs'];
  backgrounded?: PartMetadata['backgrounded'];
  backgroundCancelled?: boolean;
  args?: string | Record<string, unknown>;
  output?: string;
  attachments?: TAttachment[];
  hideAttachments?: boolean;
  onExpand?: () => void;
  toolCallId?: string;
  stepId?: string;
}): React.JSX.Element {
  const localize = useLocalize();
  const { lang = 'py', code } = useParseArgs(args) ?? ({} as ParsedArgs);
  /** Model-authored live label, streamed as the first args key; persists as
   *  the settled label (completion is a UI state, not a tense change). */
  const intent = useToolCallIntent(args);
  const { useSandboxStarting } = useMessagePartsHost();
  const sandboxStarting = useSandboxStarting(toolCallId ?? '');

  const outputHasError = useMemo(() => ERROR_PATTERNS.test(output), [output]);
  /** A backgrounded call's persisted output stays the dispatch handle until
   *  the detached run settles and patches it; render a background state
   *  instead of the handle JSON. Completion arrives live as the status marker
   *  attachment (also covers stdout-only runs) or as harvested files.
   *
   *  Resolved before the phase, which folds `backgroundFailed` in: the
   *  detached task's outcome is this card's outcome, and the dispatch step's
   *  own output cannot express it. */
  const backgroundHandle = useMemo(() => parseBackgroundHandle(output), [output]);
  const { fileAttachments, backgroundStatus } = useMemo(
    () => splitBackgroundAttachments(attachments, toolCallId),
    [attachments, toolCallId],
  );
  const backgroundFailed = backgroundHandle != null && backgroundStatus === 'error';
  const cancelledInBackground =
    backgroundCancelled || (backgroundHandle != null && backgroundStatus === 'cancelled');
  const backgroundFinishedText = backgroundHandle
    ? localize(
        backgroundStatus != null || (fileAttachments?.length ?? 0) > 0
          ? 'com_ui_background_finished'
          : 'com_ui_background_running',
      )
    : null;

  const { showCode, toggleCode, expandStyle, expandRef, phase, hasOutput, bare, rowRef } =
    useToolCallState({
      initialProgress,
      isSubmitting,
      output,
      hasInput: !!code,
      onExpand,
      runStepStatus,
      extraError: backgroundFailed,
      extraCancelled: cancelledInBackground,
      keepRow: backgroundHandle != null,
      keepLabelRow: intent != null,
    });
  /** Measured once per card, so the time survives moving from the row into the panel. */
  const commandMs = useCommandClock(phase, runStepDurationMs);

  const highlighted = useLazyHighlight(showCode ? code : undefined, lang);
  const { ref: codePaneRef, onScroll: onCodePaneScroll } = useFollowScroll<HTMLPreElement>(
    highlighted ?? code ?? '',
    phase === 'running',
    showCode,
  );

  const finishedText =
    phase === 'cancelled'
      ? localize('com_ui_cancelled')
      : (backgroundFinishedText ?? intent ?? localize('com_ui_analyzing_finished'));

  return (
    <>
      <BareStatus phase={phase} active={bare} text={finishedText} />
      {!bare && (
        <div
          className={TOOL_ROW_CLASSES}
          ref={rowRef}
          data-task-tool-call={toolCallId}
          data-task-step={stepId}
        >
          <ProgressText
            phase={phase}
            onClick={toggleCode}
            inProgressText={
              intent ??
              (sandboxStarting ? localize('com_ui_sandbox_starting') : localize('com_ui_analyzing'))
            }
            finishedText={finishedText}
            /** A backgrounded call's run step closes when dispatch returns the
             *  handle, so its duration is the dispatch time, and showing it would
             *  misstate a detached task's runtime as seconds. The handle check
             *  covers the live card; the persisted `backgrounded` marker covers
             *  the card after harvest replaces the handle with real stdout
             *  (and after any reload), when no transient signal survives. */
            timer={
              backgroundHandle == null && backgrounded !== true ? (
                <CommandTime phase={phase} ms={commandMs} />
              ) : undefined
            }
            icon={
              <SquareTerminal
                className={cn(
                  'text-text-secondary size-4 shrink-0',
                  phase === 'running' && 'animate-pulse',
                )}
                aria-hidden="true"
              />
            }
            hasInput={!!code?.length}
            isExpanded={showCode}
          />
        </div>
      )}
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
          <div
            className={cn(
              toolPanelSpacingClassName,
              'border-border-light bg-surface-secondary rounded-theme-call overflow-hidden border',
            )}
          >
            {bare && code && (
              <div className="flex items-center justify-end px-4 pt-2">
                {backgroundHandle == null && backgrounded !== true && (
                  <CommandTime phase={phase} ms={commandMs} />
                )}
              </div>
            )}
            {code && <CodeWindowHeader language={lang} code={code} />}
            {code && (
              <pre
                dir="ltr"
                ref={codePaneRef}
                onScroll={onCodePaneScroll}
                className="bg-surface-code-body max-h-[18.75rem] overflow-auto p-4 font-mono text-xs"
              >
                <code className={`hljs language-${lang} !whitespace-pre`}>
                  {highlighted ?? code}
                </code>
              </pre>
            )}
            <PtcToolTrace
              toolCallId={toolCallId}
              expanded={showCode}
              className={cn(code && 'border-border-inset border-t')}
            />
            {hasOutput && backgroundHandle == null && (
              <div
                className={cn(
                  /* No fill of its own: the output shows the panel's surface-secondary in both
                   * modes, which is the surface-primary-alt it was painted in light. */
                  'p-4 text-xs',
                  code && 'border-border-inset border-t',
                )}
              >
                <div className="text-text-secondary text-3xs mb-1.5 font-medium tracking-wide uppercase">
                  {localize('com_ui_output')}
                </div>
                <div
                  className={cn(
                    'max-h-[12.5rem] overflow-auto',
                    outputHasError ? 'text-status-error' : 'text-text-primary',
                  )}
                >
                  <Stdout output={output} />
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
      {!hideAttachments && fileAttachments && fileAttachments.length > 0 && (
        <AttachmentGroup attachments={fileAttachments} />
      )}
    </>
  );
}
