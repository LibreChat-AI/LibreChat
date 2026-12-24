import { logger } from '@librechat/data-schemas';
import type { AllMethods, AppConfig, AuditAction, AuditOutcome } from '@librechat/data-schemas';
import type { Agents } from 'librechat-data-provider';
import type { SerializableJobData } from '~/stream/interfaces/IJobStore';
import type { RecordAuditEntry } from '~/admin/audit';
import { getSafeErrorMetadata } from '~/utils/errors';

const ACTIONS: Record<Agents.ToolApprovalDecisionType, AuditAction> = {
  approve: 'tool_call.approved',
  reject: 'tool_call.rejected',
  edit: 'tool_call.edited',
  respond: 'tool_call.responded',
};

/** Told whether the decision took effect. It never rejects. */
type Settle = (taken: boolean) => Promise<void>;

/**
 * Called with a decision that is about to take effect. Rejects when the deployment requires an
 * audit entry that cannot be written; the approval is still open then. Resolves to nothing when
 * there is nothing to record.
 */
export type DecisionAuditor = (
  job: SerializableJobData,
  decisions?: readonly Agents.ToolApprovalResolution[],
) => Promise<Settle | undefined>;

/**
 * Records who decided on a tool call, when `audit.toolDecisions` is on: one entry per call, with
 * the tool's name but never its arguments, its result or what the person wrote.
 *
 * An entry is written once the decision took effect, and a failed write is only logged. With
 * `audit.failClosed` a `pending` entry is written first, and its outcome afterwards.
 */
export function createDecisionAuditor(deps: {
  config: () => Promise<Pick<AppConfig, 'config'>>;
  getUserById: AllMethods['getUserById'];
  recordAuditEntry: RecordAuditEntry;
}): DecisionAuditor {
  /** Only the owner of a run can decide on its tool calls. */
  const findActor = async (userId: string) => {
    const user = await deps.getUserById(userId, 'name username email').catch((error) => {
      logger.warn('[toolDecisions] Name of the person not found', getSafeErrorMetadata(error));
      return null;
    });
    const name = user?.name || user?.username || user?.email || userId;
    return { type: 'user' as const, id: userId, name };
  };

  return async (job, decisions) => {
    const action = job.pendingAction;
    if (action?.payload.type !== 'tool_approval' || !decisions?.length) return undefined;
    const audit = (await deps.config()).config?.audit;
    if (audit?.toolDecisions !== true) return undefined;

    const tools = new Map(action.payload.action_requests.map((r) => [r.tool_call_id, r.name]));
    const decided = decisions.filter((item) => tools.has(item.tool_call_id));
    const record = async (
      actor: Awaited<ReturnType<typeof findActor>>,
      { tool_call_id: id, decision }: Agents.ToolApprovalResolution,
      outcome: AuditOutcome,
    ) => {
      await deps.recordAuditEntry(
        {
          action: ACTIONS[decision],
          outcome,
          actor,
          target: { type: 'tool_call', id, name: tools.get(id) },
          metadata: {
            runId: job.streamId,
            actionId: action.actionId,
            conversationId: job.conversationId ?? null,
            source: job.endpoint === 'responses' ? 'background' : 'web',
          },
          tenantId: job.tenantId,
        },
        { failClosed: true },
      );
    };
    const recordAll = async (
      actor: Awaited<ReturnType<typeof findActor>>,
      items: typeof decided,
      outcome: AuditOutcome,
    ) => {
      for (const item of items) {
        await record(actor, item, outcome).catch((error) =>
          logger.error('[toolDecisions] Audit entry not written', getSafeErrorMetadata(error)),
        );
      }
    };

    if (audit.failClosed !== true) {
      return async (taken) => {
        if (taken) await recordAll(await findActor(job.userId), decided, 'success');
      };
    }

    const actor = await findActor(job.userId);
    for (const [index, item] of decided.entries()) {
      try {
        await record(actor, item, 'pending');
      } catch (error) {
        logger.error('[toolDecisions] Decision not taken', getSafeErrorMetadata(error));
        await recordAll(actor, decided.slice(0, index), 'failure');
        throw new Error('The decision could not be audited');
      }
    }
    return (taken) => recordAll(actor, decided, taken ? 'success' : 'failure');
  };
}
