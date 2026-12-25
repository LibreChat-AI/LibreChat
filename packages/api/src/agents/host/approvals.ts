import { z } from 'zod';
import { createHash } from 'node:crypto';
import { logger, tenantStorage } from '@librechat/data-schemas';
import { responseReviewDecisionSchema } from 'librechat-data-provider';
import type { Agents, ToolApprovalGrantBinding } from 'librechat-data-provider';
import type { ResponseStorage } from '@librechat/data-schemas';
import type { Router } from 'express';
import type { GenerationJobManager } from '~/stream/GenerationJobManager';
import type { ReviewedToolApprovals } from '../hitl/modes';
import type { WorkerClaims } from '../responses/worker';
import type { RunAnswers, RunAsker } from './question';
import type { RunHandoverRequest } from './handover';
import type { RunApprovals } from './context';
import { getSafeErrorMetadata } from '~/utils/errors';
import { RunRefusal, runQuestion } from './question';
import { readResumeJob } from '~/schedules/resume';

/** Where the web process reads and stores what a person approved for later calls. */
export const RUN_APPROVALS_PATH = '/api/agents/host/approvals';

const grantSchema: z.ZodType<ToolApprovalGrantBinding> = z.object({
  instanceName: z.string(),
  agentId: z.string().min(1),
  toolName: z.string().min(1),
  binding: z.string().min(1),
  scope: z.enum(['once', 'chat', 'always']),
  serverName: z.string().optional(),
  authKind: z.enum(['oauth', 'other']).optional(),
  oauthEpoch: z.string().nullable().optional(),
  revocation: z.string().optional(),
  consentBinding: z.string().nullable().optional(),
});
const approvalsRequest = runQuestion.extend({
  kind: z.enum(['read', 'remember']),
  conversationId: z.string().min(1),
  grants: z.array(grantSchema),
});
const statusesSchema = z.array(
  z.object({
    binding: z.string(),
    approved: z.boolean(),
    revocation: z.string().optional(),
    oauthEpoch: z.string().nullable().optional(),
    consentBinding: z.string().nullable().optional(),
  }),
);

/** Stands in the ticket for one approval: everything that storing it reads. */
function digestApproval(conversationId: string, grant: ToolApprovalGrantBinding): string {
  const read = [
    conversationId,
    grant.agentId,
    grant.toolName,
    grant.binding,
    grant.scope,
    grant.serverName,
    grant.authKind,
    grant.oauthEpoch,
    grant.revocation,
    grant.consentBinding,
  ];
  return createHash('sha256').update(JSON.stringify(read)).digest('base64url');
}

/** The run process's side, for one run. */
export function createRunApprovals(ask: RunAsker): RunApprovals {
  const want = (
    kind: string,
    conversationId: string,
    grants: readonly ToolApprovalGrantBinding[],
  ) => ask(RUN_APPROVALS_PATH, { kind, conversationId, grants });
  return {
    getToolApprovalGrants: async ({ conversationId }, grants) =>
      statusesSchema.parse(await want('read', conversationId, grants)),
    rememberToolApprovalGrants: async ({ conversationId }, grants) =>
      void (await want('remember', conversationId, grants)),
  };
}

export interface RunApprovalDependencies {
  db: RunApprovals;
}

/** The web side. A run has only those approvals stored that its person gave before it went on. */
export function addRunApprovalCalls(
  router: Router,
  answer: RunAnswers,
  { db }: RunApprovalDependencies,
): void {
  router.post(
    '/approvals',
    answer(approvalsRequest, async ({ run }, { kind, conversationId, grants }) => {
      const { userId, tenantId, approved } = run;
      const scope = { userId, tenantId, conversationId };
      if (kind === 'read') return db.getToolApprovalGrants(scope, grants);
      if (!grants.every((grant) => approved?.includes(digestApproval(conversationId, grant)))) {
        throw new RunRefusal('approval_not_allowed', run.runId);
      }
      await db.rememberToolApprovalGrants(scope, grants);
      return {};
    }),
  );
}

/** The approvals that may be stored, as `createAgentToolApprovalSession` tells them apart. */
function digestApproved(
  conversationId: string,
  { bindings = {}, decisions }: ReviewedToolApprovals,
): string[] | undefined {
  const grants = new Map(Object.entries(bindings));
  const approved = decisions.flatMap(({ decision, tool_call_id: id }) => {
    const grant = grants.get(id);
    return decision === 'approve' && grant?.canRemember === true
      ? [digestApproval(conversationId, grant)]
      : [];
  });
  return approved.length ? approved : undefined;
}

export interface ApprovalReaderDependencies {
  jobs: Pick<typeof GenerationJobManager, 'getJob'>;
  responses: Pick<ResponseStorage, 'read'>;
}

/**
 * Reads what a person approved as they let a paused run go on, for its ticket: a chat turn's from
 * the paused job, a queued response's from its record. Nothing for a run that does not go on, and
 * where it cannot be read, so that the person is asked again next time.
 */
export function createApprovalReader({
  jobs,
  responses,
}: ApprovalReaderDependencies): (
  req: RunHandoverRequest,
  worker?: WorkerClaims,
) => Promise<string[] | undefined> {
  async function ofTurn(req: RunHandoverRequest): Promise<string[] | undefined> {
    const conversationId: unknown = req.body?.conversationId;
    if (req.path !== '/resume' || typeof conversationId !== 'string') return undefined;
    const decisions: unknown = req.body?.decisions;
    if (!Array.isArray(decisions)) return undefined;
    const job = await readResumeJob(req, conversationId, jobs);
    if (!job || job.metadata.userId !== req.user?.id) return undefined;
    const bindings = job.metadata.pendingAction?.toolApprovalBindings;
    return digestApproved(conversationId, { bindings, decisions });
  }

  async function ofResponse(claims: WorkerClaims): Promise<string[] | undefined> {
    if (claims.purpose !== 'responses_resume') return undefined;
    const { userId, tenantId, responseId } = claims;
    const record = await tenantStorage.run({ tenantId, userId }, async () =>
      responses.read(claims, responseId),
    );
    const action: Agents.PendingAction | null = JSON.parse(
      record?.review?.pendingActionJSON ?? 'null',
    );
    if (!record || !action) return undefined;
    const { decisions } = responseReviewDecisionSchema.parse(
      JSON.parse(record.resume?.decisionJSON ?? 'null'),
    );
    return digestApproved(record.conversationId, {
      bindings: action.toolApprovalBindings,
      decisions: decisions ?? [],
    });
  }

  return async (req, worker) => {
    try {
      return await (worker ? ofResponse(worker) : ofTurn(req));
    } catch (error) {
      logger.warn('[agent host] Approvals will not be remembered', getSafeErrorMetadata(error));
      return undefined;
    }
  };
}
