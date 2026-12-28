import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { getTenantId, getUserId, SYSTEM_TENANT_ID } from '@librechat/data-schemas';
import {
  EModelEndpoint,
  isEphemeralAgentId,
  messageFilterPiiSchema,
  PermissionBits,
  Permissions,
  PermissionTypes,
  ResourceType,
} from 'librechat-data-provider';
import type { AppConfig, HandoffScope, HandoffStore, IRole } from '@librechat/data-schemas';
import type { Request, RequestHandler } from 'express';
import type { SerializableJobData } from '~/stream/interfaces/IJobStore';
import type { ConfirmedHandoff, HandoffAdmission } from './handoff';
import type { createNativeFork } from './fork';
import type { GenerationJob } from '~/types';
import { createSessionHandoff, recoverHandoffReceipt } from './handoff';
import { isScheduleFireRequest } from '~/schedules/trigger';
import { getSafeErrorMetadata } from '~/utils/errors';
import { isTriggerTurn } from '~/crypto/jwt';

const uuid = z.string().uuid();
const input = z
  .string()
  .max(64 * 1024)
  .refine((value) => value.trim().length > 0);
const proposal = z
  .object({
    conversationId: uuid,
    anchor: uuid,
    lineage: z.array(uuid).min(1).max(64),
    targetAgent: z
      .string()
      .min(1)
      .max(256)
      .refine((id) => !isEphemeralAgentId(id)),
    input,
  })
  .strict()
  .refine(
    ({ anchor, lineage }) =>
      lineage[lineage.length - 1] === anchor && new Set(lineage).size === lineage.length,
  );
const confirmation = z.object({ id: uuid, input }).strict();
const ttl = 5 * 60_000;

type NativeFork = ReturnType<typeof createNativeFork>;
type Identity = {
  role?: string;
  idOnTheSource?: string | null;
  tenantId?: string | null;
  agentTriggerDeletionStartedAt?: Date | null;
};
type HandoffRequest = Request & { user?: Identity & { id?: string }; config?: AppConfig };

const confirmations = new WeakMap<object, ConfirmedHandoff>();

export function readConfirmedHandoff(req: object): ConfirmedHandoff | undefined {
  return confirmations.get(req);
}

/** Puts back what `confirm` established in the process that took the request. */
export function restoreConfirmedHandoff(req: object, confirmed: ConfirmedHandoff): void {
  confirmations.set(req, confirmed);
}

interface Ports {
  getAppConfig(options: { baseOnly: true }): Promise<AppConfig>;
  loadStore(): Promise<HandoffStore>;
  getUserById(id: string, fields: string): Promise<Identity | null>;
  getRole(role: string): Promise<IRole | null>;
  getConvo(
    user: string,
    id: string,
    options: { omitMessages: true },
  ): Promise<{ user?: string; tenantId?: string | null; expiredAt?: Date | null } | null>;
  getAgent(query: {
    id: string;
  }): Promise<{ id: string; _id?: { toString(): string }; tenantId?: string | null } | null>;
  checkPermission(input: {
    userId: string;
    role: string;
    resourceType: ResourceType;
    resourceId: string;
    requiredPermission: number;
  }): Promise<boolean>;
  fork: NativeFork['forkConversationWithAnchor'];
  readTranscript: NativeFork['readForkTranscript'];
  start(
    req: Request,
    res: Parameters<RequestHandler>[1],
    next: Parameters<RequestHandler>[2],
    admission: HandoffAdmission,
  ): Promise<void>;
  logger: { error(message: string, metadata: object): void };
}

interface Handlers {
  enabled: RequestHandler;
  propose: RequestHandler;
  parseConfirmation: RequestHandler;
  confirm: RequestHandler;
  receipt: RequestHandler;
  start: RequestHandler;
}

function owner(req: HandoffRequest): HandoffScope | null {
  const user = req.user;
  if (!user?.id || isTriggerTurn(req) || isScheduleFireRequest(req)) return null;
  const tenantId = user.tenantId ?? undefined;
  if (tenantId === SYSTEM_TENANT_ID || getTenantId() !== tenantId || getUserId() !== user.id) {
    return null;
  }
  return { userId: user.id, tenantId };
}

/**
 * A handoff starts an agent turn on copied history. Enforced model specs allow no other agent,
 * and tool output protection admits only a new chat, so neither can accept that turn. Checked
 * before the proposal is spent and the chat copied, which the admission check comes after.
 */
function refusesHandoffTurn(config?: AppConfig): boolean {
  return config?.modelSpecs?.enforce === true || config?.config?.outputProtection?.toolText != null;
}

export function resolveHandoffCapability(config: AppConfig): { sessionHandoff?: true } {
  return config.config?.sessionHandoff === true && !refusesHandoffTurn(config)
    ? { sessionHandoff: true }
    : {};
}

export function createHandoffStoreLoader(load: Ports['loadStore']): Ports['loadStore'] {
  let store: Promise<HandoffStore> | undefined;
  return () =>
    (store ??= load().catch((error) => {
      store = undefined;
      throw error;
    }));
}

export function createHandoffResumeObserver(
  load: Ports['loadStore'],
  logger: Ports['logger'],
): (
  req: HandoffRequest,
  job: GenerationJob,
  live: Pick<SerializableJobData, 'handoffReceiptId'>,
  conversationId: string,
  agentId?: string,
) => ReturnType<typeof recoverHandoffReceipt> {
  return (req, job, live, conversationId, agentId) => {
    if (
      !live.handoffReceiptId ||
      req.config?.config?.sessionHandoff !== true ||
      req.config.modelSpecs?.enforce
    )
      return;
    const scope = owner(req);
    // The initial pause snapshot can predate the persistence barrier release.
    if (scope != null)
      return recoverHandoffReceipt(
        scope,
        job,
        live.handoffReceiptId,
        conversationId,
        agentId,
        load,
        logger,
      );
  };
}

export function createHandoffHandlers(deps: Ports): Handlers {
  const submissions = new WeakMap<Request, z.infer<typeof confirmation>>();
  const load = createHandoffStoreLoader(deps.loadStore);
  function safe(handler: RequestHandler): RequestHandler {
    return async (req, res, next) => {
      try {
        await handler(req, res, next);
      } catch (error) {
        deps.logger.error('Session handoff request failed', getSafeErrorMetadata(error));
        if (res.headersSent) return next(error);
        res.status(503).json({ code: 'HANDOFF_UNAVAILABLE' });
      }
    };
  }
  async function authorize(
    req: HandoffRequest,
    scope: HandoffScope,
    conversationId: string,
    targetAgent: string,
  ) {
    if (isEphemeralAgentId(targetAgent)) return false;
    const [user, source, agent] = await Promise.all([
      deps.getUserById(scope.userId, 'role tenantId idOnTheSource +agentTriggerDeletionStartedAt'),
      deps.getConvo(scope.userId, conversationId, { omitMessages: true }),
      deps.getAgent({ id: targetAgent }),
    ]);
    if (
      !user?.role ||
      user.role !== req.user?.role ||
      (user.idOnTheSource ?? null) !== (req.user?.idOnTheSource ?? null) ||
      user.agentTriggerDeletionStartedAt != null ||
      (user.tenantId ?? undefined) !== scope.tenantId ||
      source?.user !== scope.userId ||
      (source.tenantId ?? undefined) !== scope.tenantId ||
      (source.expiredAt != null && !(new Date(source.expiredAt).getTime() > Date.now())) ||
      agent?.id !== targetAgent ||
      (agent.tenantId ?? undefined) !== scope.tenantId ||
      !agent._id
    )
      return false;
    const [role, allowed] = await Promise.all([
      deps.getRole(user.role),
      deps.checkPermission({
        userId: scope.userId,
        role: user.role,
        resourceType: ResourceType.AGENT,
        resourceId: agent._id.toString(),
        requiredPermission: PermissionBits.VIEW,
      }),
    ]);
    return allowed && role?.permissions?.[PermissionTypes.AGENTS]?.[Permissions.USE] === true;
  }
  async function handoff(req: HandoffRequest) {
    return createSessionHandoff({
      store: await load(),
      authorize: async (scope, { selection, targetAgent }) => {
        if (!(await authorize(req, scope, selection.conversationId, targetAgent))) return false;
        const legacy = req.config?.messageFilter?.pii;
        const { retentionMode, generalChatRetention, temporaryChatRetention } =
          req.config?.interfaceConfig ?? {};
        return {
          filters: req.config?.filters,
          legacyPii: legacy == null ? undefined : messageFilterPiiSchema.parse(legacy),
          interfaceConfig: { retentionMode, generalChatRetention, temporaryChatRetention },
        };
      },
      fork: deps.fork,
      logger: deps.logger,
      receiptDays: req.config?.config?.sessionHandoffReceiptDays,
    });
  }
  const denied = { code: 'HANDOFF_DENIED' };
  const invalid = { code: 'HANDOFF_INVALID' };
  const pending = { code: 'HANDOFF_UNCONFIRMED' };
  return {
    enabled: safe(async (_req, res, next) => {
      const config = await deps.getAppConfig({ baseOnly: true });
      if (config.config?.sessionHandoff !== true) {
        res.sendStatus(404);
        return;
      }
      res.set('Cache-Control', 'no-store');
      next();
    }),
    propose: safe(async (req: HandoffRequest, res) => {
      const scope = owner(req);
      if (!scope) {
        res.status(403).json(denied);
        return;
      }
      const parsed = proposal.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json(invalid);
        return;
      }
      const { conversationId, anchor, lineage, targetAgent, input } = parsed.data;
      if (
        refusesHandoffTurn(req.config) ||
        !(await authorize(req, scope, conversationId, targetAgent))
      ) {
        res.status(403).json(denied);
        return;
      }
      const transcript = await deps.readTranscript({
        requestUserId: scope.userId,
        originalConvoId: conversationId,
        targetMessageId: anchor,
        expectedLineage: lineage,
        sourceTenantId: scope.tenantId,
      });
      if (!transcript) {
        res.status(403).json(denied);
        return;
      }
      const expiresAt = new Date(Date.now() + ttl);
      const { id } = await (
        await handoff(req)
      ).issue(scope, {
        selection: { conversationId, anchor, lineage, transcript: transcript.digest },
        targetAgent,
        input,
        expiresAt,
      });
      res.json({ id, messages: transcript.messages });
    }),
    parseConfirmation(req: HandoffRequest, res, next) {
      if (!owner(req) || refusesHandoffTurn(req.config)) {
        res.status(403).json(denied);
        return;
      }
      const parsed = confirmation.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json(invalid);
        return;
      }
      submissions.set(req, parsed.data);
      req.body = { text: parsed.data.input, clientRequestId: parsed.data.id };
      next();
    },
    confirm: safe(async (req: HandoffRequest, res, next) => {
      const scope = owner(req);
      const submission = submissions.get(req);
      submissions.delete(req);
      const text = req.body?.text;
      if (!scope || !submission || typeof text !== 'string') {
        res.status(403).json(denied);
        return;
      }
      const { id, input } = submission;
      const result = await (await handoff(req)).prepare(scope, id, input, text);
      if (result.status === 'denied') {
        res.status(403).json(result.freshProposal ? { ...denied, freshProposal: true } : denied);
        return;
      }
      if (result.status !== 'copied') {
        res.status(409).json(pending);
        return;
      }
      const { fact, confirmed, targetAgent } = result;
      if (!confirmed) {
        res.json({ copied: fact.conversationId });
        return;
      }
      req.body = {
        endpoint: EModelEndpoint.agents,
        agent_id: targetAgent,
        conversationId: fact.conversationId,
        parentMessageId: fact.anchor.messageId,
        clientRequestId: id,
        messageId: randomUUID(),
        text,
      };
      confirmations.set(req, confirmed);
      next();
    }),
    receipt: safe(async (req: HandoffRequest, res) => {
      const scope = owner(req);
      const parsed = uuid.safeParse(req.params.id);
      if (!scope) {
        res.status(403).json(denied);
        return;
      }
      if (!parsed.success) {
        res.status(400).json(invalid);
        return;
      }
      const row = await (await load()).read(scope, parsed.data);
      if (
        !row ||
        !(await authorize(req, scope, row.intent.selection.conversationId, row.intent.targetAgent))
      ) {
        res.status(403).json(denied);
        return;
      }
      if (!row.fact) {
        res.json({ status: 'pending' });
        return;
      }
      res.json({
        status: row.admission?.status === 'settled' ? 'settled' : 'copied',
        conversationId: row.fact.conversationId,
      });
    }),
    start: safe(async (req: HandoffRequest, res, next) => {
      const scope = owner(req);
      const confirmed = confirmations.get(req);
      confirmations.delete(req);
      if (!scope || !confirmed) {
        res.status(409).json(pending);
        return;
      }
      await deps.start(req, res, next, (await handoff(req)).admit(scope, confirmed));
    }),
  };
}
