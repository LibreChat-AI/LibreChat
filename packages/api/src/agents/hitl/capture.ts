import { MAX_SUBAGENT_GRAPH_NODES } from 'librechat-data-provider';
import type { RunStepResumeState } from '@librechat/agents';
import type { Agents } from 'librechat-data-provider';
import type { MCPToolAlias } from '~/tools/classification';
import type { PendingActionContext } from './policy';
import { captureRunToolApprovalBindings, describeRememberedToolApprovals } from './modes';
import { captureCodeExecutionApprovalBinding } from '../execution';
import { isStatefulCodeEnvironmentToolName } from './byom';
import { collectAllowAlwaysAliases } from './allow';
import { captureQuestions } from './questions';
import { getA2APausedTasks } from '../a2a/run';
import { buildPendingAction } from './policy';

export interface CaptureRunPendingActionInput {
  run: object & {
    Graph?: {
      createRunStepResumeState?: () => RunStepResumeState;
      toolCallStepIds: ReadonlyMap<string, string>;
      getRunStep: (stepId: string) => { agentId?: string } | undefined;
    } | null;
  };
  payload: Agents.HumanInterruptPayload;
  agents: Parameters<typeof captureCodeExecutionApprovalBinding>[0];
  /** Complete initialized graph, including lazy/executing child participants. */
  resumeAgentIds?: readonly string[];
  aliases: readonly MCPToolAlias[];
  context: Omit<
    PendingActionContext,
    'codeExecutionBinding' | 'toolApprovalAliases' | 'resumeAgentIds' | 'a2aPausedTasks'
  >;
}

/** Preserve the executing run's tool and code authority, not client-supplied approval metadata. */
export function captureRunPendingAction({
  run,
  payload,
  agents,
  resumeAgentIds,
  aliases,
  context,
}: CaptureRunPendingActionInput): Agents.PendingAction {
  let participants: string[] | undefined;
  if (resumeAgentIds !== undefined) {
    participants = [...new Set(resumeAgentIds)].sort();
    if (
      participants.length === 0 ||
      participants.length > MAX_SUBAGENT_GRAPH_NODES ||
      participants.some((id) => typeof id !== 'string' || !id)
    )
      throw new Error('Agent resume participants are unavailable');
  }
  const codeExecutionBinding =
    payload.type === 'tool_approval' &&
    payload.action_requests.some(
      (action) =>
        typeof action?.name === 'string' && isStatefulCodeEnvironmentToolName(action.name),
    )
      ? captureCodeExecutionApprovalBinding(agents)
      : undefined;
  const toolApprovalBindings = captureRunToolApprovalBindings(run, payload);
  const action = buildPendingAction(
    describeRememberedToolApprovals(payload, toolApprovalBindings, run),
    {
      ...context,
      ...(participants != null ? { resumeAgentIds: participants } : {}),
      codeExecutionBinding,
      toolApprovalAliases: collectAllowAlwaysAliases(
        payload.type === 'tool_approval' ? payload : undefined,
        aliases,
      ),
      a2aPausedTasks: getA2APausedTasks(run),
    },
  );
  if (payload.type === 'ask_user_question' && payload.tool_call_id && !payload.subagent) {
    // The chat's starting agent may have handed off before this call.
    const step = run.Graph?.toolCallStepIds.get(payload.tool_call_id);
    const pending = captureQuestions(
      run,
      run.Graph?.createRunStepResumeState?.(),
      agents.length === 1 ? (agents[0]?.id ?? undefined) : undefined,
    );
    action.questionAgentId =
      (step && run.Graph?.getRunStep(step)?.agentId) ??
      pending.find(({ callId }) => callId === payload.tool_call_id)?.agentId;
    if (pending.length) action.pendingQuestions = pending;
  }
  action.toolApprovalBindings = toolApprovalBindings;
  return action;
}
