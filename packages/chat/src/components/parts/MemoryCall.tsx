import { useMemo } from 'react';
import { Brain } from 'lucide-react';
import { cn, useLocalize } from '@librechat/client';
import { Tools, isMemoryFailureOutput } from 'librechat-data-provider';
import type {
  PartMetadata,
  TAttachment,
  MemoryArtifact,
  MemoryToolName,
} from 'librechat-data-provider';
import type { CSSProperties } from 'react';
import { toolPanelSpacingClassName } from '../../react/parts/disclosure';
import { parseJsonField } from '../../core/parts/parseJsonField';
import useToolCallState from './useToolCallState';
import { AttachmentGroup } from './Attachment';
import ProgressText from './ProgressText';
import BareStatus from './BareStatus';
import MemoryInfo from './MemoryInfo';
import { RowNote } from './rating';

export default function MemoryCall({
  toolName,
  isSubmitting,
  runStepStatus,
  runStepDurationMs,
  initialProgress = 0.1,
  args,
  output = '',
  attachments,
  hideAttachments = false,
  onExpand,
}: {
  toolName: MemoryToolName;
  initialProgress: number;
  isSubmitting: boolean;
  runStepStatus?: PartMetadata['runStepStatus'];
  runStepDurationMs?: PartMetadata['runStepDurationMs'];
  args?: string | Record<string, unknown>;
  output?: string;
  attachments?: TAttachment[];
  hideAttachments?: boolean;
  onExpand?: () => void;
}): React.JSX.Element {
  const localize = useLocalize();
  const isSave = toolName === 'set_memory';
  const memoryKey = useMemo(() => parseJsonField(args, 'key'), [args]);
  const memoryValue = useMemo(() => parseJsonField(args, 'value'), [args]);
  const hasPanel = !!memoryKey || !!memoryValue;
  const memoryErrors = useMemo(() => {
    const errors: MemoryArtifact[] = [];
    for (const attachment of attachments ?? []) {
      const artifact = attachment[Tools.memory];
      if (artifact?.type === 'error') {
        errors.push(artifact);
      }
    }
    return errors;
  }, [attachments]);
  const memoryFailed = isMemoryFailureOutput(toolName, output) || memoryErrors.length > 0;

  const { showCode, toggleCode, expandStyle, expandRef, phase, bare, rowRef } = useToolCallState({
    initialProgress,
    isSubmitting,
    output,
    hasInput: hasPanel || memoryFailed || runStepStatus === 'failed',
    panelReady: hasPanel,
    onExpand,
    runStepStatus,
    extraError: memoryFailed,
  });
  let finishedText = localize(isSave ? 'com_ui_memory_saved' : 'com_ui_memory_removed');
  if (phase === 'cancelled') {
    finishedText = localize('com_ui_cancelled');
  } else if (phase === 'failed') {
    finishedText = localize('com_ui_memory');
  }

  return (
    <>
      <BareStatus phase={phase} active={bare} text={finishedText} />
      {!bare && (
        <div className="relative my-1.5 flex h-5 shrink-0 items-center gap-2.5" ref={rowRef}>
          <ProgressText
            phase={phase}
            onClick={toggleCode}
            inProgressText={localize(isSave ? 'com_ui_memory_saving' : 'com_ui_memory_deleting')}
            finishedText={finishedText}
            durationMs={runStepDurationMs}
            subtitle={memoryKey || undefined}
            icon={
              <Brain
                className={cn(
                  'text-text-secondary size-4 shrink-0',
                  phase === 'running' && 'animate-pulse',
                )}
                aria-hidden="true"
              />
            }
            hasInput={hasPanel || phase === 'failed'}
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
          {(hasPanel || phase === 'failed') && (
            <div
              className={cn(
                toolPanelSpacingClassName,
                'border-border-light bg-surface-secondary rounded-theme-call overflow-hidden border p-3',
              )}
            >
              {phase === 'failed' ? (
                <>
                  <pre className="text-status-error font-mono text-xs break-words whitespace-pre-wrap">
                    {output}
                  </pre>
                  <MemoryInfo memoryArtifacts={memoryErrors} />
                </>
              ) : (
                <>
                  {memoryKey && (
                    <div className="text-text-secondary text-3xs mb-1.5 font-medium tracking-wide break-all uppercase">
                      {memoryKey}
                    </div>
                  )}
                  {isSave && memoryValue && (
                    <div className="text-text-primary text-sm leading-6 break-words whitespace-pre-wrap">
                      {memoryValue}
                    </div>
                  )}
                  {/* Only a completed delete actually removed anything. The
                      panel opens as soon as the key streams in, and the phase
                      can still land on cancelled, so an ungated confirmation
                      claimed the memory was gone while the header said
                      Cancelled. The key above already shows what was tried. */}
                  {!isSave && phase === 'completed' && (
                    <div className="text-text-secondary text-sm leading-6">
                      {localize('com_ui_memory_deleted')}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </div>
      {!hideAttachments && attachments && attachments.length > 0 && (
        <AttachmentGroup attachments={attachments} />
      )}
    </>
  );
}
