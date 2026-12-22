import { useLocalize } from '@librechat/client';
import type { AgentToolCall, ToolRenderProps } from '../partTypes';
import { readA2AStep } from '../../core/parts/steps';
import ToolCall from './ToolCall';

interface RemoteStepProps
  extends Pick<
    ToolRenderProps,
    'isSubmitting' | 'isLast' | 'attachments' | 'hideAttachments' | 'onToolExpand'
  > {
  toolCall: AgentToolCall;
  toolCallId?: string;
}

/**
 * What a remote agent says it did. The name, the input and the result are its own words, so they
 * are shown as text, and the card says whose they are. Nothing ran here.
 */
export default function RemoteStep({
  toolCall,
  toolCallId,
  isSubmitting,
  isLast,
  attachments,
  hideAttachments,
  onToolExpand,
}: RemoteStepProps): React.JSX.Element {
  const localize = useLocalize();
  const { name, output, runStepStatus } = toolCall;
  const { tool, host, input, shortened } = readA2AStep(toolCall.args);
  const notes = [
    runStepStatus === 'completed' && !output && localize('com_ui_a2a_step_no_result'),
    shortened && localize('com_ui_a2a_step_shortened'),
  ].filter(Boolean);
  return (
    <ToolCall
      name={name ?? ''}
      title={tool || localize('com_ui_tool_name_a2a_step')}
      subtitle={host ? localize('com_ui_a2a_step_from', { 0: host }) : undefined}
      note={notes.length > 0 ? notes.join(' · ') : undefined}
      args={input}
      output={output}
      isLast={isLast}
      stepId={toolCall.stepId}
      toolCallId={toolCallId}
      isSubmitting={isSubmitting}
      initialProgress={toolCall.progress ?? 0.1}
      runStepStatus={runStepStatus}
      runStepDurationMs={toolCall.runStepDurationMs}
      attachments={attachments}
      hideAttachments={hideAttachments}
      onExpand={onToolExpand}
    />
  );
}
