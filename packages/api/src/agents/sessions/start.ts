import { z } from 'zod';
import { v5 } from 'uuid';
import { createHash, randomUUID } from 'node:crypto';
import { tool } from '@librechat/agents/langchain/tools';
import {
  getTenantId,
  getUserId,
  logger,
  tenantStorage,
  SYSTEM_TENANT_ID,
} from '@librechat/data-schemas';
import {
  AGENT_TRIGGER_WORKER_CAPABILITY_SESSION_RUN_BUDGET_V1,
  AGENT_TRIGGER_WORKER_CAPABILITY_SESSION_START_V1,
} from '@librechat/data-schemas';
import type { HookCallback, GenericTool } from '@librechat/agents';
import type { AgentTriggerEnvelope } from '../triggers/envelope';
import type { SessionSend } from './contract';
import { SESSION_START_EVENT, SESSION_START_SOURCE, sessionStartTitle } from './origin';
import { createAgentTriggerEnvelope } from '../triggers/envelope';
import { isTriggered, readScheduled } from '~/agents/chat/origin';
import { AgentTriggerExecutionError } from '../triggers/host';
import { isToolDeniedByApprovalPolicy } from '../hitl/policy';
import { isTemporaryTurn } from '~/conversations/retention';
import { getSafeErrorMetadata } from '~/utils/errors';
import { toToolParameters } from '~/tools/schema';
import { sessionWritePolicyAllows } from './send';
import { acceptsSessionCeiling } from './budget';
import { START_SESSION } from './contract';

const schema = z.object({
  title: sessionStartTitle,
  agent_id: z
    .string()
    .regex(/^agent_[\w-]+$/)
    .max(128),
  text: z.string().min(1).max(16_000),
});
const intent = schema.extend({ agent_name: z.string() });
const namespace = '146169c2-2919-45a2-91cf-92449812f28f';
const description = 'Start a new chat with a saved agent after one-time owner approval.';
const refusal = (reason: string) => `not started: ${reason}`;
type Owner = { id: string; tenantId: string };
type SendDeps = Parameters<typeof import('./send').createSessionSend>[2];
type Access = Pick<SendDeps, 'getConfig' | 'moderationEnabled'> & {
  db: SendDeps['db'] & {
    getAgentName: (
      agentId: string,
      tenantId: string,
      viewer: { userId: string; role: string; idOnTheSource: string | null },
    ) => Promise<string | undefined>;
  };
};
type Deps = Access &
  Pick<SendDeps, 'jobs'> & {
    read: import('@librechat/data-schemas').AllMethods['getSessionStartState'];
    enqueue: (
      envelope: AgentTriggerEnvelope,
      options: {
        requiredWorkerCapability:
          | typeof AGENT_TRIGGER_WORKER_CAPABILITY_SESSION_START_V1
          | typeof AGENT_TRIGGER_WORKER_CAPABILITY_SESSION_RUN_BUDGET_V1;
      },
    ) => Promise<{ status?: string }>;
  };

export function getSessionStartCatalogTools(
  included: readonly string[],
  filtered: readonly string[],
): Array<{
  type: 'function';
  function: { name: string; description: string; parameters?: object };
}> {
  if (included.length ? !included.includes(START_SESSION) : filtered.includes(START_SESSION))
    return [];
  return [
    {
      type: 'function',
      function: { name: START_SESSION, description, parameters: toToolParameters(schema) },
    },
  ];
}

async function target(
  deps: Access,
  owner: Owner,
  agent: string,
): Promise<{ name: string; ceiling?: number } | undefined> {
  const { db } = deps;
  const current = await db.getUserById(owner.id, 'role tenantId idOnTheSource');
  if (!current?.role || current.tenantId !== owner.tenantId || deps.moderationEnabled) return;
  const scope = {
    userId: owner.id,
    tenantId: owner.tenantId,
    role: current.role,
    idOnTheSource: current.idOnTheSource ?? null,
  };
  const [active, config] = await Promise.all([
    db.isAgentTriggerPrincipalActive(owner.id),
    deps.getConfig({ ...owner, role: scope.role, idOnTheSource: scope.idOnTheSource }),
  ]);
  if (
    !active ||
    !sessionWritePolicyAllows(config, START_SESSION) ||
    isToolDeniedByApprovalPolicy(config.endpoints?.agents?.toolApproval, START_SESSION) ||
    isTemporaryTurn({ config })
  )
    return;
  if (
    !(await db
      .createSessionReader(config.endpoints?.agents?.sessionReadBudgets)
      .canReadAgentSessions(scope))
  )
    return;
  const name = await db.getAgentName(agent, owner.tenantId, scope);
  if (name) return { name, ceiling: config.endpoints?.agents?.sessionRunBudget };
}

/** Recheck the owner, named agent and pinned ceiling before loopback admission. */
export function createSessionStartAuthorization(
  deps: Access,
): (envelope: AgentTriggerEnvelope) => Promise<void> {
  return async (envelope) => {
    if (
      envelope.event.source.id !== SESSION_START_SOURCE ||
      envelope.event.source.type !== 'internal'
    )
      return;
    const { userId: id, tenantId } = envelope.principal;
    const metadata = envelope.mode === 'fire' && envelope.run?.metadata;
    const parsed = z
      .object({
        title: sessionStartTitle,
        agent_name: z.string().min(1),
        sessionCeiling: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
      })
      .safeParse(metadata);
    if (
      tenantId &&
      envelope.mode === 'fire' &&
      envelope.event.type === SESSION_START_EVENT &&
      parsed.success &&
      z.uuid().safeParse(envelope.run?.conversationId).success
    ) {
      const current = await tenantStorage.run({ userId: id, tenantId }, () =>
        target(deps, { id, tenantId }, envelope.target.agentId),
      );
      const pinned = parsed.data.sessionCeiling;
      if (
        current?.name === parsed.data.agent_name &&
        acceptsSessionCeiling(pinned, current.ceiling)
      )
        return;
    }
    throw new AgentTriggerExecutionError('The approved agent is no longer available.', {
      mode: envelope.mode,
      certainty: 'definite',
      retryable: false,
      code: 'SESSION_START_STALE',
    });
  };
}

export async function createSessionStart(
  req: Parameters<typeof import('./send').createSessionSend>[0],
  source: Parameters<typeof import('./send').createSessionSend>[1],
  deps: Deps,
): Promise<SessionSend | undefined> {
  const { user, config } = req;
  const { conversationId, agentId, createdAt } = source;
  const tenantId = user?.tenantId;
  if (
    !source.selected ||
    source.triggered ||
    req.resolvedConversation?.sessionStarted === true ||
    !user?.id ||
    !tenantId ||
    tenantId === '_' ||
    tenantId === SYSTEM_TENANT_ID ||
    createdAt == null ||
    !['jwt', 'openidJwt'].includes(req.authStrategy ?? '') ||
    isTriggered(req) ||
    readScheduled(req) ||
    isTemporaryTurn(req) ||
    !sessionWritePolicyAllows(config, START_SESSION) ||
    deps.moderationEnabled
  )
    return;
  if (req.resolvedConversation !== null && req.resolvedConversation?.sessionStarted === undefined) {
    try {
      const conversation = await deps.read(user.id, conversationId);
      if (
        conversation?.sessionStarted ||
        isTemporaryTurn({ ...req, resolvedConversation: conversation })
      ) {
        return;
      }
    } catch (error) {
      logger.warn(
        '[session start] Could not resolve the source conversation',
        getSafeErrorMetadata(error),
      );
      return;
    }
  }
  const owner = { id: user.id, tenantId };
  const current = async (): Promise<boolean> => {
    if (getTenantId() !== tenantId || getUserId() !== owner.id) return false;
    const job = await deps.jobs.getJobStore().getJob(conversationId);
    return (
      job?.createdAt === createdAt &&
      job.userId === owner.id &&
      job.tenantId === tenantId &&
      job.agent_id === agentId &&
      job.status === 'running' &&
      !job.trigger &&
      !job.sessionMessage
    );
  };
  return {
    name: START_SESSION,
    agentId,
    forRun(approval) {
      const requests = new Map(
        approval?.payload.action_requests
          .filter((req) => req.name === START_SESSION)
          .map((req) => [req.tool_call_id, req]),
      );
      const approved = new Set(
        approval?.decisions
          .filter((d) => d.decision === 'approve' && (d.scope == null || d.scope === 'once'))
          .map((d) => d.tool_call_id),
      );
      const spent = new Set<string>();
      const hook: HookCallback<'PreToolUse'> = async ({
        toolUseId,
        executingAgentId,
        toolInput,
      }) => {
        const deny = (reason: string) => ({ decision: 'deny' as const, reason: refusal(reason) });
        try {
          if (executingAgentId !== agentId || !(await current()))
            return deny('source run is not allowed');
          const saved = requests.get(toolUseId);
          if (saved) {
            if (!approved.has(toolUseId) || !intent.safeParse(saved.arguments).success)
              return deny('one-time approval required');
            return {
              decision: 'ask',
              allowedDecisions: ['approve', 'reject'],
              reason: saved.description,
            };
          }
          const input = schema.strict().safeParse(toolInput);
          if (
            !input.success ||
            input.data.text.trim() !== input.data.text ||
            !input.data.text ||
            input.data.text.includes('\0')
          )
            return deny('invalid title, agent, or first message');
          const recipient = await target(deps, owner, input.data.agent_id);
          if (!recipient) return deny('the chosen agent is unavailable');
          const reason = `Start ${JSON.stringify(input.data.title)} with ${JSON.stringify(recipient.name)} (${input.data.agent_id}): ${JSON.stringify(input.data.text)}`;
          if (
            reason.length > 1024 ||
            /[\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u206f]/u.test(reason)
          )
            return deny('the proposal cannot be displayed in full');
          return {
            decision: 'ask',
            allowedDecisions: ['approve', 'reject'],
            reason,
            updatedInput: { ...input.data, agent_name: recipient.name },
          };
        } catch (error) {
          logger.warn('[session start] Review unavailable', getSafeErrorMetadata(error));
          return deny('could not validate the chosen agent');
        }
      };
      const instance: GenericTool = tool(
        async (input, runtime) => {
          const call: unknown = 'toolCallId' in runtime ? runtime.toolCallId : runtime.toolCall?.id;
          if (typeof call !== 'string' || !approved.has(call) || spent.has(call))
            return refusal('one-time approval required');
          spent.add(call);
          const saved = intent.safeParse(requests.get(call)?.arguments);
          if (
            !saved.success ||
            input.title !== saved.data.title ||
            input.agent_id !== saved.data.agent_id ||
            input.text !== saved.data.text
          )
            return refusal('approved input changed');
          try {
            if (runtime.signal?.aborted || !(await current())) return refusal('source run changed');
            const recipient = await target(deps, owner, input.agent_id);
            if (recipient?.name !== saved.data.agent_name)
              return refusal('agent or access changed since approval');
            if (runtime.signal?.aborted || !(await current())) return refusal('source run changed');
            const key = createHash('sha256')
              .update(JSON.stringify([owner, conversationId, createdAt, call]))
              .digest('hex');
            const id = v5(key, namespace);
            const ceiling = recipient.ceiling;
            const receipt = await deps.enqueue(
              createAgentTriggerEnvelope({
                mode: 'fire',
                requestId: randomUUID(),
                deliveryId: key,
                receivedAt: Date.now(),
                principal: { id: owner.id, tenantId },
                event: {
                  id: key,
                  type: SESSION_START_EVENT,
                  occurredAt: createdAt,
                  source: { type: 'internal', id: SESSION_START_SOURCE },
                },
                target: { agentId: input.agent_id },
                input: input.text,
                run: {
                  conversationId: id,
                  metadata: {
                    title: input.title,
                    agent_name: saved.data.agent_name,
                    ...(ceiling != null && { sessionCeiling: ceiling }),
                  },
                },
              }),
              {
                requiredWorkerCapability:
                  ceiling == null
                    ? AGENT_TRIGGER_WORKER_CAPABILITY_SESSION_START_V1
                    : AGENT_TRIGGER_WORKER_CAPABILITY_SESSION_RUN_BUDGET_V1,
              },
            );
            if (receipt.status === 'dead' || receipt.status === 'cancelled')
              return refusal('the approved delivery has already ended');
            return `queued new session: ${id}`;
          } catch (error) {
            logger.warn('[session start] Delivery unavailable', getSafeErrorMetadata(error));
            return refusal('could not confirm scheduling; do not retry automatically');
          }
        },
        { name: START_SESSION, schema, description },
      );
      return { tool: instance, hook };
    },
  };
}
