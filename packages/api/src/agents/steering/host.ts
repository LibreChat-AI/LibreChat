import { z } from 'zod';
import type { Request, Response } from 'express';
import type { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import type { BoundedSteerHost } from './turn';
import type { ServerRequest } from '~/types';
import { hasModelBoundContentProtection } from '~/middleware/modelBoundContent';
import { sameExecution, readLiveSteerTarget } from './live';
import { createBoundedSteerTransport } from './transport';
import { readLiveSteerAccess } from './owner';
import { getSteerMaxLength } from './request';

const target = z.object({
  conversationId: z.string().min(1).max(256),
  generationCreatedAt: z.number().int().nonnegative().safe(),
});
const submission = target
  .extend({
    context: z.literal('fresh_text'),
    text: z.string(),
    maxSpendMicrousd: z.number().int().positive().safe(),
  })
  .strict();

type Window = Parameters<BoundedSteerHost['decide']>[0];
type Decision = NonNullable<Awaited<ReturnType<BoundedSteerHost['decide']>>>;
type RequestContext = Pick<Request, 'headers'> & Pick<ServerRequest, 'config' | 'user'>;
type Jobs = Pick<
  GenerationJobManagerClass,
  'readLiveSteerExecution' | 'liveSteerAttachment' | 'getJobStore'
>;

export function createBoundedSteerHttp({
  db,
  jobs,
  pricing,
  createTransport = createBoundedSteerTransport,
}: Pick<BoundedSteerHost, 'db' | 'pricing'> & {
  jobs: Jobs;
  createTransport?: typeof createBoundedSteerTransport;
}): {
  select: (req: RequestContext) => BoundedSteerHost | undefined;
  review: (req: ServerRequest, res: Response) => Promise<void>;
  submit: (req: ServerRequest, res: Response) => Promise<void>;
} {
  const active = new Map<
    string,
    Window & { finish: (decision: Decision) => void; busy: boolean; attachment: AbortSignal }
  >();
  const settings = (req: Pick<ServerRequest, 'config'>) => {
    const config = req.config;
    if (
      config?.config?.outputProtection != null ||
      config?.messageFilter?.pii != null ||
      hasModelBoundContentProtection(config?.filters)
    )
      return;
    return config?.endpoints?.agents?.boundedSteering;
  };
  const select = (req: RequestContext): BoundedSteerHost | undefined => {
    const config = settings(req);
    const limits = config?.limits;
    if (
      config?.enabled !== true ||
      !limits ||
      limits.initialMicrousd >= limits.runMicrousd ||
      req.headers['x-librechat-bounded-steer'] !== 'fresh_text' ||
      !req.user?.tenantId
    )
      return;
    return {
      db,
      pricing,
      limits,
      decisionMs: config.decisionMs,
      transport: createTransport({}),
      async decide(window) {
        const { execution, signal } = window;
        const id = execution.conversationId;
        const attachment = jobs.liveSteerAttachment(execution);
        if (attachment == null || attachment.aborted || signal.aborted) return;
        return new Promise<Decision | undefined>((resolve) => {
          const close = () => finish();
          const finish = (decision?: Decision) => {
            if (active.get(id) === entry) active.delete(id);
            signal.removeEventListener('abort', close);
            attachment.removeEventListener('abort', close);
            resolve(decision);
          };
          const entry = { ...window, attachment, busy: false, finish };
          active.set(id, entry);
          signal.addEventListener('abort', close, { once: true });
          attachment.addEventListener('abort', close, { once: true });
        });
      },
    };
  };
  const find = (req: ServerRequest, binding: z.infer<typeof target>) => {
    if (settings(req)?.enabled !== true) return;
    const entry = active.get(binding.conversationId);
    const live = jobs.readLiveSteerExecution(binding.conversationId);
    if (
      !entry ||
      !live ||
      entry.signal.aborted ||
      live.signal.aborted ||
      live.createdAt !== binding.generationCreatedAt ||
      !sameExecution(live, entry.execution) ||
      live.signal !== entry.execution.signal ||
      req.user?.id !== live.userId ||
      req.user?.tenantId !== live.tenantId
    )
      return;
    const attachment = entry.attachment;
    if (jobs.liveSteerAttachment(entry.execution) !== attachment) return;
    if (!attachment || attachment.aborted) return;
    return { entry, attachment, actor: { id: live.userId, tenantId: live.tenantId } };
  };
  const unavailable = (res: Response) => {
    res.status(404).json({ code: 'BOUNDED_STEER_UNAVAILABLE' });
  };
  return {
    select,
    async review(req, res) {
      res.set('Cache-Control', 'no-store');
      const createdAt = req.query.generationCreatedAt;
      const binding = target.safeParse({
        conversationId: req.query.conversationId,
        generationCreatedAt:
          typeof createdAt === 'string' && /^\d+$/.test(createdAt) ? Number(createdAt) : null,
      });
      const found = binding.success && find(req, binding.data);
      if (!found) return unavailable(res);
      try {
        const access = await readLiveSteerAccess(db, found.actor, found.entry.execution.agentId);
        if (!access?.allowed) return unavailable(res);
        const current = await readLiveSteerTarget(jobs.getJobStore(), found.entry.execution);
        if (!current.ok || !binding.success || find(req, binding.data)?.entry !== found.entry)
          return unavailable(res);
        res.json({ context: 'fresh_text', answer: found.entry.answer });
      } catch {
        res.status(503).json({ code: 'BOUNDED_STEER_UNAVAILABLE' });
      }
    },
    async submit(req, res) {
      res.set('Cache-Control', 'no-store');
      if (settings(req)?.enabled !== true) return unavailable(res);
      const input = submission.safeParse(req.body);
      if (!input.success) {
        res.status(400).json({ code: 'INVALID_BOUNDED_STEER' });
        return;
      }
      const { maxSpendMicrousd } = input.data;
      const text = input.data.text.replace(/\0/g, '').trim();
      if (!text || text.length > getSteerMaxLength()) {
        res.status(400).json({ code: 'INVALID_BOUNDED_STEER' });
        return;
      }
      const found = find(req, input.data);
      if (!found) return unavailable(res);
      const { actor, entry, attachment } = found;
      if (entry.busy) {
        res.status(409).json({ code: 'BOUNDED_STEER_ALREADY_SUBMITTED' });
        return;
      }
      entry.busy = true;
      try {
        const approval = await entry.approve(actor, text, maxSpendMicrousd, Date.now() + 30_000);
        if (!approval.ok || find(req, input.data)?.entry !== entry || res.destroyed)
          return unavailable(res);
        entry.finish({ actor, text, approvalId: approval.approvalId, signal: attachment });
        res.status(202).json({ status: 'accepted', context: 'fresh_text' });
      } catch {
        res.status(503).json({ code: 'BOUNDED_STEER_UNAVAILABLE' });
      } finally {
        entry.busy = false;
      }
    },
  };
}
