import { z } from 'zod';
import { basename } from 'node:path';
import {
  isHeldLane,
  channelPostState,
  assertNotStopped,
  ChannelRunConflict,
  buildChannelResponseInput,
} from '@librechat/data-schemas';
import {
  slackRunActorSchema,
  sameChannelRunActor,
  channelActorMatchesChannel,
  isPublicRun,
  isSlackAppUnanswered,
  responseReviewDecisionSchema,
  BACKGROUND_SIGN_IN_PATH,
  CHANNEL_SIGN_IN_REQUIRED,
  CHANNEL_RUN_REFUSALS,
  CHANNEL_INBOUND_MAX_FILES,
  CHANNEL_INBOUND_MAX_FILE_BYTES,
  CHANNEL_DELIVERY_PARTS_HARD_MAX,
  CHANNEL_DELIVERY_TEXT_MAX_CHARS,
  CHANNEL_THREAD_CONTEXT_MAX_CHARS,
  CHANNEL_DELIVERY_PRESENTATION_MAX_BYTES,
} from 'librechat-data-provider';
import type {
  ChannelRunLease,
  ChannelRunUnposted,
  ChannelRunInterrupted,
  ChannelRunLeaseRenewal,
  ChannelResponsePreparation,
  ChannelRunFailureCode,
  ChannelRunPrincipal,
  ChannelRunAdmission,
  ChannelRunView,
  ChannelRunSnapshot,
  ChannelRunSummary,
  ChannelIngestedFile,
  ChannelIngestedFileView,
  ResponseReviewView,
} from 'librechat-data-provider';
import type {
  AgentChannelRecord,
  ChannelRunRecord,
  ChannelRunAccess,
  ChannelRunStorage,
  ResponseOwner,
  SlackAssistantContextStorage,
} from '@librechat/data-schemas';
import type { Request, Response, RequestHandler } from 'express';
import type { ResponseDecisionSubmission } from '~/agents/responses/decision';
import type { createChannelArtifactService } from './artifacts';
import type { ChannelInboundFileService } from './inboundFiles';
import type { ChannelResponseProjection } from './responses';
import type { SlackProfileReader } from './slackProfile';
import type { ChannelResolveOptions } from './identity';
import type { ChannelServiceGuard } from './types';
import type { ChannelText } from './privateText';
import { allowsEvent, allowsThreadText, retryEventId } from './threadText';
import { BackgroundSignInRequiredError } from '~/auth/background/errors';
import { ChannelExecutionError } from './execution';
import { ChannelArtifactError } from './artifacts';
import { lacksText } from './privateText';

export type { ChannelServiceGuard } from './types';

export interface ChannelRunDependencies {
  interactive?: {
    readInteractiveReview: (
      owner: ResponseOwner,
      responseId: string,
    ) => Promise<ResponseReviewView | null>;
    submitInteractiveReview: ResponseDecisionSubmission;
  };
  responseCredential?: (run: ChannelRunRecord) => Promise<string>;
  /** Deletes the run's key once the run is cancelled and no Response was stored for it. */
  retireCredential?: (run: ChannelRunRecord) => Promise<void>;
  storage: ChannelRunStorage;
  /** Decides how the text of a thread is kept. Absent: as it comes. */
  text?: Pick<ChannelText, 'replace'>;
  guard: ChannelServiceGuard;
  /** Live tenant membership, agent ACL and explicit channel/link authority, never payload userId. */
  resolvePrincipal: (
    channel: AgentChannelRecord,
    actor: ChannelRunAdmission['actor'],
    options?: ChannelResolveOptions,
  ) => Promise<ChannelRunPrincipal | null>;
  /**
   * Throws `BackgroundSignInRequiredError` when the linked user must sign in before a run may act
   * for them, so the run is refused here instead of failing after it started. Asks nothing of a
   * run that would not carry the sign-in, as in a shared channel.
   */
  requireSignIn?: (
    channel: AgentChannelRecord,
    externalUserId: string,
    userId: string,
  ) => Promise<void>;
  /** Reads the asking person's time zone. Never throws, and a run without one goes ahead. */
  readSlackProfile?: SlackProfileReader;
  /** The response's state, and the answer so far, which the view carries but storage never sees. */
  advance: (run: ChannelRunRecord) => Promise<ChannelResponseProjection>;
  retireForAuthorityLoss: (run: ChannelRunRecord) => Promise<'stopped' | 'pending'>;
  now?: () => number;
  leaseMs?: number;
  getLeaseMs?: () => Promise<number>;
  publicBaseUrl?: string;
  artifacts?: ReturnType<typeof createChannelArtifactService>;
  /** Optional final metadata only; the caller checks live authority on both sides. */
  summarize?: (run: ChannelRunRecord, snapshot: ChannelRunSnapshot) => Promise<ChannelRunSummary>;
  /** Optional Slack Assistant split-view context store for safe channel-ID metadata cues. */
  assistantContext?: SlackAssistantContextStorage;
  /** Optional inbound Slack attachment validator and owned-file persistence service. */
  inboundFiles?: ChannelInboundFileService;
  /** Test-only flag permitting loopback http file URLs alongside Slack's HTTPS file hosts. */
  allowLoopbackFileUrls?: boolean;
  /** Whether a run would use what belongs to its person, so that only they may see it. */
  usesOwnAccess: (run: ChannelRunRecord, conversationId?: string) => Promise<ChannelRunAccess>;
  /** How long a message may wait before its run starts. */
  getMaxWaitMs?: () => Promise<number>;
  /** Tells the operator, in plain words, of a fault that nobody in the channel is told. */
  warn?: (message: string, details?: { channelId: string; runId: string }) => void;
  /** Whether a run's key still holds on this server. */
  isCredentialCurrent?: (run: ChannelRunRecord) => Promise<boolean>;
  /** Marks a completed run's conversation with its Slack thread; never throws. */
  stampProvenance?: (run: ChannelRunRecord) => Promise<void>;
}

const id = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[\w:.-]+$/);
const actorSchema = slackRunActorSchema;
const fenceSchema = z.object({ runId: id, owner: id, epoch: z.number().int().positive() }).strict();
const ALLOWED_SLACK_FILE_HOSTS = new Set(['files.slack.com', 'files-origin.slack.com']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function validInboundDownloadUrl(raw: string, allowLoopback: boolean): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password || parsed.hash) return false;
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol === 'https:' && parsed.port === '' && ALLOWED_SLACK_FILE_HOSTS.has(host)) {
    return true;
  }
  return allowLoopback && parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(host);
}

const inboundFileRefSchema = z
  .object({
    externalFileId: id,
    filename: z.string().min(1).max(255),
    mediaType: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i),
    bytes: z.number().int().nonnegative().max(1_000_000_000),
    downloadUrl: z.string().min(1).max(2048),
    mode: z.string().min(1).max(64).optional(),
  })
  .strict();

const admissionSchema = z
  .object({
    eventId: id,
    externalChannelId: id,
    externalThreadKey: id,
    externalMessageKey: id,
    actor: actorSchema,
    input: z.string().max(100_000),
    files: z
      .array(inboundFileRefSchema)
      .min(1)
      .max(CHANNEL_INBOUND_MAX_FILES)
      .refine((files) => new Set(files.map((item) => item.externalFileId)).size === files.length)
      .optional(),
    overflowFiles: z.number().int().positive().max(100).optional(),
    unreadableFiles: z.number().int().positive().max(100).optional(),
  })
  .strict()
  .refine((data) => data.input.length > 0 || (data.files?.length ?? 0) > 0);

const skipInboundFileBody = z
  .object({
    fence: fenceSchema,
    externalFileId: id,
    reason: z.enum([
      'missing_scope',
      'too_large',
      'total_limit',
      'unsupported_type',
      'vision_disabled',
      'files_disabled',
      'document_unsupported',
      'invalid_content',
      'download_failed',
    ]),
  })
  .strict();
const fenceBody = z.object({ fence: fenceSchema }).strict();
const noticedBody = z
  .object({
    told: z.literal(true).optional(),
    cleared: z.literal(true).optional(),
    release: z.literal(true).optional(),
  })
  .strict();
const shownBody = z.object({ fence: fenceSchema, delivered: z.boolean() }).strict();
const prepareResponseBody = z
  .object({
    fence: fenceSchema,
    threadContext: z.string().min(1).max(CHANNEL_THREAD_CONTEXT_MAX_CHARS).optional(),
    /** States that `threadContext` holds only what the asking person wrote. */
    ownThreadText: z.literal(true).optional(),
    refused: z.enum(CHANNEL_RUN_REFUSALS).optional(),
  })
  .strict();
/** Fixed wire safety bound, not a provider's rendering limit. Content remains opaque to Agents. */
const presentationSchema = z
  .object({
    format: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
    payload: z
      .string()
      .max(CHANNEL_DELIVERY_PRESENTATION_MAX_BYTES)
      .refine(
        (value) => Buffer.byteLength(value, 'utf8') <= CHANNEL_DELIVERY_PRESENTATION_MAX_BYTES,
      )
      .refine((value) => {
        try {
          const parsed: unknown = JSON.parse(value);
          return parsed !== null && typeof parsed === 'object';
        } catch {
          return false;
        }
      }),
  })
  .strict();
const planBody = z
  .object({
    fence: fenceSchema,
    plan: z
      .object({
        revision: id,
        rendererVersion: id,
        parts: z
          .array(
            z
              .object({
                operationId: id,
                kind: z.enum(['message', 'artifact']),
                required: z.boolean(),
                text: z.string().max(CHANNEL_DELIVERY_TEXT_MAX_CHARS),
                presentation: presentationSchema.optional(),
                artifactId: id.optional(),
                traceUrl: z.string().url().optional(),
              })
              .strict()
              .refine((part) => !part.presentation || part.kind === 'message')
              .refine((part) => !part.traceUrl || (part.kind === 'message' && !part.required)),
          )
          .min(1)
          .max(CHANNEL_DELIVERY_PARTS_HARD_MAX),
      })
      .strict(),
  })
  .strict();
const beginBody = z.object({ fence: fenceSchema, operationId: id }).strict();
const uploadBody = z
  .object({
    fence: fenceSchema,
    operationId: id,
    attempts: z.number().int().positive(),
    upload: z.object({ fileId: id, stage: z.enum(['allocated', 'uploaded']) }).strict(),
  })
  .strict();
const progressRevision = z.number().int().positive();
const progressPlanBody = z
  .object({
    fence: fenceSchema,
    revision: progressRevision,
    rendererVersion: id,
    text: z.string().max(4000),
  })
  .strict();
const progressBeginBody = z.object({ fence: fenceSchema, revision: progressRevision }).strict();
const progressSettleBody = z
  .object({
    fence: fenceSchema,
    revision: progressRevision,
    receipt: z
      .object({
        outcome: z.enum(['confirmed', 'retryable', 'unknown', 'permanent_failure']),
        attempts: z.number().int().positive(),
        externalMessageKey: id.optional(),
        retryAt: z.number().int().nonnegative().optional(),
        errorCode: id.optional(),
      })
      .strict(),
  })
  .strict();
const previewBeginBody = z.object({ fence: fenceSchema }).strict();
const previewSettleBody = z
  .object({
    fence: fenceSchema,
    receipt: z
      .object({
        outcome: z.enum(['confirmed', 'retryable', 'unknown', 'permanent_failure']),
        attempts: z.number().int().positive(),
        externalMessageKey: id.optional(),
        retryAt: z.number().int().nonnegative().optional(),
        errorCode: id.optional(),
      })
      .strict(),
  })
  .strict();
const settleBody = z
  .object({
    fence: fenceSchema,
    receipt: z
      .object({
        operationId: id,
        outcome: z.enum(['confirmed', 'retryable', 'unknown', 'permanent_failure']),
        attempts: z.number().int().positive(),
        externalMessageKey: id.optional(),
        externalFileId: id.optional(),
        retryAt: z.number().int().nonnegative().optional(),
        errorCode: id.optional(),
      })
      .strict(),
  })
  .strict();

const reconcileDeliveryBody = z
  .object({
    fence: fenceSchema,
    receipt: z
      .object({
        operationId: id,
        outcome: z.literal('confirmed'),
        attempts: z.number().int().positive(),
        externalMessageKey: id.optional(),
        externalFileId: id.optional(),
      })
      .strict(),
  })
  .strict();
const reconcileProgressBody = z
  .object({
    fence: fenceSchema,
    revision: progressRevision,
    receipt: z
      .object({
        outcome: z.literal('confirmed'),
        attempts: z.number().int().positive(),
        externalMessageKey: id,
      })
      .strict(),
  })
  .strict();

const actionSchema = z.object({
  actor: actorSchema,
  revision: id,
  externalChannelId: id.optional(),
});
const decisionSchema = actionSchema.extend({ decision: responseReviewDecisionSchema });
const postSchema = actionSchema.extend({ withoutFiles: z.literal(true).optional() });

/** Why an answer cannot be posted, as the gateway tells the person who pressed the button. */
const POST_REFUSALS = {
  again: 'run_already_posted',
  failed: 'run_post_failed',
  gone: 'run_answer_gone',
} as const;

function withoutSession(summary: ChannelRunSummary): ChannelRunSummary {
  const { session: _previous, ...metrics } = summary;
  return metrics;
}
class ChannelDisclosureError extends Error {
  constructor(readonly code: 'channel_authority_changed' | 'trace_unavailable') {
    super(code);
  }
}

function toIngestedFileView(file: ChannelIngestedFile): ChannelIngestedFileView {
  return {
    externalFileId: file.externalFileId,
    filename: file.filename,
    mediaType: file.mediaType,
    bytes: file.bytes,
    kind: file.kind,
    ...(file.fileId ? { fileId: file.fileId } : {}),
  };
}

/** Service projection deliberately omits execution credentials and internal principal identifiers. */
export function channelRunView(run: ChannelRunRecord): ChannelRunView {
  return {
    runId: run.runId,
    channelId: run.channelId,
    revision: run.principal.channelRevision,
    state: run.state,
    admission: run.admission,
    sequence: run.sequence,
    snapshot: run.snapshot
      ? {
          ...run.snapshot,
          ...(run.snapshot.summary ? { summary: withoutSession(run.snapshot.summary) } : {}),
        }
      : undefined,
    progress: run.progress,
    preview: run.preview,
    plan: run.plan
      ? { ...run.plan, parts: run.plan.parts.filter((part) => !part.traceUrl) }
      : undefined,
    receipts: run.receipts.filter(
      (receipt) =>
        !run.plan?.parts.find((part) => part.operationId === receipt.operationId)?.traceUrl,
    ),
    cancellationRequested: run.cancellationRequested,
    ...(run.privacy ? { privacy: run.privacy } : {}),
    ...(run.previousExternalMessageKey
      ? { previousExternalMessageKey: run.previousExternalMessageKey }
      : {}),
    ...(run.previousDeliveredMessageKeys?.length
      ? { previousDeliveredMessageKeys: run.previousDeliveredMessageKeys }
      : {}),
    ...(run.inboundFiles
      ? {
          inboundFiles: {
            ingested: run.inboundFiles.ingested.map(toIngestedFileView),
            skipped: run.inboundFiles.skipped,
          },
        }
      : {}),
  };
}

function sanitizeInlineLabel(value: string): string {
  return value
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function sanitizeSkippedFilename(raw: string): string {
  return sanitizeInlineLabel(basename(raw.replace(/\\/g, '/'))) || 'attachment';
}

function unreadableFilesFailureCode(run: ChannelRunRecord): ChannelRunFailureCode {
  const skipped = run.inboundFiles?.skipped ?? [];
  if (skipped.some((item) => item.reason === 'missing_scope')) {
    return 'inbound_files_missing_scope';
  }
  if (skipped.length > 0 && skipped.every((item) => item.reason === 'vision_disabled')) {
    return 'inbound_files_vision_disabled';
  }
  if (skipped.length > 0 && skipped.every((item) => item.reason === 'files_disabled')) {
    return 'inbound_files_disabled';
  }
  if (skipped.length > 0 && skipped.every((item) => item.reason === 'document_unsupported')) {
    return 'inbound_files_document_unsupported';
  }
  if (
    skipped.length > 0 &&
    skipped.every((item) => item.reason === 'too_large' || item.reason === 'total_limit')
  ) {
    return 'inbound_files_too_large';
  }
  if (skipped.length > 0 && skipped.every((item) => item.reason === 'unsupported_type')) {
    return 'inbound_files_unsupported_type';
  }
  return 'inbound_files_unreadable';
}

async function readBoundedRawBody(
  req: Request,
  maxBytes: number,
): Promise<{ buffer: Buffer } | { tooLarge: true }> {
  if (Buffer.isBuffer(req.body)) {
    return req.body.length > maxBytes ? { tooLarge: true } : { buffer: req.body };
  }
  if (req.readableEnded) {
    return { buffer: Buffer.alloc(0) };
  }
  if (req.destroyed) {
    throw new Error('Inbound file upload aborted');
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
      req.removeListener('close', onClose);
    };
    const done = (result: { buffer: Buffer } | { tooLarge: true }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        req.pause();
        done({ tooLarge: true });
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => done({ buffer: Buffer.concat(chunks, total) });
    const onError = (error: Error) => fail(error);
    const onAborted = () => fail(new Error('Inbound file upload aborted'));
    const onClose = () => {
      if (!req.complete) fail(new Error('Inbound file upload aborted'));
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
    req.on('close', onClose);
  });
}

export type ChannelRunHandlers = Record<
  | 'review'
  | 'submitReview'
  | 'cancel'
  | 'retry'
  | 'stopThread'
  | 'admit'
  | 'claim'
  | 'noticed'
  | 'tell'
  | 'shown'
  | 'post'
  | 'renew'
  | 'yieldLease'
  | 'advance'
  | 'uploadInboundFile'
  | 'skipInboundFile'
  | 'prepareResponse'
  | 'bindResponse'
  | 'plan'
  | 'planProgress'
  | 'beginProgress'
  | 'settleProgress'
  | 'reconcileProgress'
  | 'beginPreview'
  | 'settlePreview'
  | 'reconcileDelivery'
  | 'begin'
  | 'checkpointUpload'
  | 'artifact'
  | 'settle'
  | 'commit',
  RequestHandler
>;

/** How long after a run stopped its person is still told. */
const NOTICE_WINDOW_MS = 86_400_000;
/** The longest a message may wait for its run plus the longest the key of a run lasts, as the
 *  settings allow them. A run received before both can have no key, so nothing is said of it. */
const NOTICE_RECEIVED_MS = 14 * 86_400_000;
/** How long a new server looks for such runs on every claim: the time of a rolling update. */
const NOTICE_STARTUP_MS = 3_600_000;
/** How often it looks after that, unless it has seen such a run itself. */
const NOTICE_LOOK_MS = 60_000;

/** The person's memories stay out of an answer that others may read. Only a chat with the app itself,
 *  whose id starts with `D`, has no other readers. */
export const channelMemory = (run: Pick<ChannelRunRecord, 'admission'>): 'none' | undefined =>
  isDirectMessage(run) ? undefined : 'none';

const isDirectMessage = (run: Pick<ChannelRunRecord, 'admission'>): boolean =>
  run.admission.externalChannelId.startsWith('D');

/** Whether Slack confirmed this part of the answer where others read it. */
const isSent = ({ receipts }: ChannelRunRecord, id: string): boolean =>
  receipts.some(({ operationId, outcome }) => operationId === id && outcome === 'confirmed');

/** Whether Slack confirmed every required part of the answer where others read it. */
const isFullyPosted = (run: ChannelRunRecord): boolean =>
  run.plan != null &&
  run.plan.parts.every(({ operationId, required }) => !required || isSent(run, operationId));

/** The names of the answer's files that never reached the channel. */
const unsentFiles = (run: ChannelRunRecord): string[] =>
  run.plan?.parts
    .filter(({ kind, operationId }) => kind === 'artifact' && !isSent(run, operationId))
    .map(({ text }) => text) ?? [];

export async function hasChannelRunAuthority(
  channel: AgentChannelRecord,
  run: ChannelRunRecord,
  resolve: ChannelRunDependencies['resolvePrincipal'],
  options?: ChannelResolveOptions,
): Promise<boolean> {
  if (
    run.errorCode === 'channel_authority_changed' ||
    channel.status !== 'active' ||
    run.workspaceId !== channel.workspaceId
  )
    return false;
  const principal = await resolve(channel, run.admission.actor, options);
  return Boolean(
    principal &&
      principal.userId === run.principal.userId &&
      principal.channelRevision === run.principal.channelRevision &&
      principal.linkId === run.principal.linkId &&
      principal.linkRevision === run.principal.linkRevision,
  );
}

export function createChannelRunHandlers(deps: ChannelRunDependencies): ChannelRunHandlers {
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const nextLook = new Map<string, number>();
  const signInPage = `${(deps.publicBaseUrl ?? 'http://localhost:3080').replace(/\/+$/, '')}${BACKGROUND_SIGN_IN_PATH}`;
  /** Where the linked user signs in when a run may not act for them yet. Throws on an outage. */
  const missingSignIn = async (
    channel: AgentChannelRecord,
    { externalUserId }: ChannelRunAdmission['actor'],
    userId: string,
  ): Promise<string | null> => {
    try {
      await deps.requireSignIn?.(channel, externalUserId, userId);
      return null;
    } catch (error) {
      if (!(error instanceof BackgroundSignInRequiredError)) throw error;
      return signInPage;
    }
  };
  let warnedOutdated = false;
  const getLeaseMs = deps.getLeaseMs ?? (async () => deps.leaseMs ?? 60_000);
  async function hasAuthority(channel: AgentChannelRecord, run: ChannelRunRecord) {
    return hasChannelRunAuthority(channel, run, deps.resolvePrincipal);
  }
  /**
   * Whether an update stopped a run: a server from before it stops a held run whose key it does not
   * know. This server records `revokedAt` when a person loses a run, so rights that are given back
   * later do not turn that into an update. Rights and key must still hold, or nothing is said.
   */
  async function stoppedByUpdate(channel: AgentChannelRecord, run: ChannelRunRecord) {
    if (
      !isHeldLane(run.laneId) ||
      run.errorCode !== 'channel_authority_changed' ||
      run.revokedAt != null ||
      !run.execution?.apiKeyId
    )
      return false;
    const stillAllowed = await hasChannelRunAuthority(
      channel,
      { ...run, errorCode: undefined },
      deps.resolvePrincipal,
    );
    return stillAllowed && ((await deps.isCredentialCurrent?.(run)) ?? true);
  }
  /**
   * Answers a button press on a run that an update stopped, which is how the person hears of it.
   * The lease keeps a claim from telling them at the same time; the gateway that showed the answer
   * confirms it, and the next claim takes back what the run wrote.
   */
  async function stoppedPress(channel: AgentChannelRecord, run: ChannelRunRecord, res: Response) {
    if (!(await stoppedByUpdate(channel, run))) return false;
    nextLook.delete(channel.channelId);
    await deps.storage.leaseInterrupted(
      run.tenantId,
      channel.channelId,
      run.runId,
      now(),
      await getLeaseMs(),
    );
    res.status(409).json({ error: 'channel_run_interrupted' });
    return true;
  }
  /** Hands a claim the run whose person has to hear that an update stopped it. This and a button
   *  press are the only places that tell them; every other call only says that the run is over. */
  async function offerNotice(channel: AgentChannelRecord, res: Response): Promise<boolean> {
    const at = now();
    if (at - startedAt > NOTICE_STARTUP_MS && at < (nextLook.get(channel.channelId) ?? 0))
      return false;
    const stopped = await deps.storage.findInterrupted(
      channel.tenantId ?? '_',
      channel.channelId,
      { stopped: at - NOTICE_WINDOW_MS, received: at - NOTICE_RECEIVED_MS },
      at,
    );
    if (!stopped) {
      nextLook.set(channel.channelId, at + NOTICE_LOOK_MS);
      return false;
    }
    nextLook.delete(channel.channelId);
    const { tenantId, runId } = stopped;
    if (!(await stoppedByUpdate(channel, stopped))) {
      // Rights or key are gone by now: nothing is said of it, now or later.
      await deps.storage.settleInterrupted(tenantId, channel.channelId, runId, at, {
        cleared: true,
      });
      return false;
    }
    const leaseMs = await getLeaseMs();
    if (!(await deps.storage.leaseInterrupted(tenantId, channel.channelId, runId, at, leaseMs)))
      return false;
    const {
      snapshot: _answer,
      plan: _plan,
      inboundFiles: _files,
      ...run
    } = channelRunView(stopped);
    // With the whole text in the channel there is only a file that never followed left to say.
    const heard = stopped.notice?.toldAt != null;
    const posted = isFullyPosted(stopped);
    const unsent = !heard && posted ? unsentFiles(stopped) : [];
    res.json({
      interrupted: {
        run,
        ...((heard || posted) && { told: true as const }),
        ...(unsent.length && { unsent }),
      },
    } satisfies ChannelRunInterrupted);
    return true;
  }
  function conversationUrl(run: ChannelRunRecord): string | undefined {
    if (!deps.publicBaseUrl || !run.execution?.conversationId || !run.execution.responseId) return;
    try {
      return new URL(
        `c/${encodeURIComponent(run.execution.conversationId)}`,
        `${deps.publicBaseUrl.replace(/\/+$/, '')}/`,
      ).toString();
    } catch {
      return undefined;
    }
  }
  async function presentRun(
    channel: AgentChannelRecord,
    run: ChannelRunRecord,
  ): Promise<ChannelRunView> {
    const view = channelRunView(run);
    const link = conversationUrl(run);
    if (link) view.conversationUrl = link;
    if (
      run.snapshot?.status === 'failed' &&
      run.snapshot.failureCode === 'background_sign_in_required'
    )
      view.signInUrl = signInPage;
    let traceUrl: string | undefined;
    if (run.snapshot?.summary && deps.summarize) {
      try {
        traceUrl = (await deps.summarize(run, run.snapshot)).session?.url;
      } catch {
        /* Diagnostic metadata is optional; frozen business metrics remain available. */
      }
      if (traceUrl && view.snapshot?.summary)
        view.snapshot.summary = { ...view.snapshot.summary, session: { url: traceUrl } };
    }
    if (!(await hasAuthority(channel, run)))
      throw new ChannelDisclosureError('channel_authority_changed');
    if (run.plan) {
      const parts = run.plan.parts.filter((part) => !part.traceUrl || part.traceUrl === traceUrl);
      view.plan = { ...run.plan, parts };
      view.receipts = run.receipts.filter((receipt) =>
        parts.some((part) => part.operationId === receipt.operationId),
      );
    }
    return view;
  }
  /** Ends a refused run, unless all it lacks is Slack's answer about an app: that one waits. True
   * once it has ended. */
  async function retireAuthorityLost(
    channel: AgentChannelRecord,
    run: ChannelRunRecord,
    fence: Parameters<ChannelRunStorage['markAuthorityLost']>[1],
  ) {
    if (await hasChannelRunAuthority(channel, run, deps.resolvePrincipal, { unanswered: true }))
      return false;
    const stopped = await deps.storage.markAuthorityLost(run.tenantId, fence, now());
    if ((await deps.retireForAuthorityLoss(stopped)) !== 'stopped') return false;
    await deps.storage.finishAuthorityLost(run.tenantId, fence, now());
    return true;
  }
  const guarded = (handler: Parameters<ChannelServiceGuard>[0]) =>
    deps.guard(async (req, res, channel, config) => {
      res.set('Cache-Control', 'no-store');
      try {
        await handler(req, res, channel, config);
      } catch (error) {
        if (error instanceof ChannelDisclosureError) {
          res
            .status(error.code === 'channel_authority_changed' ? 403 : 409)
            .json({ error: error.code });
          return;
        }
        if (
          error instanceof ChannelRunConflict ||
          error instanceof ChannelArtifactError ||
          error instanceof ChannelExecutionError
        ) {
          res.status(409).json({ error: error.code });
          return;
        }
        throw error;
      }
    });
  async function bound(
    req: Request,
    res: Response,
    channel: AgentChannelRecord,
    rawFence: unknown,
  ) {
    const fence = fenceSchema.safeParse(rawFence);
    if (!fence.success || fence.data.runId !== req.params.runId) {
      res.status(400).json({ error: 'invalid_run_fence' });
      return null;
    }
    const run = await deps.storage.read(
      channel.tenantId ?? '_',
      channel.channelId,
      fence.data.runId,
    );
    if (!run) {
      res.status(404).json({ error: 'run_not_found' });
      return null;
    }
    if (!(await hasAuthority(channel, run))) {
      if (await stoppedByUpdate(channel, run)) {
        nextLook.delete(channel.channelId);
        res.status(409).json({ error: 'channel_run_interrupted' });
        return null;
      }
      await retireAuthorityLost(channel, run, fence.data);
      res.status(403).json({ error: 'channel_authority_changed' });
      return null;
    }
    return { run, fence: fence.data };
  }
  /**
   * `bound` for every step that writes where others read: a run that only its person may see, or
   * that nobody decided yet, gets none of them until the person posts it.
   */
  async function boundPublic(...args: Parameters<typeof bound>) {
    const binding = await bound(...args);
    if (binding && !isPublicRun(binding.run)) throw new ChannelRunConflict('private_run');
    return binding;
  }
  async function actionRun(
    req: Request,
    res: Response,
    channel: AgentChannelRecord,
    schema: typeof actionSchema = actionSchema,
  ) {
    const parsed = schema.strict().safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'invalid_run_action' });
      return;
    }
    const { actor, revision } = parsed.data;
    const run = await deps.storage.read(
      channel.tenantId ?? '_',
      channel.channelId,
      req.params.runId,
    );
    if (!run) {
      res.status(404).json({ error: 'run_not_found' });
      return;
    }
    if (
      !sameChannelRunActor(actor, run.admission.actor) ||
      (parsed.data.externalChannelId != null &&
        parsed.data.externalChannelId !== run.admission.externalChannelId) ||
      revision !== run.principal.channelRevision
    ) {
      res.status(403).json({ error: 'channel_action_forbidden' });
      return;
    }
    const principal = await deps.resolvePrincipal(channel, actor, { slide: true });
    if (
      !principal ||
      principal.userId !== run.principal.userId ||
      principal.channelRevision !== revision ||
      principal.linkId !== run.principal.linkId ||
      principal.linkRevision !== run.principal.linkRevision
    ) {
      res.status(403).json({ error: 'channel_authority_changed' });
      return;
    }
    return run;
  }
  return {
    stopThread: guarded(async (req, res, channel, config) => {
      const observedAt = now();
      const parsed = z
        .object({
          actor: actorSchema,
          externalThreadKey: id,
          externalChannelId: id,
          eventAt: z
            .number()
            .int()
            .positive()
            .max(observedAt + config.signatureToleranceSeconds * 1000),
        })
        .strict()
        .safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_run_action' });
        return;
      }
      const { actor, externalThreadKey, externalChannelId, eventAt } = parsed.data;
      if (!channelActorMatchesChannel(channel, actor)) {
        res.status(403).json({ error: 'channel_action_forbidden' });
        return;
      }
      const principal = await deps.resolvePrincipal(channel, actor, { slide: true });
      if (!principal) {
        res.status(403).json({ error: 'channel_authority_changed' });
        return;
      }
      const scope = {
        tenantId: channel.tenantId || '_',
        channelId: channel.channelId,
        agentId: channel.agentId,
        principal,
        admission: { actor, externalThreadKey, externalChannelId },
      };
      const observation = await deps.storage.observeThreadStop(scope, eventAt, observedAt);
      const run = observation?.run;
      if (!run || !(await hasAuthority(channel, run))) {
        res.json({ cancellationRequested: false });
        return;
      }
      const accepted = await deps.storage.requestCancel(scope, run.runId, {
        epoch: run.leaseEpoch,
        before: observation!.before,
      });
      res.status(accepted ? 202 : 200).json({ cancellationRequested: accepted });
    }),
    review: guarded(async (req, res, channel) => {
      const run = await actionRun(req, res, channel);
      if (!run || (await stoppedPress(channel, run, res))) return;
      if (
        !deps.publicBaseUrl ||
        run.cancellationRequested ||
        run.state !== 'requires_action' ||
        !run.execution ||
        (run.execution.protocol === 'responses' && !run.execution.responseId) ||
        !run.snapshot?.pendingAction ||
        run.snapshot.pendingAction.expiresAt <= now()
      ) {
        res.status(409).json({ error: 'run_action_unavailable' });
        return;
      }
      const url = new URL(
        run.execution.protocol === 'responses'
          ? `responses/${encodeURIComponent(run.execution.responseId!)}/review`
          : `c/${encodeURIComponent(run.execution.conversationId)}`,
        `${deps.publicBaseUrl.replace(/\/+$/, '')}/`,
      );
      const view =
        run.execution.protocol === 'responses' &&
        deps.interactive &&
        req.body.externalChannelId === run.admission.externalChannelId
          ? await deps.interactive.readInteractiveReview(
              {
                userId: run.principal.userId,
                tenantId: run.tenantId === '_' ? undefined : run.tenantId,
              },
              run.execution.responseId!,
            )
          : null;
      if (!(await hasAuthority(channel, run))) {
        res.status(403).json({ error: 'channel_authority_changed' });
        return;
      }
      const pending =
        view?.canSubmitDecision &&
        view.pendingAction?.actionId === run.snapshot.pendingAction.actionId
          ? view.pendingAction
          : undefined;
      res.json({
        url: url.toString(),
        actionId: run.snapshot.pendingAction.actionId,
        ...(pending ? { pendingAction: pending } : {}),
        ...(pending && view?.pendingDecision ? { pendingDecision: view.pendingDecision } : {}),
      });
    }),
    submitReview: guarded(async (req, res, channel) => {
      const run = await actionRun(req, res, channel, decisionSchema);
      if (!run || (await stoppedPress(channel, run, res))) return;
      if (
        !deps.interactive ||
        run.execution?.protocol !== 'responses' ||
        !run.execution.responseId ||
        run.cancellationRequested ||
        !req.body.externalChannelId
      ) {
        res.status(409).json({ error: 'run_action_unavailable' });
        return;
      }
      // The caller cannot select a principal or Response. Current run authority derives both.
      const result = await deps.interactive.submitInteractiveReview(
        { userId: run.principal.userId, tenantId: run.tenantId === '_' ? undefined : run.tenantId },
        run.execution.responseId,
        req.body.decision,
      );
      if (!result.ok) {
        res.status(result.status).json({ error: result.code });
        return;
      }
      res.status(202).json(result.receipt);
    }),
    cancel: guarded(async (req, res, channel) => {
      const run = await actionRun(req, res, channel);
      if (!run || (await stoppedPress(channel, run, res))) return;
      const accepted = await deps.storage.requestCancel(run, run.runId);
      res
        .status(accepted ? 202 : 409)
        .json(accepted ? { cancellationRequested: true } : { error: 'run_not_cancellable' });
    }),
    retry: guarded(async (req, res, channel) => {
      const run = await actionRun(req, res, channel);
      if (!run || (await stoppedPress(channel, run, res))) return;
      if (
        !req.body.externalChannelId ||
        run.workspaceId !== channel.workspaceId ||
        run.agentId !== channel.agentId ||
        run.state !== 'failed' ||
        run.snapshot?.status !== 'failed' ||
        !run.snapshot.retryable ||
        !allowsEvent(channel, run.admission.eventId)
      ) {
        res.status(409).json({ error: 'run_not_retryable' });
        return;
      }
      const result = await deps.storage.admit(
        {
          tenantId: channel.tenantId ?? '_',
          channelId: channel.channelId,
          agentId: channel.agentId,
          workspaceId: channel.workspaceId,
          principal: run.principal,
          admission: {
            ...run.admission,
            eventId: retryEventId({ eventId: run.admission.eventId, runId: run.runId }),
          },
        },
        now(),
      );
      res
        .status(result.duplicate ? 200 : 201)
        .json({ runId: result.run.runId, duplicate: result.duplicate });
    }),
    admit: guarded(async (req, res, channel) => {
      const parsed = admissionSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_channel_event' });
        return;
      }
      const admission = parsed.data;
      if (
        admission.files?.some(
          (item) => !validInboundDownloadUrl(item.downloadUrl, deps.allowLoopbackFileUrls === true),
        )
      ) {
        res.status(400).json({ error: 'invalid_channel_event' });
        return;
      }
      if (!channelActorMatchesChannel(channel, admission.actor)) {
        res.status(403).json({ error: 'channel_actor_mismatch' });
        return;
      }
      if (!allowsEvent(channel, admission.eventId)) {
        res.status(403).json({ error: 'channel_thread_context_disabled' });
        return;
      }
      const principal = await deps.resolvePrincipal(channel, admission.actor, { slide: true });
      if (!principal) {
        res.status(403).json({ error: 'channel_link_required' });
        return;
      }
      const signInUrl = await missingSignIn(channel, admission.actor, principal.userId);
      if (signInUrl) {
        res.status(403).json({ error: CHANNEL_SIGN_IN_REQUIRED, url: signInUrl });
        return;
      }
      const result = await deps.storage.admit(
        {
          tenantId: channel.tenantId ?? '_',
          channelId: channel.channelId,
          agentId: channel.agentId,
          workspaceId: channel.workspaceId,
          principal,
          admission,
        },
        now(),
      );
      res
        .status(result.duplicate ? 200 : 201)
        .json({ runId: result.run.runId, duplicate: result.duplicate });
    }),
    claim: guarded(async (req, res, channel) => {
      const parsed = z
        .object({ owner: id, private: z.literal(true).optional() })
        .strict()
        .safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_run_claim' });
        return;
      }
      if (!parsed.data.private) {
        if (!warnedOutdated)
          deps.warn?.(
            'The Slack gateway is older than this LibreChat server and would post private answers in the channel. Messages from Slack wait until the gateway runs the same version as the server: update the gateway.',
          );
        warnedOutdated = true;
        res.status(409).json({ error: 'gateway_outdated' });
        return;
      }
      if (isSlackAppUnanswered(channel)) {
        res.status(204).end();
        return;
      }
      if (await offerNotice(channel, res)) return;
      let run = await deps.storage.claim(
        channel.tenantId ?? '_',
        channel.channelId,
        parsed.data.owner,
        now(),
        await getLeaseMs(),
      );
      if (!run) {
        res.status(204).end();
        return;
      }
      if (!(await hasAuthority(channel, run))) {
        // Found pending: it is finished here, and the next claim tells the person.
        if (await stoppedByUpdate(channel, run)) nextLook.delete(channel.channelId);
        const ended = await retireAuthorityLost(channel, run, {
          runId: run.runId,
          owner: run.leaseOwner!,
          epoch: run.leaseEpoch,
        });
        if (ended && run.privacy?.postedAt != null)
          res.json({ unposted: { admission: run.admission } } satisfies ChannelRunUnposted);
        else res.status(204).end();
        return;
      }
      const fence = { runId: run.runId, owner: run.leaseOwner!, epoch: run.leaseEpoch };
      run = await deps.storage.decidePrivacy(
        run.tenantId,
        fence,
        now(),
        async (undecided, conversationId) =>
          isDirectMessage(undecided) ? false : deps.usesOwnAccess(undecided, conversationId),
      );
      res.json({
        run: await presentRun(channel, run),
        fence,
        leaseExpiresAt: run.leaseExpiresAt,
      } satisfies ChannelRunLease);
    }),
    noticed: guarded(async (req, res, channel) => {
      const parsed = noticedBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_run_notice' });
        return;
      }
      await deps.storage.settleInterrupted(
        channel.tenantId ?? '_',
        channel.channelId,
        req.params.runId,
        now(),
        parsed.data,
      );
      res.status(204).end();
    }),
    tell: guarded(async (req, res, channel) => {
      const parsed = fenceBody.safeParse(req.body);
      const binding = await bound(req, res, channel, parsed.success ? parsed.data.fence : null);
      if (!binding) return;
      res.json({
        told: await deps.storage.tellPrivately(channel.tenantId ?? '_', binding.fence, now()),
      });
    }),
    shown: guarded(async (req, res, channel) => {
      const parsed = shownBody.safeParse(req.body);
      const binding = await bound(req, res, channel, parsed.success ? parsed.data.fence : null);
      if (!binding || !parsed.success) return;
      const { delivered } = parsed.data;
      const run = await deps.storage.finishPrivate(
        channel.tenantId ?? '_',
        binding.fence,
        now(),
        delivered,
      );
      if (!delivered)
        deps.warn?.(
          'Slack took a private answer neither in the channel nor as a direct message. The person finds it in their LibreChat chats.',
          { channelId: channel.channelId, runId: run.runId },
        );
      res.json(await presentRun(channel, run));
    }),
    post: guarded(async (req, res, channel) => {
      const run = await actionRun(req, res, channel, postSchema);
      if (!run || (await stoppedPress(channel, run, res))) return;
      assertNotStopped(run);
      const state = channelPostState(run);
      const missing = state === 'ready' && deps.artifacts ? await deps.artifacts.missing(run) : [];
      if (missing.length && !req.body.withoutFiles) {
        res.json({
          run: await presentRun(channel, run),
          missing: missing.map((part) => part.text),
        });
        return;
      }
      const result =
        state === 'ready'
          ? await deps.storage.postPrivate(
              run.tenantId,
              channel.channelId,
              run.runId,
              now(),
              missing.map((part) => part.operationId),
            )
          : state;
      if (result !== 'posting') {
        res.status(409).json({ error: POST_REFUSALS[result] });
        return;
      }
      const posting = await deps.storage.read(run.tenantId, channel.channelId, run.runId);
      if (!posting) throw new Error('Posted run is gone');
      res.status(202).json({ run: await presentRun(channel, posting) });
    }),
    renew: guarded(async (req, res, channel) => {
      const parsed = fenceBody.safeParse(req.body);
      const binding = await bound(req, res, channel, parsed.success ? parsed.data.fence : null);
      if (!binding) return;
      const at = now();
      const leaseMs = await getLeaseMs();
      if (!(await deps.storage.renew(channel.tenantId ?? '_', binding.fence, at, leaseMs))) {
        res.status(409).json({ error: 'stale_fence' });
        return;
      }
      res.json({
        fence: binding.fence,
        leaseExpiresAt: at + leaseMs,
      } satisfies ChannelRunLeaseRenewal);
    }),
    yieldLease: guarded(async (req, res, channel) => {
      const parsed = fenceBody.safeParse(req.body);
      const binding = await bound(req, res, channel, parsed.success ? parsed.data.fence : null);
      if (!binding) return;
      if (
        !(await deps.storage.yieldLease(
          channel.tenantId ?? '_',
          channel.channelId,
          binding.fence,
          now(),
        ))
      ) {
        res.status(409).json({ error: 'run_yield_unavailable' });
        return;
      }
      res.status(204).end();
    }),
    uploadInboundFile: guarded(async (req, res, channel) => {
      if (!req.is('application/octet-stream')) {
        res.status(415).json({ error: 'unsupported_media_type' });
        return;
      }
      const externalFileId = id.safeParse(req.get('x-channel-external-file-id'));
      const epochRaw = req.get('x-channel-fence-epoch');
      const epoch = epochRaw && /^\d+$/.test(epochRaw) ? Number(epochRaw) : NaN;
      const binding = await bound(req, res, channel, {
        runId: req.params.runId,
        owner: req.get('x-channel-fence-owner'),
        epoch,
      });
      if (!binding) return;
      if (!externalFileId.success) {
        res.status(400).json({ error: 'invalid_inbound_file' });
        return;
      }
      const leased =
        binding.run.leaseOwner === binding.fence.owner &&
        binding.run.leaseEpoch === binding.fence.epoch &&
        binding.run.leaseExpiresAt > now();
      if (!leased) {
        res.status(409).json({ error: 'stale_fence' });
        return;
      }
      if (binding.run.state !== 'queued' || binding.run.execution || binding.run.plan) {
        res.status(409).json({ error: 'invalid_transition' });
        return;
      }
      const ref = binding.run.admission.files?.find(
        (item) => item.externalFileId === externalFileId.data,
      );
      if (!ref) {
        res.status(404).json({ error: 'inbound_file_not_found' });
        return;
      }
      const existingIngested = binding.run.inboundFiles?.ingested.find(
        (item) => item.externalFileId === ref.externalFileId,
      );
      if (existingIngested) {
        res.json({
          status: 'ingested',
          file: toIngestedFileView(existingIngested),
          run: await presentRun(channel, binding.run),
        });
        return;
      }
      const existingSkipped = binding.run.inboundFiles?.skipped.find(
        (item) => item.externalFileId === ref.externalFileId,
      );
      if (existingSkipped) {
        res.json({
          status: 'skipped',
          skipped: existingSkipped,
          run: await presentRun(channel, binding.run),
        });
        return;
      }
      const recordSkip = async (
        reason: 'files_disabled' | 'too_large' | 'invalid_content',
      ): Promise<void> => {
        const skipped = {
          externalFileId: ref.externalFileId,
          filename: sanitizeSkippedFilename(ref.filename),
          reason,
        };
        const updated = await deps.storage.recordInboundFile(
          channel.tenantId ?? '_',
          binding.fence,
          { kind: 'skipped', skipped },
          now(),
        );
        const recordedIngested = updated.inboundFiles?.ingested.find(
          (item) => item.externalFileId === ref.externalFileId,
        );
        if (recordedIngested) {
          res.json({
            status: 'ingested',
            file: toIngestedFileView(recordedIngested),
            run: await presentRun(channel, updated),
          });
          return;
        }
        res.json({
          status: 'skipped',
          skipped:
            updated.inboundFiles?.skipped.find(
              (item) => item.externalFileId === ref.externalFileId,
            ) ?? skipped,
          run: await presentRun(channel, updated),
        });
      };
      if (!deps.inboundFiles) {
        await recordSkip('files_disabled');
        return;
      }
      const contentLengthHeader = req.get('content-length');
      if (contentLengthHeader != null) {
        const declaredLength = Number(contentLengthHeader);
        if (Number.isFinite(declaredLength) && declaredLength > CHANNEL_INBOUND_MAX_FILE_BYTES) {
          await recordSkip('too_large');
          return;
        }
      }
      const body = await readBoundedRawBody(req, CHANNEL_INBOUND_MAX_FILE_BYTES);
      if ('tooLarge' in body) {
        await recordSkip('too_large');
        return;
      }
      const outcome = await deps.inboundFiles.ingest(binding.run, ref, body.buffer);
      let cleanupDecision: 'keep' | 'delete' | 'verify' = 'delete';
      try {
        if (!(await hasAuthority(channel, binding.run))) {
          await retireAuthorityLost(channel, binding.run, binding.fence);
          res.status(403).json({ error: 'channel_authority_changed' });
          return;
        }
        cleanupDecision = 'verify';
        let updated: ChannelRunRecord;
        try {
          updated = await deps.storage.recordInboundFile(
            channel.tenantId ?? '_',
            binding.fence,
            outcome.status === 'ingested'
              ? {
                  kind: 'ingested',
                  file: outcome.file,
                  ...(outcome.limits ? { limits: outcome.limits } : {}),
                }
              : { kind: 'skipped', skipped: outcome.skipped },
            now(),
          );
        } catch (error) {
          if (error instanceof ChannelRunConflict) {
            cleanupDecision = 'delete';
          }
          throw error;
        }
        const recordedIngested = updated.inboundFiles?.ingested.find(
          (item) => item.externalFileId === ref.externalFileId,
        );
        if (recordedIngested) {
          cleanupDecision =
            outcome.status === 'ingested' &&
            (!outcome.file.fileId || recordedIngested.fileId === outcome.file.fileId)
              ? 'keep'
              : 'delete';
          res.json({
            status: 'ingested',
            file: toIngestedFileView(recordedIngested),
            run: await presentRun(channel, updated),
          });
          return;
        }
        cleanupDecision = 'delete';
        const recordedSkipped = updated.inboundFiles?.skipped.find(
          (item) => item.externalFileId === ref.externalFileId,
        ) ?? {
          externalFileId: ref.externalFileId,
          filename: sanitizeSkippedFilename(ref.filename),
          reason: 'total_limit' as const,
        };
        res.json({
          status: 'skipped',
          skipped: recordedSkipped,
          run: await presentRun(channel, updated),
        });
      } finally {
        if (outcome.status === 'ingested' && outcome.cleanup && cleanupDecision !== 'keep') {
          let shouldDelete = cleanupDecision === 'delete';
          if (cleanupDecision === 'verify') {
            try {
              const latest = await deps.storage.read(
                channel.tenantId ?? '_',
                channel.channelId,
                binding.run.runId,
              );
              shouldDelete = !latest?.inboundFiles?.ingested.some(
                (item) =>
                  item.externalFileId === ref.externalFileId && item.fileId === outcome.file.fileId,
              );
            } catch {
              // Preserve the uploaded file when the post-failure read is also ambiguous.
              shouldDelete = false;
            }
          }
          if (shouldDelete) {
            await outcome.cleanup().catch(() => {});
          }
        }
      }
    }),
    skipInboundFile: guarded(async (req, res, channel) => {
      const parsed = skipInboundFileBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_inbound_file' });
        return;
      }
      const binding = await bound(req, res, channel, parsed.data.fence);
      if (!binding) return;
      if (binding.run.state !== 'queued' || binding.run.execution || binding.run.plan) {
        res.status(409).json({ error: 'invalid_transition' });
        return;
      }
      const ref = binding.run.admission.files?.find(
        (item) => item.externalFileId === parsed.data.externalFileId,
      );
      if (!ref) {
        res.status(404).json({ error: 'inbound_file_not_found' });
        return;
      }
      const skipped = {
        externalFileId: ref.externalFileId,
        filename: sanitizeSkippedFilename(ref.filename),
        reason: parsed.data.reason,
      };
      const updated = await deps.storage.recordInboundFile(
        channel.tenantId ?? '_',
        binding.fence,
        { kind: 'skipped', skipped },
        now(),
      );
      const recordedIngested = updated.inboundFiles?.ingested.find(
        (item) => item.externalFileId === ref.externalFileId,
      );
      if (recordedIngested) {
        res.json({
          status: 'ingested',
          file: toIngestedFileView(recordedIngested),
          run: await presentRun(channel, updated),
        });
        return;
      }
      res.json({
        status: 'skipped',
        skipped:
          updated.inboundFiles?.skipped.find(
            (item) => item.externalFileId === ref.externalFileId,
          ) ?? skipped,
        run: await presentRun(channel, updated),
      });
    }),
    prepareResponse: guarded(async (req, res, channel) => {
      const parsed = prepareResponseBody.safeParse(req.body);
      const binding = await bound(req, res, channel, parsed.success ? parsed.data.fence : null);
      if (!binding || !parsed.success) return;
      const { actor } = binding.run.admission;
      const profile =
        binding.run.execution || binding.run.cancellationRequested
          ? undefined
          : deps.readSlackProfile?.(channel, actor.externalUserId);
      let viewedChannelId: string | null | undefined;
      if (
        !binding.run.execution &&
        binding.run.admission.externalChannelId.startsWith('D') &&
        deps.assistantContext
      ) {
        try {
          const contextRecord = await deps.assistantContext.read(
            {
              tenantId: channel.tenantId ?? '_',
              channelId: channel.channelId,
              teamId: binding.run.admission.actor.teamId,
              externalUserId: binding.run.admission.actor.externalUserId,
              externalThreadKey: binding.run.admission.externalThreadKey,
            },
            now(),
          );
          if (
            contextRecord &&
            contextRecord.userId === binding.run.principal.userId &&
            contextRecord.viewedChannelId &&
            contextRecord.viewedChannelId !== binding.run.admission.externalChannelId &&
            (!contextRecord.viewedTeamId ||
              contextRecord.viewedTeamId === binding.run.admission.actor.teamId)
          ) {
            viewedChannelId = contextRecord.viewedChannelId;
          } else {
            viewedChannelId = null;
          }
        } catch {
          // Optional split-view metadata must not block a user run.
        }
      }
      const threadText =
        !binding.run.execution && allowsThreadText(channel, parsed.data.ownThreadText)
          ? parsed.data.threadContext
          : undefined;
      const threadContext =
        threadText && deps.text ? await deps.text.replace(binding.run, threadText) : threadText;
      const timezone = (await profile)?.timezone;
      const executionContext =
        threadContext || timezone || viewedChannelId !== undefined
          ? {
              ...(timezone ? { timezone } : {}),
              ...(threadContext ? { threadContext } : {}),
              ...(viewedChannelId !== undefined ? { viewedChannelId } : {}),
            }
          : undefined;
      let run = await deps.storage.prepareExecution(
        channel.tenantId ?? '_',
        binding.fence,
        now(),
        executionContext,
      );
      if (!run.execution || run.execution.deliveryKey || run.execution.enqueueAttemptedAt) {
        res.status(409).json({ error: 'execution_protocol_conflict' });
        return;
      }
      if (
        !run.cancellationRequested &&
        !run.execution.apiKeyId &&
        !run.execution.responseId &&
        !run.admission.input.trim() &&
        (run.admission.files?.length ?? 0) > 0 &&
        (run.inboundFiles?.ingested.length ?? 0) === 0
      ) {
        const settled = await deps.storage.finishUnreadableInboundFiles(
          channel.tenantId ?? '_',
          binding.fence,
          unreadableFilesFailureCode(run),
          now(),
        );
        res.json({
          settled: await presentRun(channel, settled),
        } satisfies ChannelResponsePreparation);
        return;
      }
      // Already closed without a Response, but its reply was not planned yet.
      if (
        !run.cancellationRequested &&
        !run.execution.responseId &&
        run.state === 'delivering' &&
        run.snapshot?.failureCode
      ) {
        res.json({
          settled: await presentRun(channel, run),
          ...(run.snapshot.failureCode === 'background_sign_in_required' && {
            signInUrl: signInPage,
          }),
        } satisfies ChannelResponsePreparation);
        return;
      }
      const refused =
        parsed.data.refused ??
        (lacksText(run) && !run.execution.responseId ? 'content_blocked' : undefined);
      const ending = run.cancellationRequested || refused != null;
      let unstarted = ending && !run.execution.apiKeyId;
      if (ending && run.execution.apiKeyId && !run.execution.responseId) {
        const recovered = await deps.storage.recoverResponse(
          channel.tenantId ?? '_',
          binding.fence,
          now(),
        );
        if (recovered) run = recovered;
        else {
          await deps.retireCredential?.(run);
          unstarted = true;
        }
      }
      if (unstarted) {
        const settled = await deps.storage.finishUnstartedResponse(
          channel.tenantId ?? '_',
          binding.fence,
          now(),
          refused,
        );
        res.json({
          settled: await presentRun(channel, settled),
          ...(settled.snapshot?.failureCode === 'background_sign_in_required' && {
            signInUrl: signInPage,
          }),
        } satisfies ChannelResponsePreparation);
        return;
      }
      if (
        !run.execution?.apiKeyId &&
        !run.execution?.responseId &&
        deps.getMaxWaitMs &&
        now() - run.receivedAt > (await deps.getMaxWaitMs())
      ) {
        const settled = await deps.storage.finishUnstartedResponse(
          channel.tenantId ?? '_',
          binding.fence,
          now(),
          'waited_too_long',
        );
        res.json({
          settled: await presentRun(channel, settled),
        } satisfies ChannelResponsePreparation);
        return;
      }
      /** It ended after the message was admitted. Nothing has run, so the message ends here. */
      const signInUrl = run.execution?.apiKeyId
        ? null
        : await missingSignIn(channel, run.admission.actor, run.principal.userId);
      if (signInUrl) {
        const settled = await deps.storage.finishUnstartedResponse(
          channel.tenantId ?? '_',
          binding.fence,
          now(),
          'background_sign_in_required',
        );
        res.json({
          settled: await presentRun(channel, settled),
          ...(settled.snapshot?.failureCode === 'background_sign_in_required' && {
            signInUrl,
          }),
        } satisfies ChannelResponsePreparation);
        return;
      }
      if (!deps.responseCredential) {
        res.status(503).json({ error: 'response_credential_unavailable' });
        return;
      }
      const apiKey = await deps.responseCredential(run);
      if (!(await hasAuthority(channel, run))) {
        res.status(403).json({ error: 'channel_authority_changed' });
        return;
      }
      const memory = channelMemory(run);
      res.json({
        apiKey,
        requestKey: `channel:${run.runId}`,
        responseId: run.execution!.responseId,
        request: {
          model: run.agentId,
          input: buildChannelResponseInput(run),
          background: true,
          store: true,
          ...(run.execution!.parentMessageId === '00000000-0000-0000-0000-000000000000'
            ? {}
            : { previous_response_id: run.execution!.parentMessageId }),
          ...(run.execution!.timezone ? { timezone: run.execution!.timezone } : {}),
          ...(memory && { memory }),
        },
      } satisfies ChannelResponsePreparation);
    }),
    bindResponse: guarded(async (req, res, channel) => {
      const parsed = z.object({ fence: fenceSchema, responseId: id }).strict().safeParse(req.body);
      const binding = await bound(req, res, channel, parsed.success ? parsed.data.fence : null);
      if (!binding || !parsed.success) return;
      const run = await deps.storage.bindResponse(
        channel.tenantId ?? '_',
        binding.fence,
        parsed.data.responseId,
        now(),
      );
      res.json(await presentRun(channel, run));
    }),
    advance: guarded(async (req, res, channel) => {
      const parsed = fenceBody.safeParse(req.body);
      const binding = await bound(req, res, channel, parsed.success ? parsed.data.fence : null);
      if (!binding) return;
      const { fence } = binding;
      let run = binding.run;
      if (run.plan || ['delivered', 'failed', 'cancelled'].includes(run.state)) {
        res.json(await presentRun(channel, run));
        return;
      }
      run = await deps.storage.prepareExecution(channel.tenantId ?? '_', fence, now());
      const result = await deps.advance(run);
      if (deps.artifacts && result.snapshot.status === 'completed') {
        try {
          const projection = await deps.artifacts.list(run, result.snapshot);
          result.snapshot.artifacts = projection.artifacts;
          result.snapshot.artifactsUnavailable = projection.unavailable;
        } catch {
          result.snapshot.artifactsUnavailable = true;
        }
      }
      if (!(await hasAuthority(channel, run))) {
        await retireAuthorityLost(channel, run, fence);
        res.status(403).json({ error: 'channel_authority_changed' });
        return;
      }
      if (run.snapshot?.summary) result.snapshot.summary = run.snapshot.summary;
      else if (
        deps.summarize &&
        ['completed', 'failed', 'cancelled'].includes(result.snapshot.status)
      ) {
        try {
          result.snapshot.summary = await deps.summarize(run, result.snapshot);
        } catch {
          // Optional accounting/trace metadata must not withhold a valid answer.
          delete result.snapshot.summary;
        }
        if (!(await hasAuthority(channel, run))) {
          await retireAuthorityLost(channel, run, fence);
          res.status(403).json({ error: 'channel_authority_changed' });
          return;
        }
      }
      /* A cancelled reply that left text also opens the conversation, and the lane continues from
       * it, so the next turn is no longer the root and could not stamp the mark. */
      const { status, text } = result.snapshot;
      const answered = status === 'completed' || (status === 'cancelled' && Boolean(text));
      if (answered && run.snapshot?.status !== status) await deps.stampProvenance?.(run);
      run = await deps.storage.saveSnapshot(
        channel.tenantId ?? '_',
        fence,
        result.snapshot,
        now(),
        result.generationCreatedAt,
      );
      const view = await presentRun(channel, run);
      if (run.state === 'requires_action' && !isPublicRun(run))
        view.waiting = await deps.storage.countWaiting(run);
      /** A private run shows nothing of itself before its answer, so none of it leaves the server. */
      if (isPublicRun(run) && !run.plan) {
        if (result.live && run.state === 'executing') view.live = result.live;
        if (result.tasks?.length) view.tasks = result.tasks;
      }
      res.json(view);
    }),
    plan: guarded(async (req, res, channel) => {
      const parsed = planBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_delivery_plan' });
        return;
      }
      const binding = await bound(req, res, channel, parsed.data.fence);
      if (!binding) return;
      assertNotStopped(binding.run);
      if (
        parsed.data.plan.parts.some(
          (part) =>
            part.kind === 'artifact' &&
            !binding.run.snapshot?.artifacts?.some(
              (artifact) => artifact.artifactId === part.artifactId,
            ),
        )
      ) {
        res.status(400).json({ error: 'invalid_artifact_reference' });
        return;
      }
      const currentView = await presentRun(channel, binding.run);
      if (
        parsed.data.plan.parts.some(
          (part) => part.traceUrl && part.traceUrl !== currentView.snapshot?.summary?.session?.url,
        )
      )
        throw new ChannelDisclosureError('trace_unavailable');
      res.json(
        await presentRun(
          channel,
          await deps.storage.savePlan(
            channel.tenantId ?? '_',
            binding.fence,
            parsed.data.plan,
            now(),
          ),
        ),
      );
    }),
    planProgress: guarded(async (req, res, channel) => {
      const parsed = progressPlanBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_progress_plan' });
        return;
      }
      const binding = await boundPublic(req, res, channel, parsed.data.fence);
      if (!binding) return;
      const { revision, rendererVersion, text } = parsed.data;
      res.json(
        await presentRun(
          channel,
          await deps.storage.planProgress(
            channel.tenantId ?? '_',
            binding.fence,
            { revision, rendererVersion, text },
            now(),
          ),
        ),
      );
    }),
    beginProgress: guarded(async (req, res, channel) => {
      const parsed = progressBeginBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_progress_operation' });
        return;
      }
      const binding = await boundPublic(req, res, channel, parsed.data.fence);
      if (!binding) return;
      res.json(
        await presentRun(
          channel,
          await deps.storage.beginProgress(
            channel.tenantId ?? '_',
            binding.fence,
            parsed.data.revision,
            now(),
          ),
        ),
      );
    }),
    settleProgress: guarded(async (req, res, channel) => {
      const parsed = progressSettleBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_progress_receipt' });
        return;
      }
      const binding = await bound(req, res, channel, parsed.data.fence);
      if (!binding) return;
      const key = parsed.data.receipt.externalMessageKey;
      if (key && !key.startsWith(`${binding.run.admission.externalChannelId}:`)) {
        res.status(400).json({ error: 'delivery_destination_mismatch' });
        return;
      }
      res.json(
        await presentRun(
          channel,
          await deps.storage.settleProgress(
            channel.tenantId ?? '_',
            binding.fence,
            { ...parsed.data.receipt, revision: parsed.data.revision },
            now(),
          ),
        ),
      );
    }),
    beginPreview: guarded(async (req, res, channel) => {
      const parsed = previewBeginBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_preview_operation' });
        return;
      }
      const binding = await boundPublic(req, res, channel, parsed.data.fence);
      if (!binding) return;
      res.json(
        await presentRun(
          channel,
          await deps.storage.beginPreview(channel.tenantId ?? '_', binding.fence, now()),
        ),
      );
    }),
    settlePreview: guarded(async (req, res, channel) => {
      const parsed = previewSettleBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_preview_receipt' });
        return;
      }
      const binding = await bound(req, res, channel, parsed.data.fence);
      if (!binding) return;
      const key = parsed.data.receipt.externalMessageKey;
      if (key && !key.startsWith(`${binding.run.admission.externalChannelId}:`)) {
        res.status(400).json({ error: 'delivery_destination_mismatch' });
        return;
      }
      res.json(
        await presentRun(
          channel,
          await deps.storage.settlePreview(
            channel.tenantId ?? '_',
            binding.fence,
            parsed.data.receipt,
            now(),
          ),
        ),
      );
    }),
    reconcileProgress: guarded(async (req, res, channel) => {
      const parsed = reconcileProgressBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_progress_receipt' });
        return;
      }
      const binding = await bound(req, res, channel, parsed.data.fence);
      if (!binding) return;
      if (
        !parsed.data.receipt.externalMessageKey.startsWith(
          `${binding.run.admission.externalChannelId}:`,
        )
      ) {
        res.status(400).json({ error: 'delivery_destination_mismatch' });
        return;
      }
      res.json(
        await presentRun(
          channel,
          await deps.storage.reconcileProgress(
            channel.tenantId ?? '_',
            binding.fence,
            {
              revision: parsed.data.revision,
              attempts: parsed.data.receipt.attempts,
              externalMessageKey: parsed.data.receipt.externalMessageKey,
            },
            now(),
          ),
        ),
      );
    }),
    begin: guarded(async (req, res, channel) => {
      const parsed = beginBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_delivery_operation' });
        return;
      }
      const binding = await boundPublic(req, res, channel, parsed.data.fence);
      if (!binding) return;
      const part = binding.run.plan?.parts.find(
        (item) => item.operationId === parsed.data.operationId,
      );
      if (
        part?.traceUrl &&
        !(await presentRun(channel, binding.run)).plan?.parts.some(
          (item) => item.operationId === part.operationId,
        )
      )
        throw new ChannelDisclosureError('trace_unavailable');
      res.json(
        await presentRun(
          channel,
          await deps.storage.beginDelivery(
            channel.tenantId ?? '_',
            binding.fence,
            parsed.data.operationId,
            now(),
          ),
        ),
      );
    }),
    checkpointUpload: guarded(async (req, res, channel) => {
      const parsed = uploadBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_upload_checkpoint' });
        return;
      }
      const binding = await boundPublic(req, res, channel, parsed.data.fence);
      if (!binding) return;
      res.json(
        await presentRun(
          channel,
          await deps.storage.checkpointUpload(
            channel.tenantId ?? '_',
            binding.fence,
            parsed.data.operationId,
            parsed.data.attempts,
            parsed.data.upload,
            now(),
          ),
        ),
      );
    }),
    artifact: guarded(async (req, res, channel) => {
      const parsed = fenceBody.safeParse(req.body);
      const binding = await boundPublic(
        req,
        res,
        channel,
        parsed.success ? parsed.data.fence : null,
      );
      if (!binding) return;
      const leased = (run: ChannelRunRecord) =>
        run.leaseOwner === binding.fence.owner &&
        run.leaseEpoch === binding.fence.epoch &&
        run.leaseExpiresAt > now();
      if (!leased(binding.run)) {
        res.status(409).json({ error: 'stale_fence' });
        return;
      }
      if (!deps.artifacts) {
        res.status(404).json({ error: 'artifact_unavailable' });
        return;
      }
      const content = await deps.artifacts.content(binding.run, req.params.artifactId);
      const refreshed = await boundPublic(req, res, channel, binding.fence);
      if (!refreshed) return;
      if (!leased(refreshed.run)) {
        res.status(409).json({ error: 'stale_fence' });
        return;
      }
      res.set('X-Artifact-Filename', encodeURIComponent(content.descriptor.filename));
      res.set('X-Artifact-Media-Type', content.descriptor.mediaType);
      res.set('X-Artifact-SHA256', content.descriptor.sha256);
      res.type('application/octet-stream').send(content.bytes);
    }),
    settle: guarded(async (req, res, channel) => {
      const parsed = settleBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_delivery_receipt' });
        return;
      }
      const binding = await bound(req, res, channel, parsed.data.fence);
      if (!binding) return;
      const key = parsed.data.receipt.externalMessageKey;
      if (key && !key.startsWith(`${binding.run.admission.externalChannelId}:`)) {
        res.status(400).json({ error: 'delivery_destination_mismatch' });
        return;
      }
      res.json(
        await presentRun(
          channel,
          await deps.storage.settleDelivery(
            channel.tenantId ?? '_',
            binding.fence,
            parsed.data.receipt,
            now(),
          ),
        ),
      );
    }),
    reconcileDelivery: guarded(async (req, res, channel) => {
      const parsed = reconcileDeliveryBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_delivery_receipt' });
        return;
      }
      const binding = await bound(req, res, channel, parsed.data.fence);
      if (!binding) return;
      const key = parsed.data.receipt.externalMessageKey;
      if (key && !key.startsWith(`${binding.run.admission.externalChannelId}:`)) {
        res.status(400).json({ error: 'delivery_destination_mismatch' });
        return;
      }
      res.json(
        await presentRun(
          channel,
          await deps.storage.reconcileDelivery(
            channel.tenantId ?? '_',
            binding.fence,
            parsed.data.receipt,
            now(),
          ),
        ),
      );
    }),
    commit: guarded(async (req, res, channel) => {
      const parsed = fenceBody.safeParse(req.body);
      const binding = await boundPublic(
        req,
        res,
        channel,
        parsed.success ? parsed.data.fence : null,
      );
      if (!binding) return;
      res.json(
        await presentRun(
          channel,
          await deps.storage.commitDelivery(channel.tenantId ?? '_', binding.fence, now()),
        ),
      );
    }),
  };
}
