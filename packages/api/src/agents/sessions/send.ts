import { z } from 'zod';
import { createHash } from 'node:crypto';
import { tool } from '@librechat/agents/langchain/tools';
import { getTenantId, getUserId, logger, SYSTEM_TENANT_ID } from '@librechat/data-schemas';
import {
  AgentCapabilities,
  defaultAgentCapabilities,
  EModelEndpoint,
  MAX_AGENT_QUEUED_TURN_TEXT_LENGTH,
} from 'librechat-data-provider';
import type { AllMethods, SessionReaderScope } from '@librechat/data-schemas';
import type { GenericTool, HookCallback } from '@librechat/agents';
import type { Agents } from 'librechat-data-provider';
import type { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import type { AgentQueuedTurnHttpDeps } from '../queuedTurnHttp';
import type { SessionSend } from './contract';
import type { ServerRequest } from '~/types';
import { hasModelBoundContentProtection } from '~/middleware/modelBoundContent';
import { handleSteerRequest, getSteerMaxLength } from '../steering/request';
import { isTriggered, readScheduled } from '~/agents/chat/origin';
import { handleAgentQueuedTurnEnqueue } from '../queuedTurnHttp';
import { isTemporaryTurn } from '~/conversations/retention';
import { getSafeErrorMetadata } from '~/utils/errors';
import { isSessionSpendProtected } from './budget';
import { toToolParameters } from '~/tools/schema';
import { SEND_MESSAGE } from './contract';
// Keep the title and full escaped text within the approval card’s description budget.
const previewLimit = 1_024;
const schema = z.object({
  conversation_id: z.uuid(),
  text: z.string().min(1).max(MAX_AGENT_QUEUED_TURN_TEXT_LENGTH),
});
export function getSessionSendCatalogTools(
  included: readonly string[],
  filtered: readonly string[],
): Array<{
  type: 'function';
  function: { name: string; description: string; parameters?: object };
}> {
  if (included.length > 0 ? !included.includes(SEND_MESSAGE) : filtered.includes(SEND_MESSAGE))
    return [];
  return [
    {
      type: 'function',
      function: {
        name: SEND_MESSAGE,
        description: 'Send text to another of your agent chats after one-time approval.',
        parameters: toToolParameters(schema),
      },
    },
  ];
}

const reviewed = schema.extend({
  title: z.string(),
  agent: z.string(),
  document: z.string(),
  revision: z.string().nullable(),
  parent: z.string().nullable(),
  epoch: z.number().int().nonnegative(),
  ceiling: z.number().int().positive().optional(),
  execution: z.string().nullable(),
  mode: z.enum(['steer', 'queue']),
});
type Intent = z.infer<typeof reviewed>;
type Jobs = Pick<
  GenerationJobManagerClass,
  | 'getJob'
  | 'getJobStore'
  | 'getGenerationEpoch'
  | 'steering'
  | 'requestPreempt'
  | 'emitChunkFromAnyReplica'
>;
type Deps = {
  db: Pick<
    AllMethods,
    'createSessionReader' | 'getUserById' | 'getConvo' | 'isAgentTriggerPrincipalActive'
  >;
  jobs: Jobs;
  queue: Pick<AgentQueuedTurnHttpDeps, 'methods' | 'lifecycle'>;
  moderationEnabled?: boolean;
  getConfig: (user: {
    id: string;
    tenantId: string;
    role: string;
    idOnTheSource: string | null;
  }) => Promise<ServerRequest['config']>;
};
type Request = Pick<
  ServerRequest,
  'user' | 'config' | 'body' | 'resolvedConversation' | 'authStrategy'
> & {
  _isAgentTrigger?: boolean;
  _isScheduledFire?: boolean;
};

function sendTool(
  execute: (input: z.infer<typeof schema>, call: string, signal?: AbortSignal) => Promise<string>,
): GenericTool {
  return tool(
    (input, runtime) => {
      const call: unknown = 'toolCallId' in runtime ? runtime.toolCallId : runtime.toolCall?.id;
      return execute(input, typeof call === 'string' ? call : '', runtime.signal);
    },
    {
      name: SEND_MESSAGE,
      schema,
      description:
        'Ask your owner once to send exact text to another of their saved agent conversations. A spend-protected running chat receives a steer; an idle chat receives a queued turn. Do not retry a not-delivered result without your owner’s direction.',
    },
  );
}

const notDelivered = (reason: string) => `not delivered: ${reason}`;

function sameTarget(current: Intent | undefined, intent: Intent): boolean {
  return current != null && JSON.stringify(current) === JSON.stringify(intent);
}

export function sessionWritePolicyAllows(
  config: ServerRequest['config'],
  name: string = SEND_MESSAGE,
): config is NonNullable<ServerRequest['config']> {
  return (
    config != null &&
    (name === SEND_MESSAGE
      ? config.endpoints?.agents?.sessionSend === true
      : config.endpoints?.agents?.sessionStart !== false) &&
    (config.endpoints?.agents?.capabilities ?? defaultAgentCapabilities).includes(
      AgentCapabilities.tools,
    ) &&
    (config.includedTools?.length
      ? config.includedTools.includes(name)
      : !config.filteredTools?.includes(name)) &&
    config.endpoints?.agents?.toolApproval?.enabled !== false &&
    config.config?.outputProtection == null &&
    config.messageFilter?.pii == null &&
    !hasModelBoundContentProtection(config.filters)
  );
}

export function createSessionSend(
  req: Request,
  source: {
    agentId: string;
    conversationId: string;
    createdAt?: number;
    selected: boolean;
    triggered: boolean;
  },
  deps: Deps,
): SessionSend | undefined {
  const { user, config } = req;
  const { agentId, conversationId, createdAt } = source;
  const tenantId = user?.tenantId;
  if (
    !source.selected ||
    source.triggered ||
    req.resolvedConversation?.sessionStarted === true ||
    createdAt == null ||
    !user?.id ||
    !tenantId ||
    tenantId === SYSTEM_TENANT_ID ||
    tenantId === '_' ||
    !['jwt', 'openidJwt'].includes(req.authStrategy ?? '') ||
    isTriggered(req) ||
    readScheduled(req) ||
    isTemporaryTurn(req) ||
    !sessionWritePolicyAllows(config) ||
    deps.moderationEnabled
  )
    return;
  const id = user.id;
  const { db, jobs } = deps;
  const reader = db.createSessionReader(config.endpoints?.agents?.sessionReadBudgets);
  const sourceAllowed = async () => {
    if (getUserId() !== id || getTenantId() !== tenantId) return false;
    const job = await jobs.getJobStore().getJob(conversationId);
    return (
      job?.createdAt === createdAt &&
      job.userId === id &&
      job.tenantId === tenantId &&
      job.agent_id === agentId &&
      job.status === 'running' &&
      !job.trigger &&
      !job.sessionMessage
    );
  };
  const authorize = async (target: string) => {
    const current = await db.getUserById(id, 'role tenantId idOnTheSource');
    if (
      !current?.role ||
      current.tenantId !== tenantId ||
      !(await db.isAgentTriggerPrincipalActive(id))
    )
      return;
    const scope: SessionReaderScope = {
      userId: id,
      tenantId,
      role: current.role,
      idOnTheSource: current.idOnTheSource ?? null,
    };
    const liveConfig = await deps.getConfig({
      id,
      tenantId,
      role: scope.role,
      idOnTheSource: scope.idOnTheSource,
    });
    if (!sessionWritePolicyAllows(liveConfig) || !(await reader.canReadAgentSessions(scope)))
      return;
    const session = await reader.getReadableSession(scope, target);
    if (session) return { ...session, ceiling: liveConfig.endpoints?.agents?.sessionRunBudget };
  };
  const snapshot = async (input: z.infer<typeof schema>): Promise<Intent | undefined> => {
    if (
      input.conversation_id === conversationId ||
      !input.text.trim() ||
      input.text.includes('\0') ||
      input.text !== input.text.trim() ||
      input.text.length > getSteerMaxLength()
    )
      return;
    const target = input.conversation_id;
    const [allowed, record, job, epoch] = await Promise.all([
      authorize(target),
      db.getConvo(id, target, { omitMessages: true }),
      jobs.getJobStore().getJob(target),
      jobs.getGenerationEpoch(target),
    ]);
    if (
      !allowed ||
      !record ||
      record.agent_id !== allowed.agentId ||
      record.tenantId !== tenantId ||
      record.user !== id ||
      record.endpoint !== EModelEndpoint.agents ||
      record.isTemporary ||
      record.subagentThread ||
      (job && (job.userId !== id || job.tenantId !== tenantId || job.createdAt !== epoch))
    )
      return;
    const running = job?.status === 'running';
    if (
      job?.status === 'requires_action' ||
      job?.terminalPersistencePending === true ||
      (running &&
        (!job.providerExecutionId ||
          job.sessionMessageCapable !== true ||
          !isSessionSpendProtected(job) ||
          job.agent_id !== allowed.agentId)) ||
      (!running && !record.lastResponseMessageId)
    )
      return;
    return {
      ...input,
      title: record.title ?? '',
      agent: allowed.agentId,
      document: String(record._id),
      revision: record.messageHistoryRevision ?? null,
      parent: record.lastResponseMessageId ?? null,
      epoch,
      ...(!running && allowed.ceiling != null && { ceiling: allowed.ceiling }),
      execution: running ? (job.providerExecutionId ?? null) : null,
      mode: running ? 'steer' : 'queue',
    };
  };
  return {
    agentId,
    forRun(approval) {
      const spent = new Set<string>();
      const requests = new Map(
        approval?.payload.action_requests
          .filter(({ name }) => name === SEND_MESSAGE)
          .map((request) => [request.tool_call_id, request]),
      );
      const approved = new Set(
        approval?.decisions
          .filter(
            ({ decision, scope }) => decision === 'approve' && (scope == null || scope === 'once'),
          )
          .map(({ tool_call_id }) => tool_call_id),
      );
      const hook: HookCallback<'PreToolUse'> = async ({
        executingAgentId,
        toolUseId,
        toolInput,
      }) => {
        const deny = (reason: string) => ({
          decision: 'deny' as const,
          reason: notDelivered(reason),
        });
        try {
          if (executingAgentId !== agentId || !(await sourceAllowed()))
            return deny('session action is not allowed for this run');
          const saved = requests.get(toolUseId);
          const input = schema.strict().safeParse(toolInput);
          const intent = saved ? reviewed.safeParse(saved.arguments) : undefined;
          if (saved && (!intent?.success || !approved.has(toolUseId)))
            return deny('one-time approval required');
          if (!saved && !input.success) return deny('invalid conversation or text');
          let target: Intent | undefined;
          if (intent?.success) target = intent.data;
          else if (input.success) target = await snapshot(input.data);
          if (!target) return deny('target conversation is unavailable or unsupported');
          const description = `Send to ${JSON.stringify(target.title || target.conversation_id)}: ${JSON.stringify(target.text)}`;
          if (
            description.length > previewLimit ||
            /[\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u206f]/u.test(description)
          ) {
            return deny('title and text cannot be shown in full for approval');
          }
          return {
            decision: 'ask',
            allowedDecisions: ['approve', 'reject'],
            reason: saved?.description ?? description,
            ...(!saved && { updatedInput: target }),
          };
        } catch (error) {
          logger.warn('[session send] Review unavailable', getSafeErrorMetadata(error));
          return deny('could not validate the target');
        }
      };
      return {
        hook,
        tool: sendTool(async (input, call, signal) => {
          const saved = reviewed.safeParse(requests.get(call)?.arguments);
          if (!saved.success || !approved.has(call) || spent.has(call))
            return notDelivered('one-time approval required');
          spent.add(call);
          const intent = saved.data;
          if (intent.conversation_id !== input.conversation_id || intent.text !== input.text)
            return notDelivered('approved input changed');
          try {
            if (signal?.aborted || !(await sourceAllowed()))
              return notDelivered('source run changed or cannot send session messages');
            const current = await snapshot(input);
            if (!sameTarget(current, intent))
              return notDelivered('target, access, or generation changed since approval');
            const receipt = `session-send_${createHash('sha256')
              .update(JSON.stringify([id, tenantId, conversationId, createdAt, call]))
              .digest('hex')}`;
            const checkAgentAccess = async (run: { agentId?: string; endpoint?: string }) =>
              run.agentId === intent.agent &&
              run.endpoint === EModelEndpoint.agents &&
              !signal?.aborted &&
              (await sourceAllowed()) &&
              sameTarget(await snapshot(input), intent);
            const actor = { id, tenantId };
            if (intent.mode === 'steer' && !intent.execution)
              return notDelivered('approved generation is missing');
            const result =
              intent.mode === 'steer'
                ? await handleSteerRequest(
                    actor,
                    {
                      conversationId: intent.conversation_id,
                      text: intent.text,
                      clientSteerId: receipt,
                      generationCreatedAt: intent.epoch,
                    },
                    {
                      jobs,
                      signal,
                      checkAgentAccess,
                      requireIdempotentDelivery: true,
                      sessionExecutionId: intent.execution ?? undefined,
                    },
                  )
                : await handleAgentQueuedTurnEnqueue(
                    actor,
                    {
                      conversationId: intent.conversation_id,
                      text: intent.text,
                      clientRequestId: receipt,
                      parentMessageId: intent.parent,
                      expectedPredecessorCreatedAt: intent.epoch,
                    },
                    {
                      ...deps.queue,
                      protocolVersion: 2,
                      sessionTarget: {
                        document: intent.document,
                        revision: intent.revision,
                        ceiling: intent.ceiling,
                      },
                      checkAgentAccess,
                      isPrincipalActive: db.isAgentTriggerPrincipalActive,
                    },
                  );
            if (result.status === 200 || result.status === 202)
              return intent.mode === 'steer' ? 'accepted as a steer' : 'queued as the next turn';
            if (result.body.code === 'QUEUED_TURN_SCHEDULING_PENDING')
              return 'queued; wake-up pending. Do not resend.';
            return notDelivered(
              `target refused the message (${String(result.body.code ?? 'unavailable')})`,
            );
          } catch (error) {
            logger.warn('[session send] Delivery unavailable', getSafeErrorMetadata(error));
            return 'delivery could not be confirmed; do not resend automatically';
          }
        }),
      };
    },
  };
}

export function sessionSendApprovalEvidence(
  payload: Agents.ToolApprovalInterruptPayload | { type: string },
  decisions?: readonly Agents.ToolApprovalResolution[],
): Parameters<SessionSend['forRun']>[0] {
  if (payload.type !== 'tool_approval' || !('action_requests' in payload) || !decisions) return;
  return { payload, decisions };
}
