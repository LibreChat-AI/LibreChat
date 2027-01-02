import { chosenItems, grantChoice, isKeepAccess, offeredItems } from 'librechat-data-provider';
import type { ToolNeeds, FollowAccess } from 'librechat-data-provider';
import type { IJobStore } from '~/stream/interfaces/IJobStore';
import type { ToolRun } from './toolkit';
import { grantNeeds } from '~/agents/authority/markers';

/** Where a chat's turn keeps what its person decided. */
export interface ApprovalJobs {
  getJobStore: () => Pick<IJobStore, 'getJob'> | null | undefined;
}

/** The person's yes to this very call, with the tool access they chose. Never read from arguments. */
export async function readApproval(
  jobs: ApprovalJobs,
  {
    user,
    conversationId,
    toolCallId,
    preview,
  }: Pick<ToolRun<unknown>, 'user' | 'conversationId' | 'toolCallId' | 'preview'>,
): Promise<{ access?: FollowAccess } | undefined> {
  if (preview || !conversationId || !toolCallId) return undefined;
  const job = await jobs.getJobStore()?.getJob(conversationId);
  if (job?.userId !== user.id) return undefined;
  const decided = job.resolvedToolApprovals?.find((entry) => entry.toolCallId === toolCallId);
  return decided?.approval.decision === 'approve' ? { access: decided.access } : undefined;
}

/** What the agent asked for that the person did not turn down: leaving a tool out is an answer. */
export function openNeeds(
  asked: ToolNeeds | undefined,
  access: FollowAccess | undefined,
): ToolNeeds | undefined {
  if (!asked || access === 'none' || isKeepAccess(access)) return undefined;
  const needs = grantNeeds(asked);
  const picked = grantChoice(access);
  const chosen = picked && chosenItems(picked);
  const tools = chosen
    ? offeredItems(needs.tools, chosen).filter((tool) => chosen.includes(tool))
    : needs.tools;
  return tools.length > 0 ? { ...needs, tools } : undefined;
}
