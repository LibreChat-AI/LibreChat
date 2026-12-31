import { performance } from 'node:perf_hooks';
import {
  logger,
  runAsSystem,
  tenantStorage,
  createChatExpirationDate,
  createFallbackRetentionDate,
} from '@librechat/data-schemas';
import type {
  IUser,
  AppConfig,
  ResponseOwner,
  ResponseStorage,
  StoredResponseRecord,
  ConversationMethods,
  AgentKeyRunMethods,
} from '@librechat/data-schemas';
import type { ResponseReviewView } from 'librechat-data-provider';
import type { Request, RequestHandler, Response } from 'express';
import type {
  BackgroundResponseWorkerAdmission,
  BackgroundResponseWorkerAuthDependencies,
  BackgroundResponseWorkerDependencies,
} from './worker';
import type { BackgroundResponseQueue, BackgroundResponseQueueDependencies } from './queue';
import type { ResponseDecisionDependencies, ResponseDecisionSubmission } from './decision';
import type { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import type { BackgroundResponseAuthorityDependencies } from './authority';
import type { BackgroundResponseTransportDependencies } from './transport';
import type { OwnerTextFactory } from '~/protection/private/owner';
import type { AgentTriggerService } from '../triggers/service';
import type { BackgroundResponseResult } from './background';
import type { AgentRunConcurrency } from '../limits/runs';
import type { GetAppConfigOptions } from '~/app/service';
import type { cancelPausedA2ATasks } from '../a2a/run';
import type { ProcessPresence } from '../presence';
import type { ServerRequest } from '~/types/http';
import type { AgentRunBalance } from '../balance';
import type { BoundAddress } from '~/app/origin';
import {
  createBackgroundResponseWorkerAdmission,
  createBackgroundResponseWorkerAuth,
  getBackgroundResponseWorkerRecord,
} from './worker';
import {
  createResponseCompletion,
  createResponseExecutionRelease,
  createResponseExecutionConfirmation,
} from './completion';
import { createBackgroundResponseTransport, createResponseResumeTransport } from './transport';
import { resolveImportRetentionFields, isTemporaryRecord } from '~/conversations/retention';
import { createBackgroundResponseQueue, createResponseResumeQueue } from './queue';
import { createBackgroundResponseHttpHandlers, publicResponse } from './http';
import { createBackgroundResponseAuthorityResolver } from './authority';
import { createResponseRetirement, RUN_LOST } from './retirement';
import { isContentFilterError } from '~/middleware/contentFilter';
import { storedToolContinuationReference } from './continuation';
import { createBackgroundResponseService } from './background';
import { responseTenantId, isResponseTenantId } from './scope';
import { createResponseDecisionSubmission } from './decision';
import { resolveResponseContinuation } from './persistence';
import { unsupportedResponsesOutput } from './admission';
import { cleanupResponseCheckpoint } from './checkpoint';
import { createResponseDispatchOutbox } from './outbox';
import { getSafeErrorMetadata } from '~/utils/errors';
import { getLimitedKeyId } from '~/apiKeys/chats';
import { createResponseRefusal } from './refusal';
import { createResponseReview } from './review';
import { isTriggered } from '../chat/origin';
import { REVIEW_EXPIRED } from './expiry';

const LOST_PAGE = 100;

export interface BackgroundResponsesHostDependencies
  extends BackgroundResponseAuthorityDependencies {
  getOwnerText?: OwnerTextFactory;
  storage: ResponseStorage;
  enqueue: AgentTriggerService['enqueue'];
  /** Reuse the queue owner’s live producer capability; listener binding alone is insufficient. */
  isQueueReady: AgentTriggerService['isReady'];
  jobs: Pick<
    GenerationJobManagerClass,
    | 'getJob'
    | 'getCleanupJob'
    | 'isRedis'
    | 'isPublishing'
    | 'abortJob'
    | 'endWatch'
    | 'getResumeState'
    | 'finishProviderTerminalPersistence'
  >;
  /** Read base operator policy, not a tenant or principal override. */
  getDeploymentConfig?: (
    options: Pick<GetAppConfigOptions, 'baseOnly' | 'failClosed'>,
  ) => Promise<AppConfig>;
  publicBaseURL?: string;
  getMessage: Parameters<typeof resolveResponseContinuation>[2]['getMessage'];
  getConvoRetention: ConversationMethods['getConvoRetention'];
  signingSecret: () => string;
  onError: (error: unknown) => void;
  /** Where queued responses execute when that is not this process. */
  handOver?: BackgroundResponseWorkerAuthDependencies['handOver'];
  fetch?: BackgroundResponseTransportDependencies['fetch'];
  /** Run concurrency: a queued response holds its admitting request's slot until a worker takes it. */
  runs?: Pick<AgentRunConcurrency, 'transfer' | 'release'>;
  /** Holds the cost of a decision before it is saved, or refuses it. */
  balance: Pick<AgentRunBalance, 'holdDecision' | 'releaseDecision'>;
  decisions?: Pick<ResponseDecisionDependencies, 'validate' | 'enqueue'>;
  /** Install together: owner validation, durable dispatch, and same-checkpoint worker admission. */
  interactive?: {
    validate: ResponseDecisionDependencies['validate'];
    admitResume: NonNullable<BackgroundResponseWorkerDependencies['admitResume']>;
  };
  /** Tells paused remote A2A agents to cancel their task when a review stops or expires. */
  cancelPausedA2A?: typeof cancelPausedA2ATasks;
  /** Identifies the worker that owns a proposal, including after its job expires. */
  presence?: Pick<ProcessPresence, 'id' | 'isGone' | 'canRecover' | 'onGone' | 'start'>;
  claimKeyRun?: AgentKeyRunMethods['claimPausedKeyRun'];
}

export interface BackgroundResponsesHost {
  /** For another protocol whose runs are background responses, behind the same checks. */
  responses: {
    isReady: () => boolean;
    service: (req?: Request) => ReturnType<typeof createBackgroundResponseService>;
  };
  /** Trusted transports must derive this owner from current actor/source authority. Never expose directly as service-token authority. */
  readInteractiveReview: (
    owner: ResponseOwner,
    responseId: string,
  ) => Promise<ResponseReviewView | null>;
  submitInteractiveReview: ResponseDecisionSubmission;
  review: RequestHandler;
  submitReview: RequestHandler;
  cancelReview: RequestHandler;
  retireResponse: (owner: ResponseOwner, responseId: string) => Promise<'stopped' | 'pending'>;
  /** Ends the response of a run whose process is gone as failed. */
  failResponse: (owner: ResponseOwner, responseId: string) => Promise<void>;
  readResponse: (owner: ResponseOwner, responseId: string) => Promise<BackgroundResponseResult>;
  /** Only the trusted channel projection may call this for a bound run with a member Stop. */
  cancelResponse: (owner: ResponseOwner, responseId: string) => Promise<BackgroundResponseResult>;
  sourceDispatchers: BackgroundResponseQueue['sourceDispatchers'];
  initialize: (address: BoundAddress | string | null) => void;
  authenticate: (ordinary: RequestHandler) => RequestHandler;
  /** Admits a queued response whose worker token another process has checked. */
  admitWorker: BackgroundResponseWorkerAdmission;
  handlers: (ordinary: { create: RequestHandler; retrieve: RequestHandler }) => {
    create: RequestHandler;
    retrieve: RequestHandler;
    cancel: RequestHandler;
  };
}

/** A scoped execution credential is not the owner's interactive browser authority. */
function ownerReviewUser(req: Request): IUser | undefined {
  if (
    getBackgroundResponseWorkerRecord(req) ||
    isTriggered(req) ||
    ('apiKeyId' in req && req.apiKeyId != null)
  )
    return;
  return (req as ServerRequest).user;
}

export function createBackgroundResponsesHost(
  deps: BackgroundResponsesHostDependencies,
): BackgroundResponsesHost {
  if (deps.decisions && deps.interactive)
    throw new Error('Response decision transport must have one owner');
  let listener: BoundAddress | undefined;
  const isAdmissionReady = () => listener != null && deps.isQueueReady();
  const resolveAuthority = createBackgroundResponseAuthorityResolver(deps);
  const authorize = async (...args: Parameters<typeof resolveAuthority>) =>
    Boolean(await resolveAuthority(...args));
  const worker: BackgroundResponseWorkerDependencies = {
    getOwnerText: deps.getOwnerText,
    storage: deps.storage,
    findUser: deps.findUser,
    onError: deps.onError,
    admitResume: deps.interactive?.admitResume,
    authorize: (record: StoredResponseRecord, user: IUser) =>
      resolveAuthority(record, record.agentId, record.sourceKeyId, user),
    processId: deps.presence?.id,
  };
  const review = createResponseReview(deps);
  /* With Redis, the jobs of a lost run outlive its process and end it. */
  const isProcessGone = async (processId: string) =>
    !deps.jobs.isRedis && deps.presence != null && (await deps.presence.isGone(processId));
  const confirmExecution = createResponseExecutionConfirmation(deps.jobs);
  const completion = createResponseCompletion({
    getOwnerText: deps.getOwnerText,
    storage: deps.storage,
    cleanupCheckpoint: cleanupResponseCheckpoint,
    releaseExecution: createResponseExecutionRelease(deps.jobs),
    async confirmExecution(record, receipt) {
      const outcome = await confirmExecution(record, receipt);
      if (outcome || (await deps.jobs.getCleanupJob(record.responseId))) return outcome;
      // A gone worker cannot change its proposal. Keep its recorded outcome, including
      // any Stop, without replaying usage writes that may already have succeeded.
      if (record.processId) {
        if (await deps.presence?.canRecover(record.processId, record.updatedAt)) return 'complete';
        return !deps.jobs.isPublishing(record.responseId) &&
          record.processId === (await deps.presence?.id())
          ? 'complete'
          : null;
      }
      if (deps.jobs.isPublishing(record.responseId)) return null;
      return (await deps.presence?.canRecover(undefined, record.updatedAt)) ? 'complete' : null;
    },
  });
  const retire = createResponseRetirement({
    presence: deps.presence,
    storage: deps.storage,
    jobs: deps.jobs,
    now: deps.now,
    cleanupCheckpoint: cleanupResponseCheckpoint,
    recoverTerminal: completion.finish,
    isProcessGone,
    claimKeyRun: deps.claimKeyRun,
    releaseDecision: (record) =>
      tenantStorage.run(
        { userId: record.userId, tenantId: responseTenantId(record.tenantId) },
        () => deps.balance.releaseDecision(record),
      ),
    cancelPausedA2A: (tasks, record) => {
      const cancel = deps.cancelPausedA2A;
      if (!cancel) return;
      const resolveConfig = async () => {
        const user = await deps.findUser(record.userId);
        if (user && responseTenantId(user.tenantId) === responseTenantId(record.tenantId)) {
          return deps.getConfig(user);
        }
        return deps.getDeploymentConfig?.({ baseOnly: true, failClosed: true });
      };
      void tenantStorage
        .run({ userId: record.userId, tenantId: responseTenantId(record.tenantId) }, resolveConfig)
        .then(
          (config) => cancel(tasks, config),
          (error) =>
            logger.debug(
              '[Responses background] Could not load config to cancel paused remote task',
              getSafeErrorMetadata(error),
            ),
        );
    },
  });
  const refuse = createResponseRefusal({
    retire,
    release: deps.runs?.release,
    onError: deps.onError,
  });
  const transportDependencies: BackgroundResponseTransportDependencies = {
    storage: deps.storage,
    signingSecret: deps.signingSecret,
    fetch: deps.fetch,
    getOrigin: () => {
      if (!listener) throw new Error('Background Responses local listener is not initialized');
      return listener;
    },
  };
  const authorizeStart: BackgroundResponseQueueDependencies['authorize'] = async (record, user) => {
    const config = await resolveAuthority(record, record.agentId, record.sourceKeyId, user);
    if (!config) return false;
    const { acknowledgementTimeoutMs } = config.endpoints?.agents?.remoteApi?.background ?? {};
    if (acknowledgementTimeoutMs == null)
      throw new Error('Background response acknowledgement policy unavailable');
    return { acknowledgementTimeoutMs };
  };
  const findOwner: BackgroundResponseQueueDependencies['findUser'] = async (owner) => {
    if (!isResponseTenantId(owner.tenantId)) return null;
    const context = { tenantId: responseTenantId(owner.tenantId), userId: owner.userId };
    return tenantStorage.run(context, () => deps.findUser(owner.userId));
  };
  const transport = createBackgroundResponseTransport(transportDependencies);
  const queue = createBackgroundResponseQueue({
    storage: deps.storage,
    enqueue: deps.enqueue,
    findUser: findOwner,
    authorize: authorizeStart,
    execute: transport,
    refuse,
  });
  const resumeQueue = deps.interactive
    ? createResponseResumeQueue({
        storage: deps.storage,
        enqueue: deps.enqueue,
        findUser: findOwner,
        authorize: authorizeStart,
        resume: createResponseResumeTransport({ ...transportDependencies, jobs: deps.jobs }),
        refuse,
      })
    : undefined;
  const decisions =
    deps.interactive && resumeQueue
      ? { validate: deps.interactive.validate, enqueue: resumeQueue.enqueue }
      : deps.decisions;

  const outbox = createResponseDispatchOutbox({
    isReady: isAdmissionReady,
    storage: deps.storage,
    create: queue,
    resume: resumeQueue ?? (decisions ? { enqueue: decisions.enqueue } : undefined),
    authorize: (record) => authorize(record, record.agentId, record.sourceKeyId),
    retire: (record) => retire(record, record.responseId),
    async finish(record) {
      // A run-only host has no maintenance loop. Its heartbeat tells a peer when
      // publication has returned, even if the worker itself is still alive.
      // Already staged receipts are durable and repeatable. An unrelated, slower
      // publication on that worker must not block their existing recovery path.
      if (
        record.preparedTerminal &&
        record.processId &&
        record.processId !== (await deps.presence?.id())
      ) {
        if (!(await deps.presence?.canRecover(record.processId, record.updatedAt))) return false;
      } else if (deps.jobs.isPublishing(record.responseId)) return false;
      const result = await completion.finish(record);
      return !result.preparedTerminal && !result.pendingTerminal;
    },
    expire: (record) =>
      retire(record, record.responseId, undefined, { record, error: REVIEW_EXPIRED }),
    onError: deps.onError,
  });

  /** Ends the responses a gone process was executing, which nobody cancels. */
  async function endLostResponses(processId: string): Promise<boolean> {
    let left = false;
    let cursor: string | undefined;
    do {
      const page = await runAsSystem(() =>
        deps.storage.listProcessResponses(processId, cursor, LOST_PAGE),
      );
      cursor = page.next;
      for (const owner of page.responses) {
        const scope = { tenantId: owner.tenantId || undefined, userId: owner.userId };
        await tenantStorage.run(scope, async () => {
          try {
            const record = await deps.storage.read(owner, owner.responseId);
            if (record?.processId !== processId) return;
            /* Ending the earlier ones may have taken long, and a lost run's hold is released. */
            // Redis owns lost running jobs. Recover drained results here too, before their proof
            // expires, even when the administrator has set a long maintenance interval.
            if (deps.jobs.isRedis && !record.preparedTerminal && !record.pendingTerminal) return;
            if (!(await deps.presence?.isGone(processId))) {
              left = true;
              return;
            }
            if (deps.jobs.isRedis) {
              const result = await completion.finish(record);
              if (result.preparedTerminal || result.pendingTerminal) left = true;
              else await deps.runs?.release(record.userId, record.responseId);
              return;
            }
            const refusal = { record, error: RUN_LOST, lost: true };
            if ((await retire(record, record.responseId, undefined, refusal)) !== 'stopped') {
              left = true;
              return;
            }
            await deps.runs?.release(record.userId, record.responseId);
          } catch (error) {
            left = true;
            deps.onError(error);
          }
        });
      }
    } while (cursor);
    return left;
  }
  deps.presence?.onGone(endLostResponses);

  /** `request` is the browser's; a trusted transport has none to log a refusal against. */
  const hold =
    (request?: { req: Request; res: Response }): ResponseDecisionDependencies['hold'] =>
    async (record, intentId, appConfig) => {
      const { userId } = record;
      const scope = { userId, tenantId: responseTenantId(record.tenantId) };
      const held = await tenantStorage.run(scope, () =>
        deps.balance.holdDecision({
          ...(request ?? {
            req: { user: { id: userId, tenantId: scope.tenantId }, config: appConfig },
            res: undefined,
          }),
          user: userId,
          appConfig,
          record,
          intentId,
        }),
      );
      return held.ok ? { ok: true, release: () => tenantStorage.run(scope, held.release) } : held;
    };

  const submitInteractiveReview: ResponseDecisionSubmission = async (owner, responseId, input) => {
    if (!decisions) return { ok: false, status: 409, code: 'response_decision_unavailable' };
    if (!isAdmissionReady())
      return { ok: false, status: 503, code: 'response_decision_unavailable' };
    // Trusted transports have no HTTP config middleware; output protection is deployment-only.
    const config = await deps.getDeploymentConfig?.({ baseOnly: true, failClosed: true });
    const code = unsupportedResponsesOutput(config);
    if (code) return { ok: false, status: 400, code };
    return createResponseDecisionSubmission({
      storage: deps.storage,
      jobs: deps.jobs,
      now: deps.now,
      onDispatchError: deps.onError,
      processId: deps.presence?.id,
      ...decisions,
      hold: hold(),
      authorize: (record) => resolveAuthority(record, record.agentId, record.sourceKeyId),
    })(owner, responseId, input);
  };

  async function isRestartOrphan(record: StoredResponseRecord): Promise<boolean> {
    // A live generation may lose its local store entry to eviction. Only a generation
    // predating this process can have died in the asserted non-overlapping restart.
    return (
      record.generationCreatedAt != null &&
      record.generationCreatedAt < performance.timeOrigin &&
      !deps.jobs.isRedis &&
      (await deps.getDeploymentConfig?.({ baseOnly: true, failClosed: true }))?.endpoints?.agents
        ?.channels?.singleProcess === true &&
      !(await deps.jobs.getCleanupJob(record.responseId))
    );
  }

  function service(req?: Request, channelStop = false) {
    const user = (req as ServerRequest | undefined)?.user;
    const limited = req && getLimitedKeyId(req);
    const runs = deps.runs;
    return createBackgroundResponseService({
      presence: deps.presence,
      jobs: deps.jobs,
      getOwnerText: deps.getOwnerText,
      storage: deps.storage,
      enqueue: queue.enqueue,
      onDispatchError: deps.onError,
      deliveryKey: queue.deliveryKey,
      authorize: (owner, agentId, keyId) => authorize(owner, agentId, keyId, user),
      ...(limited && { reaches: (record) => record.sourceKeyId === limited }),
      resolveContinuation: async (owner, previous) => {
        const continuation =
          storedToolContinuationReference(req, owner, previous) ??
          (await resolveResponseContinuation(previous, owner.userId, {
            getMessage: deps.getMessage,
          }));
        const stored = previous
          ? await deps.getConvoRetention(owner.userId, continuation.conversationId)
          : null;
        if (previous && !stored) throw new Error('Response continuation is unavailable');
        const principal = user ?? (await deps.findUser(owner.userId));
        if (!principal) throw new Error('Response principal unavailable');
        const config = await deps.getConfig(principal);
        const policy = resolveImportRetentionFields(
          config.interfaceConfig,
          {
            createChatExpirationDate,
            createFallbackRetentionDate,
          },
          { sourceIsTemporary: isTemporaryRecord(stored ?? {}) },
        );
        let expiredAt = stored?.expiredAt ?? policy.expiredAt;
        if (policy.expiredAt && (!expiredAt || policy.expiredAt < expiredAt))
          expiredAt = policy.expiredAt;
        if (!expiredAt && stored && isTemporaryRecord(stored))
          expiredAt = createChatExpirationDate(config.interfaceConfig, true);
        return {
          ...continuation,
          ...(expiredAt ? { expiredAt } : {}),
          isTemporary: policy.isTemporary ?? isTemporaryRecord(stored ?? {}),
        };
      },
      // Runtime publication is authoritative; observers never reconstruct a terminal reply from progress.
      observe: review.observe,
      recoverTerminal: completion.finish,
      cancel: async (record) => {
        await retire(record, record.responseId, channelStop ? isRestartOrphan : undefined);
      },
      ...(runs && req ? { queued: (record) => runs.transfer(req, record.responseId) } : {}),
      ...(runs ? { cancelled: (owner, responseId) => runs.release(owner.userId, responseId) } : {}),
    });
  }

  return {
    responses: { isReady: isAdmissionReady, service: (req) => service(req) },
    submitInteractiveReview,
    readInteractiveReview: async (owner, responseId) => {
      const record = await deps.storage.read(owner, responseId);
      if (!record || !(await authorize(record, record.agentId, record.sourceKeyId))) return null;
      const view = await review.privateView(await completion.finish(record));
      // OAuth URLs stay behind the existing owner-authenticated browser flow.
      return {
        responseId: view.responseId,
        status: view.status,
        ...(view.recovery ? { recovery: view.recovery } : {}),
        oauth: [],
        pendingAction: view.pendingAction,
        pendingDecision: view.pendingDecision,
        canSubmitDecision: decisions != null && isAdmissionReady(),
      };
    },
    review: async (req, res) => {
      res.set('Cache-Control', 'no-store');
      res.set('Referrer-Policy', 'no-referrer');
      const user = ownerReviewUser(req);
      if (!user?.id) return void res.status(401).json({ error: 'unauthorized' });
      try {
        const owner = { userId: user.id, tenantId: responseTenantId(user.tenantId) };
        const record = await deps.storage.read(owner, req.params.id);
        if (!record || !(await authorize(owner, record.agentId, record.sourceKeyId, user)))
          return void res.status(404).json({ error: 'response_not_found' });
        const recovered = await completion.finish(record);
        res.json({
          ...(await review.privateView(recovered)),
          canSubmitDecision: decisions != null && isAdmissionReady(),
        });
      } catch (error) {
        deps.onError(error);
        res.status(503).json({ error: 'response_service_unavailable' });
      }
    },
    submitReview: async (req, res) => {
      res.set('Cache-Control', 'no-store');
      res.set('Referrer-Policy', 'no-referrer');
      const user = ownerReviewUser(req);
      if (!user?.id) return void res.status(401).json({ error: 'unauthorized' });
      const code = unsupportedResponsesOutput((req as ServerRequest).config);
      if (code) return void res.status(400).json({ error: code });
      if (!decisions || !isAdmissionReady())
        return void res.status(503).json({ error: 'response_decision_unavailable' });
      const submit = createResponseDecisionSubmission({
        storage: deps.storage,
        jobs: deps.jobs,
        now: deps.now,
        onDispatchError: deps.onError,
        processId: deps.presence?.id,
        ...decisions,
        hold: hold({ req, res }),
        authorize: (record) => resolveAuthority(record, record.agentId, record.sourceKeyId, user),
      });
      try {
        const result = await submit(
          { userId: user.id, tenantId: responseTenantId(user.tenantId) },
          req.params.id,
          req.body,
        );
        if (!result.ok) return void res.status(result.status).json({ error: result.code });
        res.status(202).json(result.receipt);
      } catch (error) {
        // Nothing is saved yet, so the owner can change what the content rules refused.
        if (isContentFilterError(error)) return void res.status(error.statusCode).json(error.body);
        deps.onError(error);
        res.status(503).json({ error: 'response_service_unavailable' });
      }
    },
    cancelReview: async (req, res) => {
      res.set('Cache-Control', 'no-store');
      res.set('Referrer-Policy', 'no-referrer');
      const user = ownerReviewUser(req);
      if (!user?.id) return void res.status(401).json({ error: 'unauthorized' });
      try {
        const result = await service(req).cancel(
          { userId: user.id, tenantId: responseTenantId(user.tenantId) },
          req.params.id,
        );
        if (!result.ok) return void res.status(result.status).json({ error: result.code });
        res.json(publicResponse(result.response));
      } catch (error) {
        deps.onError(error);
        res.status(503).json({ error: 'response_service_unavailable' });
      }
    },
    retireResponse: retire,
    failResponse: async (owner, responseId) => {
      const record = await deps.storage.read(owner, responseId);
      const refusal = record ? { record, error: RUN_LOST, lost: true } : undefined;
      const ended = await retire(owner, responseId, undefined, refusal);
      await deps.runs?.release(owner.userId, responseId);
      if (ended === 'pending') throw new Error('The response of a lost run could not be ended');
    },
    readResponse: (owner, responseId) => service().retrieve(owner, responseId),
    cancelResponse: (owner, responseId) => service(undefined, true).cancel(owner, responseId),
    sourceDispatchers: new Map([
      ...[...queue.sourceDispatchers].map(
        ([name, source]) => [name, { ...source, recoverPending: outbox.recoverPending }] as const,
      ),
      ...(resumeQueue?.sourceDispatchers ?? []),
    ]),
    initialize: (address: BoundAddress | string | null) => {
      listener = address != null && typeof address !== 'string' ? { ...address } : undefined;
      if (listener) deps.presence?.start();
    },
    authenticate: (ordinary: RequestHandler) =>
      createBackgroundResponseWorkerAuth(
        { ...worker, signingSecret: deps.signingSecret, handOver: deps.handOver },
        ordinary,
      ),
    admitWorker: createBackgroundResponseWorkerAdmission(worker),
    handlers: (ordinary) =>
      createBackgroundResponseHttpHandlers({
        isAdmissionReady,
        service,
        ordinary,
        onError: deps.onError,
      }),
  };
}
