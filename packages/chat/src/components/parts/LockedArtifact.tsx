import { Shapes } from 'lucide-react';
import { useLocalize } from '@librechat/client';
import { parseArtifactResult, parseLockedOutcome } from 'librechat-data-provider';
import type { PartMetadata } from 'librechat-data-provider';
import type { ArtifactLineKey } from '../../core/parts/exhibit';
import { artifactLine, isArtifactWriter, parseLocked } from '../../core/parts/exhibit';
import { getToolDisplayLabel } from '../../core/parts/toolLabels';
import { CallLink, LockedLink } from './ArtifactLink';
import useToolCallState from './useToolCallState';
import { TOOL_ROW_CLASSES } from './rows';
import ProgressText from './ProgressText';

/**
 * A call to an artifact tool in a shared chat. It says what was done and has nothing to unfold,
 * because its arguments and its result stayed on the server. Its artifact opens only if it was
 * shared with the chat.
 */
export default function LockedArtifact({
  name,
  output,
  isSubmitting,
  runStepStatus,
  initialProgress = 1,
  hideLink = false,
}: {
  name: string;
  output: string;
  isSubmitting: boolean;
  runStepStatus?: PartMetadata['runStepStatus'];
  initialProgress?: number;
  /** Set where the row of the artifact is drawn outside of a fold. */
  hideLink?: boolean;
}): React.JSX.Element {
  const localize = useLocalize();
  const artifact = parseArtifactResult(output);
  const locked = parseLocked(output);
  const line: { key: ArtifactLineKey; title?: string } | undefined =
    artifact && isArtifactWriter(name) ? artifactLine(name, undefined, output) : undefined;
  const outcome = parseLockedOutcome(output);
  const isFailed = outcome === 'failed' || outcome === 'unknown';
  const { phase, rowRef } = useToolCallState({
    initialProgress,
    isSubmitting,
    output,
    hasInput: false,
    keepRow: true,
    extraError: isFailed,
    runStepStatus,
  });
  const text = line
    ? localize(line.key, { 0: line.title ?? localize('com_ui_exhibit_untitled') })
    : getToolDisplayLabel(name, localize);
  return (
    <>
      <div className={TOOL_ROW_CLASSES} ref={rowRef}>
        <ProgressText
          phase={phase}
          inProgressText={text}
          verdict={
            isFailed && isArtifactWriter(name)
              ? localize(
                  outcome === 'unknown'
                    ? 'com_ui_exhibit_outcome_unknown'
                    : 'com_ui_exhibit_refused',
                )
              : undefined
          }
          finishedText={phase === 'cancelled' ? localize('com_ui_cancelled') : text}
          icon={<Shapes className="text-text-secondary size-4 shrink-0" aria-hidden="true" />}
          hasInput={false}
          isExpanded={false}
        />
      </div>
      {locked && !hideLink && <LockedLink {...locked} />}
      {!locked && !hideLink && <CallLink output={output} isSubmitting={false} />}
    </>
  );
}
