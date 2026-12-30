import { z } from 'zod';
import { json, Router } from 'express';
import { logger } from '@librechat/data-schemas';
import type { RequestHandler, Response } from 'express';
import type { AgentTriggerProducer, AgentTriggerService } from '../triggers/service';
import type { RunAutomationDependencies } from './automation';
import type { RunViolationDependencies } from './violation';
import type { RunApprovalDependencies } from './approvals';
import type { RunQuestionDependencies } from './question';
import type { RunBindingDependencies } from './binding';
import type { RunServerDependencies } from './servers';
import type { RunAnswerDependencies } from './answer';
import type { RunSignInDependencies } from './signin';
import type { RunSecretDependencies } from './secret';
import type { RunChargeDependencies } from './charge';
import type { RunFindDependencies } from './find';
import type { RunHostSettings } from './settings';
import type { RunOwnDependencies } from './own';
import { AgentTriggerServiceUnavailableError } from '../triggers/service';
import { parseAgentTriggerEnvelope } from '../triggers/envelope';
import { createRunAnswers, RunRefusal } from './question';
import { getSafeErrorMetadata } from '~/utils/errors';
import { addRunAutomationCall } from './automation';
import { addRunViolationCalls } from './violation';
import { addRunApprovalCalls } from './approvals';
import { requireServiceToken } from './intake';
import { createTicketLedger } from './ledger';
import { addRunServerCalls } from './servers';
import { addRunBindingCall } from './binding';
import { getRecoveryTicket } from './context';
import { addRunSignInCalls } from './signin';
import { addRunSecretCalls } from './secret';
import { addRunChargeCalls } from './charge';
import { addRunAnswerCall } from './answer';
import { addRunFindCall } from './find';
import { addRunOwnCall } from './own';

/** Where the web process takes work from a run that executes elsewhere. */
export const RUN_QUEUE_PATHS = {
  queue: '/api/agents/host/queue',
  wake: '/api/agents/host/wake',
} as const;

const optionsSchema = z
  .object({
    orderingKey: z.string().optional(),
    availableAt: z.coerce.date().optional(),
    coalesce: z.object({ key: z.string() }).optional(),
    window: z.object({ key: z.string(), ms: z.number() }).optional(),
    requiredWorkerCapability: z.string().optional(),
    producerLeaseUntil: z.coerce.date().optional(),
  })
  .strict();

const queueSchema = z.object({
  ticket: z.string(),
  envelope: z.unknown(),
  options: optionsSchema.optional(),
});

const wakeSchema = z.union([
  z.object({
    user: z.string().min(1),
    conversationId: z.string().min(1),
    taskIds: z.array(z.string()).optional(),
    settled: z.boolean().optional(),
  }),
  z.object({ deliveryKeys: z.array(z.string().min(1)).min(1) }),
  z.object({ placeOf: z.string().min(1), open: z.boolean().optional() }),
]);

const receiptSchema = z.object({
  id: z.string(),
  deliveryKey: z.string(),
  status: z.enum([
    'staging',
    'capability_staging',
    'joining',
    'pending',
    'capability_pending',
    'leased',
    'capability_leased',
    'succeeded',
    'capability_dead',
    'dead',
  ]),
  availableAt: z.coerce.date(),
  replayed: z.boolean(),
});

/**
 * Sends a run's follow-up work to the web process, the only one that creates it. Without a
 * ticket there is no run it could belong to, so it is refused here already.
 */
export function createRunQueueClient({
  web,
  queueTimeoutMs,
}: Pick<RunHostSettings, 'web' | 'queueTimeoutMs'>): AgentTriggerProducer {
  const send = (path: string, body: unknown) =>
    fetch(new URL(path, web.url), {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${web.token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(queueTimeoutMs),
    });

  return {
    enqueue: async (envelope, options) => {
      const ticket = getRecoveryTicket();
      if (!ticket) throw new Error('Only a run can queue work from this process');
      const response = await send(RUN_QUEUE_PATHS.queue, { ticket, envelope, options });
      if (response.ok) return receiptSchema.parse(await response.json());
      await response.body?.cancel();
      if (response.status === 503) {
        throw new AgentTriggerServiceUnavailableError('The web process cannot queue work now');
      }
      throw new Error(`The web process refused to queue work (${response.status})`);
    },
    wake: async (input) => {
      const response = await send(RUN_QUEUE_PATHS.wake, input);
      await response.body?.cancel();
      if (!response.ok) throw new Error(`The web process refused a wake-up (${response.status})`);
    },
  };
}

export interface RunQueueRouterDependencies {
  /** Undefined while runs execute in this process; read again until it is set. */
  settings: () => RunHostSettings | undefined;
  service: Pick<AgentTriggerService, 'enqueue' | 'expediteCompletionWakeups' | 'fillPlace'>;
  signingSecret: () => string;
  /** Answers what runs ask about their user: tokens, and what only this process opens or signs. */
  signIn?: Omit<RunQuestionDependencies & RunSignInDependencies, 'signingSecret' | 'tickets'>;
  secrets?: RunSecretDependencies;
  approvals?: RunApprovalDependencies;
  owners?: RunOwnDependencies;
  bindings?: RunBindingDependencies;
  servers?: Omit<RunServerDependencies, keyof RunSignInDependencies>;
  events?: RunAnswerDependencies & RunFindDependencies;
  /** Executes the calls of the tools for schedules and subscriptions. */
  automations?: RunAutomationDependencies;
  /** Counts violations and bans for them. */
  violations?: RunViolationDependencies;
  /** Writes what runs cost. */
  charges?: RunChargeDependencies;
  tickets?: RunQuestionDependencies['tickets'] & RunSignInDependencies['tickets'];
}

/**
 * The web side of what a run asks for. Work is queued for the run's own user and nobody else, whatever
 * the envelope says. A wake-up only makes work that is already queued due at once.
 *
 * Mounted before the app's request sanitizer, which would drop keys from the work a run queues,
 * so the token is checked before a body is read.
 */
export function createRunQueueRouter({
  settings,
  service,
  signingSecret,
  signIn,
  secrets,
  approvals,
  owners,
  bindings,
  servers,
  events,
  automations,
  charges,
  violations,
  tickets = createTicketLedger(),
}: RunQueueRouterDependencies): Router {
  const refuse = (res: Response, status: number, code: string): void => {
    res.status(status).json({ error: { code } });
  };

  let authenticate: RequestHandler | undefined;
  let graceMs = 0;
  let timeoutMs = 0;
  const router = Router();
  router.use((req, res, next) => {
    const current = authenticate ? undefined : settings();
    if (current) {
      authenticate = requireServiceToken(current.tokens);
      graceMs = current.ticketGraceMs;
      timeoutMs = current.queueTimeoutMs;
    }
    if (!authenticate) return refuse(res, 404, 'not_found');
    authenticate(req, res, next);
  });
  router.use(json({ limit: '4mb' }));

  const questions =
    signIn && createRunAnswers(() => graceMs, { ...signIn, signingSecret, tickets });
  router.post('/queue', async (req, res) => {
    if (!questions) return refuse(res, 404, 'not_found');
    const parsed = queueSchema.safeParse(req.body);
    if (!parsed.success) return refuse(res, 400, 'invalid_run_work');
    const { envelope, options } = parsed.data;
    try {
      // Detached actions can finish after the parent run's grace period.
      const { run } = await questions.admitQueue(parsed.data);
      const { principal } = parseAgentTriggerEnvelope(envelope);
      if (principal.userId !== run.userId || principal.tenantId !== run.tenantId) {
        return refuse(res, 403, 'invalid_run_ticket');
      }
      res.json(await service.enqueue(envelope, options));
    } catch (error) {
      if (error instanceof RunRefusal) return refuse(res, 403, error.code);
      logger.error('[agent host] Work of a run was not queued', getSafeErrorMetadata(error));
      if (error instanceof TypeError) return refuse(res, 400, 'invalid_run_work');
      const unavailable = error instanceof AgentTriggerServiceUnavailableError;
      refuse(res, unavailable ? 503 : 500, 'run_work_not_queued');
    }
  });

  router.post('/wake', (req, res) => {
    const parsed = wakeSchema.safeParse(req.body);
    if (!parsed.success) return refuse(res, 400, 'invalid_run_work');
    if ('placeOf' in parsed.data) service.fillPlace(parsed.data);
    else service.expediteCompletionWakeups(parsed.data);
    res.status(204).end();
  });
  if (charges) addRunChargeCalls(router, signingSecret, () => timeoutMs, charges);
  if (signIn && questions) {
    const { answer } = questions;
    addRunSignInCalls(router, answer, { ...signIn, tickets });
    if (secrets) addRunSecretCalls(router, answer, secrets);
    if (approvals) addRunApprovalCalls(router, answer, approvals);
    if (owners) addRunOwnCall(router, answer, owners);
    if (bindings) addRunBindingCall(router, answer, bindings);
    if (events) {
      addRunAnswerCall(router, answer, events);
      addRunFindCall(router, answer, events);
    }
    if (automations) addRunAutomationCall(router, answer, automations);
    if (servers) addRunServerCalls(router, answer, { ...signIn, ...servers, tickets });
    if (violations) addRunViolationCalls(router, answer, violations);
  }
  return router;
}
