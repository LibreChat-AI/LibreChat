const express = require('express');
const {
  reportLocatorTraversalFailure,
  isEnabled,
  GenerationJobManager,
  handleQueuedCompactionRequest,
  createBackgroundChildAbortGuard,
  TERMINAL_PUBLICATION_RECONNECT_ERROR,
  stopGeneration,
  canStopGeneration,
  isPendingActionStale,
  toClientPendingAction,
  getGenerationElapsedMs,
  isTemporaryGeneration,
  getJoblessStatus,
  deleteAgentCheckpoint,
  captureAgentCheckpointGeneration,
  createMessageFilterPii,
  createPrivateTextIngress,
  isPrivateTextChatSubmission,
  isPreDenialTextSubmission,
  isAgentTriggerRequest,
  exemptAgentTriggerFromIpLimiter,
  captureScheduleFireContext,
  exemptTriggerFromUserLimiter,
  detectGenerationRetry,
  isConfirmedGenerationRetry,
  generationRetryProbeLimiter,
  generationRetryLimiter,
  startSseKeepalive,
} = require('@librechat/api');
const { createSseStreamTelemetry } = require('@librechat/api/telemetry');
const { logger } = require('@librechat/data-schemas');
const {
  uaParser,
  checkBan,
  moderateText,
  requireJwtAuth,
  requireTermsAcceptance,
  messageIpLimiter,
  strictConfigMiddleware,
  messageUserLimiter,
  loadStreamKeepaliveMs,
} = require('~/server/middleware');
const SteerController = require('~/server/controllers/agents/steer');
const {
  AgentQueuedTurnEnqueueController,
  AgentQueuedTurnEnqueueV2Controller,
  AgentQueuedTurnListController,
  AgentQueuedTurnCancelController,
} = require('~/server/controllers/agents/queuedTurns');
const {
  GENERATION_PROTOCOL_HEADER,
  GENERATION_PROTOCOL_V2,
  getRequestedGenerationProtocol,
  getServerGenerationProtocol,
  negotiateExistingGenerationProtocol,
} = require('~/server/controllers/agents/protocol');
const {
  getFiles,
  getMessages,
  saveMessage,
  saveConvo,
  getPersistedPrivateTextId,
  getPrivateMessageTexts,
} = require('~/models');
const {
  recordScheduleOutcome,
  beginScheduledStop,
  acknowledgeScheduledStopPersistence,
} = require('~/server/services/Schedules');
const responses = require('./responses');
const {
  reviewBackgroundResponse,
  submitBackgroundResponseReview,
  cancelOwnerBackgroundResponse,
} = require('~/server/services/Responses');
const management = require('./management');
const conversations = require('./conversations');
const skills = require('./skills');
const openai = require('./openai');
const { v1 } = require('./v1');
const chat = require('./chat');

const { LIMIT_MESSAGE_IP, LIMIT_MESSAGE_USER } = process.env ?? {};

/** Applies `limiter` unless this trusted loopback request should skip it. */
const unless = (isExempt, limiter) => (req, res, next) =>
  isExempt(req) ? next() : limiter(req, res, next);

/** Untenanted jobs (pre-multi-tenancy) remain accessible if the userId check passes. */
function hasTenantMismatch(job, user) {
  return job.metadata?.tenantId != null && job.metadata.tenantId !== user.tenantId;
}

/** Protocol selected before a job has been authorized/read. This is used for
 * validation, not-found, and authorization envelopes; it never leaks an
 * existing job's marker to an unauthorized caller. */
function negotiateRequestGenerationProtocol(req) {
  return Math.min(getRequestedGenerationProtocol(req), getServerGenerationProtocol());
}

/** Every generation-control JSON envelope carries the exact numeric protocol
 * that governs it. The response header is useful to fetch/Axios callers, while
 * the body survives auth-refresh adapters and is the client's fail-closed
 * source of truth. */
function sendGenerationJson(res, status, body, generationProtocolVersion) {
  res.set(GENERATION_PROTOCOL_HEADER, String(generationProtocolVersion));
  return res.status(status).json({ ...body, generationProtocolVersion });
}

/** Maps a stop outcome to the abort route's HTTP contract. */
function sendStopResult(res, stopped, streamId, generationProtocolVersion) {
  if (stopped.ok) {
    const { persistenceFailed, pendingSteers } = stopped.value;
    if (persistenceFailed && generationProtocolVersion < GENERATION_PROTOCOL_V2) {
      res.set('Retry-After', '1');
      return res.status(409).json({ code: 'ABORT_PERSISTENCE_FAILED', generationProtocolVersion });
    }
    return res.json({
      success: true,
      aborted: streamId,
      generationProtocolVersion,
      ...(persistenceFailed && { persistenceFailed: true }),
      // Steers that never reached an injection boundary — restored client-side
      // as queued chips so the user's words aren't dropped with the abort.
      ...(!persistenceFailed && pendingSteers?.length > 0 && { pendingSteers }),
    });
  }
  const { code } = stopped.error;
  if (code === 'run_replaced') {
    return res.status(409).json({ code: 'RUN_REPLACED', generationProtocolVersion });
  }
  if (code === 'stop_in_progress' || code === 'run_still_active') {
    res.set('Retry-After', '1');
    return res.status(409).json({
      code: code === 'stop_in_progress' ? 'STOP_IN_PROGRESS' : 'RUN_STILL_ACTIVE',
      generationProtocolVersion,
    });
  }
  if (code === 'job_not_found') {
    return res.status(404).json({
      success: false,
      error: 'Job not found',
      streamId,
      generationProtocolVersion,
    });
  }
  if (code === 'already_settled') {
    if (generationProtocolVersion < GENERATION_PROTOCOL_V2) {
      return res.json({ success: true, aborted: streamId, generationProtocolVersion });
    }
    return res.json({
      success: false,
      settled: true,
      code: 'RUN_ALREADY_SETTLED',
      streamId,
      generationProtocolVersion,
      ...(stopped.error.terminalStatus && { terminalStatus: stopped.error.terminalStatus }),
    });
  }
  return res.status(403).json({ error: 'Unauthorized', generationProtocolVersion });
}

async function sendJoblessStatus(req, res, conversationId) {
  const status = await getJoblessStatus(
    GenerationJobManager,
    conversationId,
    req.user,
    getRequestedGenerationProtocol(req),
    getServerGenerationProtocol(),
  );
  res.set(GENERATION_PROTOCOL_HEADER, String(status.generationProtocolVersion));
  return res.json(status);
}

const router = express.Router();

/**
 * Open Responses API routes (API key authentication handled in route file)
 * Mounted at /agents/v1/responses (full path: /api/agents/v1/responses)
 * NOTE: Must be mounted BEFORE /v1 to avoid being caught by the less specific route
 * @see https://openresponses.org/specification
 */
router.use('/v1/responses', responses);

/**
 * Machine-authenticated Agent Management routes.
 * Mounted before the catch-all execution router so management requests cannot
 * inherit execution authentication or API-key fallback behavior.
 */
router.use('/v1/agents', management);
router.use('/v1/skills', skills);
router.use('/v1/conversations', conversations);

/**
 * OpenAI-compatible API routes (API key authentication handled in route file)
 * Mounted at /agents/v1 (full path: /api/agents/v1/chat/completions)
 */
router.use('/v1', openai);

router.use(requireJwtAuth);
// Capture the short-lived trigger identity immediately after authentication. Downstream
// middleware reads this stable decision instead of re-verifying an expired token.
router.use((req, _res, next) => {
  req._isAgentTrigger = isAgentTriggerRequest(req);
  captureScheduleFireContext(req);
  next();
});
// Denials may persist submitted text on chat control routes too. Load policy before
// any such denial; transformation remains limited to fresh interactive turns.
const privateTextIngress = createPrivateTextIngress({
  getFilters: (req) => req.config?.filters,
  getLegacyPii: (req) => req.config?.messageFilter?.pii,
  getKey: () => process.env.CREDS_KEY ?? '',
});
const chatConfigMiddleware = strictConfigMiddleware;
router.use(
  '/chat',
  unless((req) => !isPreDenialTextSubmission(req), strictConfigMiddleware),
  unless((req) => !isPrivateTextChatSubmission(req), privateTextIngress),
);
router.use(checkBan);
router.use(uaParser);
router.get('/responses/:id/review', requireTermsAcceptance, reviewBackgroundResponse);
router.post(
  '/responses/:id/review',
  requireTermsAcceptance,
  chatConfigMiddleware,
  ...(isEnabled(LIMIT_MESSAGE_IP) ? [messageIpLimiter] : []),
  ...(isEnabled(LIMIT_MESSAGE_USER) ? [messageUserLimiter] : []),
  submitBackgroundResponseReview,
);
router.post(
  '/responses/:id/cancel',
  requireTermsAcceptance,
  chatConfigMiddleware,
  ...(isEnabled(LIMIT_MESSAGE_IP) ? [messageIpLimiter] : []),
  ...(isEnabled(LIMIT_MESSAGE_USER) ? [messageUserLimiter] : []),
  cancelOwnerBackgroundResponse,
);

/**
 * Stream endpoints - mounted before chatRouter to bypass rate limiters
 * These are GET requests and don't need message body validation or rate limiting
 */

/**
 * @route GET /chat/stream/:streamId
 * @desc Subscribe to an ongoing generation job's SSE stream with replay support
 * @access Private
 * @description Sends sync event with resume state, replays missed chunks, then streams live
 * @query resume=true - Indicates this is a reconnection (sends sync event)
 */
router.get('/chat/stream/:streamId', async (req, res) => {
  const { streamId } = req.params;
  const isResume = req.query.resume === 'true';
  const requestProtocolVersion = negotiateRequestGenerationProtocol(req);
  const rawGenerationCreatedAt = req.query.generationCreatedAt;
  let expectedGenerationCreatedAt;
  if (rawGenerationCreatedAt != null) {
    if (
      typeof rawGenerationCreatedAt !== 'string' ||
      !/^\d+$/.test(rawGenerationCreatedAt) ||
      !Number.isSafeInteger(Number(rawGenerationCreatedAt))
    ) {
      return sendGenerationJson(
        res,
        400,
        { error: 'Invalid generation identity' },
        requestProtocolVersion,
      );
    }
    expectedGenerationCreatedAt = Number(rawGenerationCreatedAt);
  }
  let result;
  const attachmentAbortController = new AbortController();
  req.on('close', () => {
    logger.debug(`[AgentStream] Client disconnected from ${streamId}`);
    attachmentAbortController.abort();
    result?.unsubscribe();
  });

  const job = await GenerationJobManager.getJob(streamId);
  if (attachmentAbortController.signal.aborted) {
    return;
  }
  if (!job) {
    return sendGenerationJson(
      res,
      404,
      {
        error: 'Stream not found',
        message: 'The generation job does not exist or has expired.',
      },
      requestProtocolVersion,
    );
  }

  // Every job has an owner at creation time. Treat a missing/corrupt owner as
  // unauthorized instead of turning malformed store state into a public
  // stream for anyone who knows the conversation id.
  if (job.metadata?.userId !== req.user.id) {
    return sendGenerationJson(res, 403, { error: 'Unauthorized' }, requestProtocolVersion);
  }

  if (hasTenantMismatch(job, req.user)) {
    return sendGenerationJson(res, 403, { error: 'Unauthorized' }, requestProtocolVersion);
  }

  const generationProtocolVersion = negotiateExistingGenerationProtocol(req, job);

  if (expectedGenerationCreatedAt != null && job.createdAt !== expectedGenerationCreatedAt) {
    // streamId is conversation-scoped and may now belong to a newer turn. A
    // stale start/reconnect gets a dedicated handoff signal instead of either
    // following the ordinary terminal path or receiving replacement content.
    return sendGenerationJson(
      res,
      409,
      {
        code: 'GENERATION_REPLACED',
        error: 'Generation replaced',
        message: 'The requested generation has completed or was replaced.',
      },
      generationProtocolVersion,
    );
  }

  /** Pin even legacy (unfenced-query) subscribers to the exact job snapshot
   * that passed the owner + tenant checks above. `streamId` is conversation-
   * scoped, so a replacement can otherwise land between this authorization
   * read and the manager attachment and expose the replacement generation
   * without ever authorizing its owner. */
  const authorizedGenerationCreatedAt = job.createdAt;
  if (!Number.isSafeInteger(authorizedGenerationCreatedAt) || authorizedGenerationCreatedAt < 0) {
    logger.warn(`[AgentStream] Refusing stream with invalid generation identity: ${streamId}`);
    return sendGenerationJson(res, 403, { error: 'Unauthorized' }, requestProtocolVersion);
  }
  const streamTelemetry = createSseStreamTelemetry({
    req,
    res,
    streamId,
    isResume,
  });

  res.setHeader('Content-Encoding', 'identity');
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.setHeader(GENERATION_PROTOCOL_HEADER, String(generationProtocolVersion));
  res.flushHeaders();
  streamTelemetry.recordHeadersFlushed();
  /** Started only for an authorized attachment, and never awaited: the keepalive runs at
   * the default interval until the narrow config read resolves. */
  startSseKeepalive(res, loadStreamKeepaliveMs(req));

  logger.debug(`[AgentStream] Client subscribed to ${streamId}, resume: ${isResume}`);

  const writeEvent = (event, options = {}) => {
    if (generationProtocolVersion < GENERATION_PROTOCOL_V2 && event?.event === 'on_steer_updated') {
      return true;
    }
    if (!res.writableEnded) {
      const eventName = options.eventName ?? 'message';
      const payload = `event: ${eventName}\ndata: ${JSON.stringify(event)}\n\n`;
      res.write(payload);
      streamTelemetry.recordWrite(payload, { final: options.final });
      if (typeof res.flush === 'function') {
        res.flush();
      }
      return true;
    }

    return false;
  };

  const onDone = (event) => {
    streamTelemetry.recordFinalEventEmitted();
    if (event?.reconcile === true && generationProtocolVersion < GENERATION_PROTOCOL_V2) {
      /** Legacy clients treat an ordinary `final: true` as the completion of
       * their optimistic submission. A reconciliation frame has no response
       * payload and may describe a replacement, so expose it only as a
       * transport error; the v1 reconnect/status path will refetch safely. */
      writeEvent(
        {
          error: 'Generation state changed; reconnect to load the saved response.',
          generationProtocolVersion,
        },
        { eventName: 'error', final: true },
      );
      res.end();
      return;
    }
    writeEvent(
      event != null && typeof event === 'object'
        ? { ...event, generationProtocolVersion }
        : { final: true, generationProtocolVersion },
      { final: true },
    );
    res.end();
  };

  const onError = (error, conversation) => {
    if (!res.writableEnded) {
      streamTelemetry.recordErrorEventEmitted();
      if (error === TERMINAL_PUBLICATION_RECONNECT_ERROR) {
        /** A durable terminal payload exists, but cross-replica DONE publish
         * failed. Tear down the HTTP stream without an application error frame:
         * sse.js treats the transport close as reconnectable, and the retained
         * terminal job then replays its authoritative final payload. */
        res.destroy();
        return;
      }
      writeEvent({ error, generationProtocolVersion, conversation }, { eventName: 'error' });
      res.end();
    }
  };

  if (isResume) {
    const { subscription, resumeState, pendingEvents } =
      await GenerationJobManager.subscribeWithResume(streamId, writeEvent, onDone, onError, {
        signal: attachmentAbortController.signal,
        expectedCreatedAt: authorizedGenerationCreatedAt,
      });

    if (subscription && !attachmentAbortController.signal.aborted && !res.writableEnded) {
      if (resumeState) {
        writeEvent({ sync: true, resumeState, pendingEvents });
        GenerationJobManager.markSyncSent(streamId, authorizedGenerationCreatedAt);
        logger.debug(
          `[AgentStream] Sent sync event for ${streamId} with ${resumeState.runSteps.length} run steps, ${pendingEvents.length} pending events`,
        );
      } else if (pendingEvents.length > 0) {
        for (const event of pendingEvents) {
          writeEvent(event);
        }
        logger.warn(
          `[AgentStream] Resume state null for ${streamId}, replayed ${pendingEvents.length} gap events directly`,
        );
      }
      subscription.activate();
    } else {
      subscription?.unsubscribe();
    }

    result = subscription;
  } else {
    result = await GenerationJobManager.subscribe(streamId, writeEvent, onDone, onError, {
      signal: attachmentAbortController.signal,
      expectedCreatedAt: authorizedGenerationCreatedAt,
    });
  }

  if (attachmentAbortController.signal.aborted) {
    result?.unsubscribe();
    return;
  }
  if (!result) {
    streamTelemetry.recordSubscribeFailed();
    {
      let currentJob;
      let currentJobReadSucceeded = false;
      try {
        currentJob = await GenerationJobManager.getJob(streamId);
        currentJobReadSucceeded = true;
      } catch (error) {
        logger.warn(`[AgentStream] Failed to reconcile fenced subscription for ${streamId}`, error);
      }

      if (attachmentAbortController.signal.aborted || res.writableEnded) {
        return;
      }

      const currentJobAuthorized =
        currentJobReadSucceeded &&
        (!currentJob ||
          (currentJob.metadata?.userId === req.user.id &&
            !hasTenantMismatch(currentJob, req.user)));
      const generationReplaced =
        currentJobAuthorized &&
        currentJob != null &&
        currentJob.createdAt !== authorizedGenerationCreatedAt;
      const expectedGenerationTerminal =
        currentJobAuthorized &&
        currentJob?.createdAt === authorizedGenerationCreatedAt &&
        ['complete', 'error', 'aborted'].includes(currentJob.status);

      /** The route already flushed SSE headers before the manager's final
       * generation fence ran. A generic error here would misreport the common
       * snapshot-to-attach race where the requested run terminalized or was
       * replaced. Send the same control-only reconciliation frame used by the
       * manager so the client refetches authoritative state instead. */
      if (
        currentJobReadSucceeded &&
        (generationReplaced || !currentJob || expectedGenerationTerminal)
      ) {
        onDone({
          final: true,
          reconcile: true,
          reconcileReason: generationReplaced ? 'generation_replaced' : 'terminal_payload_missing',
          ...(expectedGenerationTerminal && {
            terminalStatus: currentJob.status,
          }),
          generationCreatedAt: authorizedGenerationCreatedAt,
          conversation: {
            conversationId: currentJob?.conversationId ?? job.conversationId ?? streamId,
          },
        });
        return;
      }
    }
    onError('Failed to subscribe to stream');
    return;
  }
});

/**
 * @route GET /chat/active
 * @desc Get all active generation job IDs for the current user
 * @access Private
 * @returns { activeJobIds: string[] }
 */
router.get('/chat/active', async (req, res) => {
  const activeJobIds = await GenerationJobManager.getActiveJobIdsForUser(
    req.user.id,
    req.user.tenantId,
  );
  res.json({ activeJobIds });
});

/**
 * @route GET /chat/status/:conversationId
 * @desc Check if there's an active generation job for a conversation
 * @access Private
 * @returns { active, streamId, status, aggregatedContent, createdAt, resumeState }
 */
router.get('/chat/status/:conversationId', chatConfigMiddleware, async (req, res) => {
  const { conversationId } = req.params;
  const requestProtocolVersion = negotiateRequestGenerationProtocol(req);

  // streamId === conversationId, so we can use getJob directly
  let job = await GenerationJobManager.getJob(conversationId);

  if (!job) {
    return sendJoblessStatus(req, res, conversationId);
  }

  let resumeState;
  let snapshotVerified = false;
  /** `getResumeState` begins with its own streamId lookup. A replacement can
   * land after this route authorizes A but before that lookup and make it read
   * B's content. Verify the epoch after each read and discard mismatched
   * snapshots; every replacement snapshot is re-authorized before use. */
  for (let attempt = 0; attempt < 3; attempt++) {
    if (job.metadata?.userId !== req.user.id || hasTenantMismatch(job, req.user)) {
      return sendGenerationJson(res, 403, { error: 'Unauthorized' }, requestProtocolVersion);
    }
    if (!Number.isSafeInteger(job.createdAt) || job.createdAt < 0) {
      return sendGenerationJson(res, 403, { error: 'Unauthorized' }, requestProtocolVersion);
    }

    const authorizedCreatedAt = job.createdAt;
    resumeState = await GenerationJobManager.getResumeState(conversationId, authorizedCreatedAt);
    const verifiedJob = await GenerationJobManager.getJob(conversationId);
    if (!verifiedJob) {
      return sendJoblessStatus(req, res, conversationId);
    }
    if (verifiedJob.createdAt === authorizedCreatedAt) {
      if (
        verifiedJob.metadata?.userId !== req.user.id ||
        hasTenantMismatch(verifiedJob, req.user)
      ) {
        return sendGenerationJson(res, 403, { error: 'Unauthorized' }, requestProtocolVersion);
      }
      job = verifiedJob;
      snapshotVerified = true;
      break;
    }
    job = verifiedJob;
  }

  if (!snapshotVerified) {
    res.set('Retry-After', '1');
    return sendGenerationJson(res, 503, { code: 'SERVER_NOT_READY' }, requestProtocolVersion);
  }

  /** Abort has won terminal ownership, but its required message/checkpoint
   * persistence has not finished yet. Reporting this snapshot as inactive
   * would let a reloading client clear its live state and refetch history
   * before the terminal owner has made that history authoritative. `getJob`
   * recovers a stale pending marker; while the verified marker remains live,
   * keep every status consumer on the same readiness path as duplicate starts. */
  if (job.metadata?.terminalPersistencePending === true) {
    res.set('Retry-After', '1');
    return sendGenerationJson(
      res,
      503,
      { code: 'SERVER_NOT_READY' },
      negotiateExistingGenerationProtocol(req, job),
    );
  }
  let generationProtocolVersion = negotiateExistingGenerationProtocol(req, job);
  res.set(GENERATION_PROTOCOL_HEADER, String(generationProtocolVersion));

  // A job paused for human review is still active (consistent with /chat/active),
  // so the client resumes/subscribes rather than treating it as finished — but
  // only while it has a live, resolvable prompt: a missing/malformed or
  // past-expiry pendingAction reads as inactive (cleanup/expiry will finalize it).
  const pendingAction = job.metadata.pendingAction;
  const pendingLive = job.status === 'requires_action' && !isPendingActionStale({ pendingAction });
  const isActive = job.status === 'running' || pendingLive;

  /** Acknowledged steers the terminal drains parked because no subscriber was
   *  live to receive the final/abort event. Reads are replayable; a recovery
   *  turn leases its exact source and removes it only after durable persistence. */
  let unrecoveredSteers;
  if (!isActive || job.metadata.steersClosed === true) {
    const claimed = await GenerationJobManager.steering.claimDetailed(
      conversationId,
      {
        userId: req.user.id,
        tenantId: req.user.tenantId,
      },
      getRequestedGenerationProtocol(req),
    );
    if (claimed.steers.length > 0) {
      generationProtocolVersion = Math.min(
        generationProtocolVersion,
        claimed.generationProtocolVersion,
      );
      res.set(GENERATION_PROTOCOL_HEADER, String(generationProtocolVersion));
      unrecoveredSteers = claimed.steers;
    }
  }

  res.json({
    active: isActive,
    terminalOutcome: GenerationJobManager.getJobTerminalOutcome(job),
    generationProtocolVersion,
    ...(unrecoveredSteers && { unrecoveredSteers }),
    streamId: conversationId,
    status: job.status,
    aggregatedContent: resumeState?.aggregatedContent ?? [],
    createdAt: job.createdAt,
    elapsedMs: getGenerationElapsedMs(job),
    isTemporary: isTemporaryGeneration(req, job.metadata),
    resumeState,
    // Surface the live pending approval so a client rebuilding from /chat/status
    // (reload / cross-replica) has the action id + payload to render and submit
    // the prompt, not just the knowledge that the stream is paused. Client-safe
    // projection only — resumeContext/requestFingerprint stay server-side.
    pendingAction:
      job.status === 'requires_action' && pendingLive
        ? toClientPendingAction(pendingAction)
        : undefined,
  });
});

/**
 * @route POST /chat/abort
 * @desc Abort an ongoing generation job
 * @access Private
 * @description Mounted before chatRouter to bypass buildEndpointOption middleware
 */
router.post(
  '/chat/abort',
  createBackgroundChildAbortGuard({
    getJob: (streamId) => GenerationJobManager.getJob(streamId),
  }),
);
router.post('/chat/abort', chatConfigMiddleware, async (req, res, next) => {
  logger.debug(`[AgentStream] ========== ABORT ENDPOINT HIT ==========`);
  logger.debug(`[AgentStream] Method: ${req.method}, Path: ${req.path}`);

  const requestProtocolVersion = negotiateRequestGenerationProtocol(req);
  let responseProtocolVersion = requestProtocolVersion;
  try {
    if (req.body == null || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return sendGenerationJson(res, 400, { code: 'INVALID_ABORT_TARGET' }, requestProtocolVersion);
    }
    const { streamId, conversationId, abortKey, generationCreatedAt } = req.body;
    logger.debug(`[AgentStream] Abort request`, {
      conversationId,
      hasStreamId: typeof streamId === 'string' && streamId.length > 0,
      hasAbortKey: typeof abortKey === 'string' && abortKey.length > 0,
    });
    for (const value of [streamId, conversationId, abortKey]) {
      if (
        value != null &&
        (typeof value !== 'string' || value.length === 0 || value.length > 512)
      ) {
        return sendGenerationJson(
          res,
          400,
          { code: 'INVALID_ABORT_TARGET' },
          requestProtocolVersion,
        );
      }
    }
    const userId = req.user?.id;
    if (
      generationCreatedAt != null &&
      (!Number.isSafeInteger(generationCreatedAt) || generationCreatedAt < 0)
    ) {
      return sendGenerationJson(
        res,
        400,
        { code: 'INVALID_GENERATION_IDENTITY' },
        requestProtocolVersion,
      );
    }

    // streamId === conversationId, so try any of the provided IDs
    // Skip "new" as it's a placeholder for new conversations, not an actual ID.
    const streamCandidate = streamId && streamId !== 'new' ? streamId : null;
    const conversationCandidate =
      conversationId && conversationId !== 'new' ? conversationId : null;
    const abortCandidate = abortKey?.split(':')[0];
    const abortKeyCandidate = abortCandidate && abortCandidate !== 'new' ? abortCandidate : null;
    let jobStreamId = streamCandidate || conversationCandidate || abortKeyCandidate || null;
    let job = jobStreamId ? await GenerationJobManager.getJob(jobStreamId) : null;

    /** Fallback only for the explicit new-conversation placeholder. An unknown
     * concrete id (including a typo/stale tab) must never abort an unrelated
     * active job. If several new-chat starts are active, the epoch selects the
     * exact one; an unfenced legacy request is safe only when unambiguous. */
    const canResolveNewPlaceholder =
      !jobStreamId && (streamId === 'new' || conversationId === 'new') && userId;
    if (!job && canResolveNewPlaceholder) {
      logger.debug(`[AgentStream] Job not found by ID, checking active jobs for user: ${userId}`);
      const activeJobIds = await GenerationJobManager.getActiveJobIdsForUser(
        userId,
        req.user.tenantId,
      );
      const candidates = [];
      for (const activeJobId of activeJobIds) {
        const activeJob = await GenerationJobManager.getJob(activeJobId);
        if (
          !activeJob ||
          (activeJob.status !== 'running' && activeJob.status !== 'requires_action') ||
          activeJob.metadata?.userId !== userId ||
          hasTenantMismatch(activeJob, req.user) ||
          (generationCreatedAt != null && activeJob.createdAt !== generationCreatedAt)
        ) {
          continue;
        }
        candidates.push({ streamId: activeJobId, job: activeJob });
      }
      if (candidates.length > 1) {
        return sendGenerationJson(
          res,
          409,
          { code: 'AMBIGUOUS_ACTIVE_RUN' },
          requestProtocolVersion,
        );
      }
      if (candidates.length === 1) {
        jobStreamId = candidates[0].streamId;
        job = candidates[0].job;
        logger.debug(`[AgentStream] Found active job for user: ${jobStreamId}`);
      }
    }

    logger.debug(`[AgentStream] Computed jobStreamId: ${jobStreamId}`);

    if (job && jobStreamId) {
      if (!canStopGeneration(job, req.user)) {
        logger.warn(
          `[AgentStream] Unauthorized abort attempt for ${jobStreamId} by user ${userId}`,
        );
        return sendGenerationJson(res, 403, { error: 'Unauthorized' }, requestProtocolVersion);
      }
      const generationProtocolVersion = negotiateExistingGenerationProtocol(req, job);
      responseProtocolVersion = generationProtocolVersion;
      res.set(GENERATION_PROTOCOL_HEADER, String(generationProtocolVersion));

      const stopped = await stopGeneration(
        {
          streamId: jobStreamId,
          job,
          user: req.user,
          generationCreatedAt,
          agents: req.config?.endpoints?.agents,
          interfaceConfig: req.config?.interfaceConfig,
          isTemporary: req.body?.isTemporary,
        },
        {
          jobs: GenerationJobManager,
          messages: { getMessages, saveMessage, getPersistedPrivateTextId, getPrivateMessageTexts },
          saveConvo,
          checkpoints: {
            capture: captureAgentCheckpointGeneration,
            remove: deleteAgentCheckpoint,
          },
          schedules: {
            beginScheduledStop,
            acknowledgeScheduledStopPersistence,
            recordScheduleOutcome,
          },
        },
      );
      return sendStopResult(res, stopped, jobStreamId, generationProtocolVersion);
    }

    logger.warn(`[AgentStream] Job not found for streamId: ${jobStreamId}`);
    return sendGenerationJson(
      res,
      404,
      { error: 'Job not found', streamId: jobStreamId },
      requestProtocolVersion,
    );
  } catch (error) {
    logger.error('[AgentStream] Abort request failed', error);
    if (res.headersSent) {
      return next(error);
    }
    return sendGenerationJson(
      res,
      500,
      { code: 'ABORT_FAILED', error: 'Failed to abort generation' },
      responseProtocolVersion,
    );
  }
});

/**
 * @route POST /chat/steer
 * @desc Queue a mid-run user message for injection at the next tool boundary
 * @access Private
 * @description Mounted before chatRouter to bypass buildEndpointOption middleware,
 * but a steer is model-bound user text, so it carries the same guards as a normal
 * message IN THE SAME ORDER as chat.js: the configured IP/user rate limiters,
 * the PII filter FIRST (blocked sensitive text must never reach the external
 * moderation endpoint), then `moderateText`.
 */
const steerLimiters = [];
if (isEnabled(LIMIT_MESSAGE_IP)) {
  steerLimiters.push(unless(exemptAgentTriggerFromIpLimiter, messageIpLimiter));
}
if (isEnabled(LIMIT_MESSAGE_USER)) {
  steerLimiters.push(messageUserLimiter);
}
router.post(
  '/chat/compact',
  chatConfigMiddleware,
  requireTermsAcceptance,
  ...steerLimiters,
  (req, res) =>
    handleQueuedCompactionRequest(
      req,
      res,
      GenerationJobManager.getJobStore(),
      SteerController.createAgentAccessCheck(req),
    ),
);

router.post(
  '/chat/steer',
  chatConfigMiddleware,
  ...steerLimiters,
  createMessageFilterPii({
    onTraversalFailure: reportLocatorTraversalFailure,
    getConfig: (req) => req.config?.messageFilter?.pii,
    getFilters: (req) => req.config?.filters,
    getFiles,
  }),
  moderateText,
  SteerController,
);

/**
 * @route POST /chat/steer/deliver
 * @desc Strict, idempotent steer admission for trusted event-delivery hosts
 * @access Private
 * @description Uses the same text-admission chain as an interactive steer,
 * then requires a v2 durable receipt and exact originating-agent identity.
 */
router.post(
  '/chat/steer/deliver',
  chatConfigMiddleware,
  ...steerLimiters,
  createMessageFilterPii({
    onTraversalFailure: reportLocatorTraversalFailure,
    getConfig: (req) => req.config?.messageFilter?.pii,
    getFilters: (req) => req.config?.filters,
    getFiles,
  }),
  moderateText,
  SteerController.SteerDeliveryController,
);

/**
 * @route POST /chat/steer/cancel
 * @desc Remove a still-queued steer before injection (no model-bound content,
 * so no PII/moderation pass — just the shared rate limiters)
 * @access Private
 */
router.post(
  '/chat/steer/cancel',
  chatConfigMiddleware,
  ...steerLimiters,
  SteerController.SteerCancelController,
);

/**
 * @route POST /chat/steer/arm
 * @desc Escalate a still-queued steer to an interrupt in place (no new
 * model-bound content, so no PII/moderation pass — just the shared limiters)
 * @access Private
 */
router.post(
  '/chat/steer/arm',
  chatConfigMiddleware,
  ...steerLimiters,
  SteerController.SteerArmController,
);

router.post(
  '/chat/queued-turns',
  chatConfigMiddleware,
  ...steerLimiters,
  createMessageFilterPii({
    onTraversalFailure: reportLocatorTraversalFailure,
    getConfig: (req) => req.config?.messageFilter?.pii,
    getFilters: (req) => req.config?.filters,
    getFiles,
  }),
  moderateText,
  AgentQueuedTurnEnqueueController,
);
router.post(
  ['/chat/queued-turns/v2', '/chat/queued-turns/v3'],
  chatConfigMiddleware,
  ...steerLimiters,
  createMessageFilterPii({
    onTraversalFailure: reportLocatorTraversalFailure,
    getConfig: (req) => req.config?.messageFilter?.pii,
    getFilters: (req) => req.config?.filters,
    getFiles,
  }),
  moderateText,
  AgentQueuedTurnEnqueueV2Controller,
);
/** Synchronizing durable queue state is read-only and polled while work is
 * pending. It must not consume the model-submission admission budget. */
router.get('/chat/queued-turns', chatConfigMiddleware, AgentQueuedTurnListController);
router.delete(
  '/chat/queued-turns/:queuedTurnId',
  chatConfigMiddleware,
  ...steerLimiters,
  AgentQueuedTurnCancelController,
);

router.use('/', v1);

const chatRouter = express.Router();
const useMessageIpLimiter = isEnabled(LIMIT_MESSAGE_IP);
const useMessageUserLimiter = isEnabled(LIMIT_MESSAGE_USER);
chatRouter.use(chatConfigMiddleware);
if (useMessageIpLimiter || useMessageUserLimiter) {
  chatRouter.use(
    unless(
      (req) => exemptAgentTriggerFromIpLimiter(req) || exemptTriggerFromUserLimiter(req),
      generationRetryProbeLimiter,
    ),
  );
  chatRouter.use(detectGenerationRetry);
  chatRouter.use(
    unless(
      (req) => exemptAgentTriggerFromIpLimiter(req) || exemptTriggerFromUserLimiter(req),
      generationRetryLimiter,
    ),
  );
}

if (useMessageIpLimiter) {
  chatRouter.use(unless(exemptAgentTriggerFromIpLimiter, messageIpLimiter));
}

if (useMessageUserLimiter) {
  chatRouter.use(
    unless(
      (req) => exemptTriggerFromUserLimiter(req) || isConfirmedGenerationRetry(req),
      messageUserLimiter,
    ),
  );
}

chatRouter.use('/', chat);
router.use('/chat', chatRouter);

module.exports = router;
