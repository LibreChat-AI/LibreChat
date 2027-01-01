import { INTERRUPT } from '@langchain/langgraph-checkpoint';
import type { BaseCheckpointSaver } from '@langchain/langgraph-checkpoint';
import type { RunStepResumeState } from '@librechat/agents';
import type { Agents } from 'librechat-data-provider';
import { LIBRECHAT_CHECKPOINT_NAMESPACE_KEY } from '../checkpointer';
import { ASK_USER_QUESTION_TOOL_NAME } from './askUserQuestionTool';

type Questions = NonNullable<Agents.PendingAction['pendingQuestions']>;

// Responses rebuilds without the chat's run steps. Carry the other open calls to the next pause.
const remaining = new WeakMap<object, Questions>();

export function rememberQuestions(run: object, pending: Questions, answered?: string): void {
  remaining.set(
    run,
    pending.filter(({ callId }) => callId !== answered),
  );
}

function openQuestions(state?: RunStepResumeState, fallback?: string): Questions {
  const questions: Questions = [];
  const positions = new Map<string, number>();
  for (const { step, pendingToolCallIds } of state?.steps ?? []) {
    const { stepDetails } = step;
    const agentId = step.agentId ?? fallback;
    if (!agentId || stepDetails.type !== 'tool_calls') continue;
    for (const call of stepDetails.tool_calls ?? []) {
      const name = 'function' in call ? call.function.name : call.name;
      if (name === ASK_USER_QUESTION_TOOL_NAME && call.id && pendingToolCallIds.includes(call.id)) {
        const position = positions.get(agentId) ?? 0;
        questions.push({ callId: call.id, agentId, position });
        positions.set(agentId, position + 1);
      }
    }
  }
  return questions;
}

export function captureQuestions(
  run: object,
  state?: RunStepResumeState,
  fallback?: string,
): Questions {
  const carried = remaining.get(run);
  if (carried?.length) return carried;
  return openQuestions(state, fallback);
}

/** Pre-upgrade Responses actions lack the agent id. Only trust the checkpoint being resumed. */
export async function checkpointQuestions(
  saver: Pick<BaseCheckpointSaver, 'getTuple'>,
  threadId: string,
  namespace: string | undefined,
  checkpointId: string,
  checkpointNs = '',
): Promise<Questions> {
  const tuple = await saver.getTuple({
    configurable: {
      thread_id: threadId,
      checkpoint_id: checkpointId,
      checkpoint_ns: checkpointNs,
      ...(namespace && { [LIBRECHAT_CHECKPOINT_NAMESPACE_KEY]: namespace }),
    },
  });
  if (tuple?.checkpoint.id !== checkpointId) return [];
  const state = tuple.checkpoint.channel_values.runStepState as RunStepResumeState | undefined;
  const questions = openQuestions(state);
  // A handoff can pause inside a nested graph. The root then carries the SDK's open
  // steps in the interrupt write, before the nested node has committed its output.
  for (const [, channel, value] of tuple.pendingWrites ?? []) {
    if (channel !== INTERRUPT) continue;
    for (const entry of Array.isArray(value) ? value : [value]) {
      const wrapped = entry?.value;
      if (wrapped?.__librechat_run_step_resume_wrapper === 1) {
        questions.push(...openQuestions(wrapped.__librechat_run_step_resume_state));
      }
    }
  }
  return questions;
}
