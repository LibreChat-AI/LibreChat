import { useMemo, useContext } from 'react';
import { SUBSCRIBE, CREATE_SCHEDULE, getPendingToolInput } from 'librechat-data-provider';
import type { ComponentProps, ReactNode } from 'react';
import type { Agents } from 'librechat-data-provider';
import type { PausedQuestionProps } from '../parts/ask/Paused';
import { buildApprovalPreview } from '../../core/parts/approval';
import { useToolInputs } from '../../react/parts/inputs';
import { ChatContext } from '../../react/chat/context';
import { useMessagePartsHost } from '../../react/host';
import PausedQuestion from '../parts/ask/Paused';
import ToolInputCard from '../parts/input/Card';
import ToolApproval from './ToolApproval';

const useNoResumeHost = (): null => null;
const useNoAnswerMode = (): undefined => undefined;

/** A paused question inside a message, resumed and shared with a composer as the host says. */
export function HostedQuestion(
  props: Omit<PausedQuestionProps, 'answerMode' | 'resumeHost'>,
): ReactNode {
  const { useApprovalResumeHost = useNoResumeHost, useAskAnswerMode = useNoAnswerMode } =
    useMessagePartsHost();
  const conversationId = useContext(ChatContext)?.conversation?.conversationId;
  const answerMode = useAskAnswerMode(conversationId);
  const resumeHost = useApprovalResumeHost();
  return <PausedQuestion {...props} answerMode={answerMode} resumeHost={resumeHost} />;
}

/** What a tool asks while its call waits inside a message, answered as the host says. */
export function HostedToolInput({
  toolCallId,
  inputs: asked,
  agent,
}: {
  toolCallId: string;
  inputs: Agents.ToolInputRecord[] | undefined;
  /** The subagent whose tool asks. */
  agent?: string;
}): ReactNode {
  const { useApprovalResumeHost = useNoResumeHost } = useMessagePartsHost();
  const resumeHost = useApprovalResumeHost();
  const inputs = useToolInputs(asked, toolCallId);
  return inputs && getPendingToolInput({ inputs }) ? (
    <ToolInputCard inputs={inputs} toolCallId={toolCallId} agent={agent} resumeHost={resumeHost} />
  ) : null;
}

/** Approval controls for a tool call paused inside a message, resumed as the host says. */
export function HostedToolApproval({
  name,
  ...props
}: Pick<ComponentProps<typeof ToolApproval>, 'approval' | 'toolCallId' | 'args' | 'framed'> & {
  name?: string;
}): ReactNode {
  const { useApprovalResumeHost = useNoResumeHost, renderFollowChoice } = useMessagePartsHost();
  const resumeHost = useApprovalResumeHost();
  const { approval, toolCallId, args = {} } = props;
  const { description } = approval;
  const preview = useMemo(
    () =>
      name === SUBSCRIBE || name === CREATE_SCHEDULE
        ? buildApprovalPreview({ name, arguments: args, tool_call_id: toolCallId, description })
        : undefined,
    [name, args, toolCallId, description],
  );
  return (
    <ToolApproval
      {...props}
      agent={preview?.agent}
      subscribe={preview?.subscribe}
      schedule={preview?.schedule}
      resumeHost={resumeHost}
      renderFollowChoice={renderFollowChoice}
    />
  );
}
