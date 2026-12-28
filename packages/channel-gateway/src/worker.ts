import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  CHANNEL_INBOUND_MAX_FILE_BYTES,
  CHANNEL_PREVIEW_RENDERER,
  channelPreviewConfigSchema,
} from 'librechat-data-provider';
import type {
  ChannelDeliveryReceipt,
  ChannelRunTaskStatus,
  ChannelInboundFileRef,
  ChannelInboundFileSkipReason,
  ChannelRunActivity,
  ChannelDeliveryPart,
  ChannelRunPreview,
  ChannelRunView,
  ChannelRunInterrupted,
  ChannelRunFence,
} from 'librechat-data-provider';
import type { Lease, Logger, ChannelBundle, ResponseGrant, ResponsePreparation } from './types';
import type { SlackStreamChunk } from './slack';
import type { GatewayConfig } from './config';
import {
  PRIVATE_TEXTS,
  QUIET_MS,
  accessLost,
  filesLeft,
  isHidden,
  postFailed,
  privateAnswer,
  tooLong,
  updateStopped,
} from './private';
import {
  privateReason,
  artifactParts,
  durableSlackMessage,
  makeSlackPlan,
  streamFinalization,
  supportedRenderer,
} from './render';
import {
  Previews,
  buildTaskChunks,
  formatTaskTitle,
  previewText,
  previewRefusal,
  PREVIEW_LIFETIME_MS,
} from './preview';
import {
  buildHydratedThreadContext,
  fetchThreadMessages,
  formatThreadTranscript,
} from './threadContext';
import { deliverNotice, redirect, refusal, sendNotice, sendPrivate } from './notice';
import { FILE_REFUSALS, ServiceError, lastingRefusal } from './transport';
import { approvalCardMessage, simpleToolApproval } from './review';
import { SlackClient, SlackWriteError } from './slack';
import { safePrivateURL } from './identity';
import { ChannelClient } from './client';

const progressRenderer = 'slack-progress-v1';
const CLEANUP_MS = 2000;
const workingText = ':hourglass_flowing_sand: Working…';
/** What the status message says when LibreChat does not start a run yet, by the code it gives. */
const waitingTexts = new Map([
  [
    'concurrent_runs_exceeded',
    ':hourglass_flowing_sand: Waiting: you already have the most requests running. This one starts when another finishes.',
  ],
  [
    'rate_limit_exceeded',
    ':hourglass_flowing_sand: Waiting: you sent many requests in a short time. This one starts by itself soon.',
  ],
]);
const terminalStates = new Set(['delivered', 'failed', 'cancelled']);
/** Status failures that stay until an admin changes the app settings. Others depend on the channel. */
const APP_SETTING_FAILURES = new Set([
  'missing_agent_session_stopped_event_subscription',
  'missing_scope',
]);
const chunkRejections = new Set(['invalid_arguments', 'invalid_arg_name', 'invalid_chunks']);
const fallbackStreamErrors = new Set([
  ...chunkRejections,
  'streaming_mode_mismatch',
  'message_not_in_streaming_state',
  'message_not_owned_by_app',
  'invalid_blocks',
  'invalid_attachments',
  'msg_blocks_too_long',
  'msg_too_long',
  'unknown_method',
  'method_not_supported_for_channel_type',
]);
const THREAD_TITLE_MAX_POINTS = 60;
const MAX_PROACTIVE_APPROVAL_CARDS = 2000;
const MAX_FINALIZE_NEW_TASKS = 20;
class YieldRun extends Error {}

/**
 * The run was stopped for its person's access meanwhile, whichever step the server refuses for it.
 * It is given back, and the next claim ends it the one way there is: `withdraw`, then `show`.
 */
const becamePrivate = (error: unknown): boolean =>
  error instanceof ServiceError && error.status === 409 && error.code === 'private_run';
/** An update stopped the run. Only the claim that gets its notice tells the person. */
const isInterrupted = (error: unknown): boolean =>
  error instanceof ServiceError && error.code === 'channel_run_interrupted';

/** Derives a concise dynamic Slack thread title from the user's first prompt or attachment. */
export function deriveThreadTitle(
  input: string,
  fallback?: string,
  files?: readonly ChannelInboundFileRef[],
): string | undefined {
  const raw = input.trim() ? input : (files?.[0]?.filename ?? '');
  const cleaned = raw
    .replace(/<[@!#][^>\s]+(?:\|[^>]*)?>/g, ' ')
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) {
    const name = fallback?.trim();
    return name ? `${name} conversation`.slice(0, 200) : undefined;
  }
  const points = [...cleaned];
  if (points.length <= THREAD_TITLE_MAX_POINTS) return cleaned;
  const slice = points.slice(0, THREAD_TITLE_MAX_POINTS - 1).join('');
  const boundary = slice.lastIndexOf(' ');
  const prefix =
    boundary >= Math.floor(THREAD_TITLE_MAX_POINTS / 2) ? slice.slice(0, boundary) : slice;
  return `${prefix.trimEnd()}…`;
}

const SKIP_REASON_LABELS: Record<ChannelInboundFileSkipReason, string> = {
  missing_scope: 'missing files:read permission (reconnect the Slack app)',
  too_large: 'exceeds file size limit',
  total_limit: 'exceeds per-message attachment limit',
  unsupported_type: 'unsupported file type',
  vision_disabled: 'vision is disabled for this agent',
  files_disabled: 'file uploads are disabled for this agent',
  document_unsupported: 'document input is unsupported by this model',
  invalid_content: 'invalid or unreadable content',
  download_failed: 'could not download from Slack',
};

function formatSkippedFilesNotice(run: ChannelRunView): string {
  const parts: string[] = [];
  for (const item of run.inboundFiles?.skipped ?? []) {
    const cleanName = item.filename.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim() || 'file';
    parts.push(`${cleanName} (${SKIP_REASON_LABELS[item.reason]})`);
  }
  const unreadable = run.admission.unreadableFiles ?? 0;
  if (unreadable > 0) {
    parts.push(`${unreadable} external or unavailable Slack attachment(s) could not be read`);
  }
  const overflow = run.admission.overflowFiles ?? 0;
  if (overflow > 0) {
    parts.push(`${overflow} additional file(s) omitted beyond the per-message limit`);
  }
  return `Skipped Slack attachment(s): ${parts.join('; ')}.`;
}

export function terminalSnapshot(run: ChannelRunView): boolean {
  return !!run.snapshot && ['completed', 'failed', 'cancelled'].includes(run.snapshot.status);
}

export function pendingReview(run: ChannelRunView): boolean {
  const pending = run.snapshot?.pendingAction;
  return (
    !run.snapshot?.recovery &&
    run.snapshot?.status === 'requires_action' &&
    !!pending?.actionId &&
    pending.expiresAt > Date.now() &&
    ['tool_approval', 'ask_user_question', 'oauth'].includes(pending.kind)
  );
}

export function progressText(run: ChannelRunView): string {
  if (terminalSnapshot(run)) {
    if (run.snapshot?.status === 'completed') return ':white_check_mark: Completed.';
    if (run.snapshot?.status === 'cancelled') return 'Cancelled.';
    return ':warning: Failed.';
  }
  if (run.snapshot?.recovery === 'execution_state_unavailable')
    return (
      (run.cancellationRequested ? 'Cancellation requested. ' : '') +
      ':warning: Status is unavailable, possibly after a restart. Check the result and do not repeat actions that may already have run. If this continues, ask an administrator to reconcile the request.'
    );
  if (run.cancellationRequested) return 'Cancellation requested.';
  if (run.snapshot?.status === 'requires_action')
    return pendingReview(run)
      ? '⏸ Your input is needed. Open the private review to continue.'
      : '⏸ Waiting for input. The review action is unavailable or expired.';
  return workingText;
}

const activities: Record<ChannelRunActivity, string> = {
  thinking: 'Thinking…',
  tools: 'Using tools…',
  writing: 'Writing…',
};

/** What the status message says of a working run: what it does and, until it writes, for how long. */
export function liveStatusText(run: ChannelRunView, stepMs: number): string {
  const activity = run.live?.activity;
  const activeTask =
    activity === 'tools'
      ? [...(run.live?.tasks ?? [])].reverse().find((task) => task.status === 'in_progress')
      : undefined;
  let text = workingText;
  if (activeTask) text = `:hourglass_flowing_sand: Running ${formatTaskTitle(activeTask.name)}…`;
  else if (activity) text = `:hourglass_flowing_sand: ${activities[activity]}`;
  const seconds = (Math.floor((run.snapshot?.elapsedMs ?? 0) / stepMs) * stepMs) / 1000;
  if (activity === 'writing' || !seconds) return text;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.floor(seconds % 60);
  const time = [minutes && `${minutes} min`, rest && `${rest} s`].filter(Boolean).join(' ');
  return `${text} ${time}`;
}

export function deliveryReceipt(run: ChannelRunView, operationId: string): ChannelDeliveryReceipt {
  const receipt = run.receipts.find((item) => item.operationId === operationId);
  if (!receipt) throw new Error('Missing persisted delivery receipt');
  return { ...receipt };
}

export function writeOutcome(
  error: unknown,
  attempts: number,
): Omit<ChannelDeliveryReceipt, 'operationId'> {
  if (error instanceof SlackWriteError && error.outcome === 'permanent')
    return { attempts, outcome: 'permanent_failure', errorCode: 'transport_rejected' };
  if (error instanceof SlackWriteError && error.outcome === 'retryable')
    return {
      attempts,
      outcome: 'retryable',
      errorCode: 'transport_retryable',
      retryAt: Date.now() + Math.max(1000, error.retryAfterMs),
    };
  return { attempts, outcome: 'unknown', errorCode: 'transport_uncertain' };
}

/** A run as far as it says who asked, and where. */
type Admitted = Pick<ChannelRunView, 'admission'>;

function address(run: Admitted): { channel: string; thread_ts: string } {
  const channel = run.admission.externalChannelId;
  const prefix = channel + ':';
  const thread = run.admission.externalThreadKey.slice(prefix.length);
  if (
    !channel ||
    !run.admission.externalThreadKey.startsWith(prefix) ||
    !thread ||
    /[:\s]/.test(thread)
  )
    throw new Error('Invalid durable thread address');
  return { channel, thread_ts: thread };
}

function progressAddress(run: ChannelRunView): { channel: string; ts: string } {
  const channel = run.admission.externalChannelId;
  const prefix = channel + ':';
  const key = run.progress?.externalMessageKey ?? '';
  const ts = key.slice(prefix.length);
  if (!key.startsWith(prefix) || !ts || /[:\s]/.test(ts))
    throw new Error('Invalid progress address');
  return { channel, ts };
}

/** Where a message of this run's channel is, from its stored key. */
function messageAddress(run: ChannelRunView, key: string): { channel: string; ts: string } {
  const channel = run.admission.externalChannelId;
  const ts = key.slice(channel.length + 1);
  if (!key.startsWith(channel + ':') || !ts || /[:\s]/.test(ts))
    throw new Error('Invalid message address');
  return { channel, ts };
}

type Leftover = { kind: 'preview' | 'progress'; key: string };

/**
 * The streamed copy of the answer and the status message. Once the reply is delivered they say
 * nothing new: every reply says how its run ended, also one that was stopped early or failed.
 */
function leftovers({ preview, progress }: ChannelRunView): Leftover[] {
  const messages: Leftover[] = [];
  if (preview?.outcome === 'confirmed' && preview.externalMessageKey)
    messages.push({ kind: 'preview', key: preview.externalMessageKey });
  if (progress?.externalMessageKey)
    messages.push({ kind: 'progress', key: progress.externalMessageKey });
  return messages;
}

/** A run whose answer may still grow: not paused, stopping, finished or delivering. */
function writing(run: ChannelRunView): boolean {
  return (
    run.state === 'executing' &&
    !run.plan &&
    !run.cancellationRequested &&
    !terminalSnapshot(run) &&
    run.snapshot?.status !== 'requires_action'
  );
}

/** A status message: its text and, while the run can still be stopped, its buttons. */
function statusBlocks(
  run: ChannelRunView,
  text: string,
): Parameters<SlackClient['postMessage']>[1]['blocks'] {
  const section = {
    type: 'section' as const,
    text: { type: 'mrkdwn' as const, text },
    expand: true,
  };
  if (terminalSnapshot(run) || run.cancellationRequested) return [section];
  const value = JSON.stringify({ runId: run.runId, revision: run.revision });
  const elements = [
    {
      type: 'button' as const,
      text: { type: 'plain_text' as const, text: 'Stop' },
      action_id: 'channel_run_cancel',
      value,
    },
  ];
  if (pendingReview(run))
    elements.push({
      type: 'button',
      text: { type: 'plain_text', text: 'Review request' },
      action_id: 'channel_run_review',
      value,
    });
  return [section, { type: 'actions', elements }];
}

function assertGrant(grant: ResponseGrant, run: ChannelRunView, bundle: ChannelBundle): void {
  if (
    !grant.apiKey.startsWith('sk-bound-') ||
    grant.requestKey !== `channel:${run.runId}` ||
    grant.request.model !== bundle.agent.id ||
    !matchesResponseInput(grant.request.input, run.admission) ||
    !grant.request.background ||
    !grant.request.store
  )
    throw new Error('Invalid Responses grant');
}

/** A run may end before it started only because it was stopped, refused or had no readable input. */
function assertUnstarted(run: ChannelRunView): void {
  const { snapshot } = run;
  const ended =
    (run.cancellationRequested && snapshot?.status === 'cancelled') ||
    (snapshot?.status === 'failed' && snapshot.failureCode);
  if (run.state !== 'delivering' || !ended || snapshot?.responseId)
    throw new Error('Invalid unstarted run proof');
}

/** A run that was stopped for its person's access and has ended: nothing is planned or sent of it,
 * only its person hears why. */
const isStopped = (run: ChannelRunView): boolean =>
  run.privacy?.stopped === true && run.state === 'delivering' && terminalSnapshot(run);

function assertView(run: ChannelRunView, fence: ChannelRunFence, channelId: string): void {
  if (run.runId !== fence.runId || run.channelId !== channelId || !run.revision)
    throw new Error('Durable identity changed');
  address(run);
}

function canYield(run: ChannelRunView): void {
  if (
    !isHidden(run) &&
    [run.progress, ...run.receipts].some(
      (item) => item?.outcome === 'inflight' || item?.outcome === 'unknown',
    )
  )
    throw new Error('Delivery awaits reconciliation');
  throw new YieldRun();
}

/** Bounded diagnostics distinguish recovery causes without retaining remote error text. */
export function recoveryEvent(error: unknown): string {
  if (error instanceof ServiceError) {
    if (error.status === 401) return 'channel_service_authentication_failed';
    if (error.status === 403) return 'channel_service_authority_unavailable';
    if (error.status === 404) return 'channel_binding_unavailable';
    if (error.status === 409) return 'channel_state_requires_reconciliation';
    if (error.status === 429) return 'channel_service_rate_limited';
    if ([500, 502, 503, 504].includes(error.status)) return 'channel_service_unavailable';
  }
  if (error instanceof SlackWriteError) {
    if (error.outcome === 'permanent') return 'slack_write_rejected';
    if (error.outcome === 'retryable') return 'slack_write_deferred';
    return 'slack_write_outcome_unconfirmed';
  }
  if (error instanceof DOMException && error.name === 'TimeoutError')
    return 'channel_operation_timed_out';
  return 'channel_run_held_for_recovery';
}

/** The Slack session status that fits where the run is. */
function sessionStatusFor(run: ChannelRunView): 'active' | 'suspended' | 'processing' {
  if (terminalSnapshot(run) || run.plan) return 'active';
  return run.snapshot?.status === 'requires_action' ? 'suspended' : 'processing';
}

/**
 * Stopping a stream sets its session to `active` unless told otherwise. Only a gateway that
 * manages sessions says otherwise: without one, nothing would end a `processing` status later.
 */
function streamSession(
  run: ChannelRunView,
  bundle: ChannelBundle,
): { sessionStatus?: ReturnType<typeof sessionStatusFor> } {
  return bundle.gateway.nativeSessions ? { sessionStatus: sessionStatusFor(run) } : {};
}

function matchesResponseInput(
  input: ResponseGrant['request']['input'],
  admission: ChannelRunView['admission'],
): boolean {
  let text: string | undefined;
  if (typeof input === 'string') {
    text = input;
  } else if (Array.isArray(input) && input.length === 1) {
    const first = input[0]?.content?.find((part) => part.type === 'input_text');
    if (first && first.type === 'input_text') text = first.text;
  }
  if (typeof text !== 'string' || !text.length) return false;
  if (admission.input.trim()) {
    return text === admission.input || text.endsWith(`\n\n${admission.input}`);
  }
  return (admission.files?.length ?? 0) > 0;
}

export class ChannelWorker {
  private readonly owner = randomBytes(16).toString('hex');
  /** Private runs whose messages from before they were private this worker took back. */
  private readonly withdrawn = new Set<string>();
  private warnedOutdated = false;
  constructor(
    private readonly config: GatewayConfig,
    private readonly client: ChannelClient,
    private readonly slack: SlackClient,
    private readonly log: Logger,
    /** Streamed replies of this gateway process; shared by the workers it creates. */
    private readonly previews = new Previews(),
    /** Bounded set of `(tenant:channel:run:action)` keys whose proactive approval card was sent. */
    private readonly sentApprovals = new Map<string, number>(),
  ) {}

  /** Works on up to `concurrency` runs at once, so that none waits for another one to end. */
  async run(signal: AbortSignal, concurrency = 1): Promise<void> {
    const turns = new Map<string, Promise<void>>();
    const start = (claimed: Lease | ChannelRunInterrupted) => {
      const runId = 'interrupted' in claimed ? claimed.interrupted.run.runId : claimed.fence.runId;
      const previous = turns.get(runId);
      const work = async () => {
        // A turn that lost its lease may still be ending when its run is claimed again, and one
        // whose run an update stopped may still be writing what the notice has to take back.
        await previous;
        try {
          await this.turn(claimed, signal);
        } catch (error) {
          if (!signal.aborted) this.log.warn(recoveryEvent(error));
        }
      };
      const turn: Promise<void> = work().finally(() => {
        if (turns.get(runId) === turn) turns.delete(runId);
      });
      turns.set(runId, turn);
    };
    while (!signal.aborted) {
      if (turns.size >= concurrency) {
        await Promise.race(turns.values());
        continue;
      }
      try {
        const claimed = await this.claim(signal);
        if (claimed) {
          start(claimed);
          continue;
        }
      } catch (error) {
        if (signal.aborted) break;
        this.log.warn(recoveryEvent(error));
      }
      try {
        await delay(1000, undefined, { signal });
      } catch {
        break;
      }
    }
    await Promise.all(turns.values());
  }

  private async claim(signal: AbortSignal): Promise<Lease | ChannelRunInterrupted | null> {
    signal.throwIfAborted();
    const lease = await this.client.claim(this.owner, signal).catch((error: unknown) => {
      if (error instanceof ServiceError && error.status === 400 && !this.warnedOutdated) {
        this.warnedOutdated = true;
        this.log.error('librechat_server_outdated', {
          fix: 'Messages from Slack wait. Update the LibreChat server to the version of this gateway.',
        });
      }
      throw error;
    });
    if (lease && 'unposted' in lease) {
      await this.say(lease.unposted, accessLost(this.config.APP_TITLE), signal);
      return null;
    }
    if (lease && !('interrupted' in lease) && lease.fence.owner !== this.owner)
      throw new Error('Claim owner changed');
    return lease;
  }

  /** One durable projection turn, for the bounded workspace pool. */
  async tick(signal: AbortSignal): Promise<boolean> {
    const claimed = await this.claim(signal);
    if (!claimed) return false;
    await this.turn(claimed, signal);
    return true;
  }

  private async turn(lease: Lease | ChannelRunInterrupted, signal: AbortSignal): Promise<void> {
    if ('interrupted' in lease) return this.interrupted(lease.interrupted, signal);
    try {
      await this.process(lease, signal);
    } catch (error) {
      if (!(error instanceof YieldRun || becamePrivate(error))) {
        if (isInterrupted(error)) {
          // The claim that gets its notice tells the person and takes back the run's messages.
          // This turn may have added a reaction or a status after that, so it takes those back.
          // Not the messages: by its old view, one it finished into the answer is still a preview.
          const bundle = await this.client.channel(signal).catch(() => null);
          const run = { ...lease.run, preview: undefined, progress: undefined };
          if (bundle) await this.takeBack(run, bundle, signal, true);
          return;
        }
        const lost = error instanceof ServiceError && error.status === 403;
        if (lost && lease.run.privacy?.postedAt)
          await this.say(lease.run, accessLost(this.config.APP_TITLE), signal);
        throw error;
      }
      try {
        await this.client.yield(lease.fence, signal);
      } catch {
        this.log.warn('channel_yield_unconfirmed');
      }
    }
  }

  async process(lease: Lease, parent: AbortSignal): Promise<void> {
    const { fence } = lease;
    assertView(lease.run, fence, this.config.CHANNEL_ID);
    if (!fence.owner || fence.epoch <= 0 || lease.leaseExpiresAt <= Date.now())
      throw new Error('Invalid durable lease');
    const controller = new AbortController();
    const signal = AbortSignal.any([parent, controller.signal]);
    let expiry = lease.leaseExpiresAt;
    let renewalUncertain = false;
    /** The renewal heard that an update stopped the run; the turn ends for that reason. */
    let stopped: unknown;
    const check = () => {
      if (signal.aborted || Date.now() >= expiry) throw new Error('Durable lease lost');
    };
    const renewer = (async () => {
      while (!signal.aborted) {
        const remaining = expiry - Date.now();
        if (remaining <= 0) {
          renewalUncertain = true;
          controller.abort();
          return;
        }
        try {
          await delay(Math.max(1, Math.floor(remaining / 3)), undefined, { signal });
        } catch {
          return;
        }
        try {
          const renewed = await this.client.renew(fence, signal);
          if (
            renewed.fence.runId !== fence.runId ||
            renewed.fence.owner !== fence.owner ||
            renewed.fence.epoch !== fence.epoch ||
            renewed.leaseExpiresAt <= Date.now()
          )
            throw new Error('Renewal identity changed');
          expiry = renewed.leaseExpiresAt;
        } catch (error) {
          if (isInterrupted(error)) stopped = error;
          renewalUncertain = true;
          controller.abort();
          return;
        }
      }
    })();
    let failure: unknown;
    try {
      await this.execute(lease.run, fence, signal, check);
    } catch (error) {
      failure = error;
    } finally {
      controller.abort();
      await renewer;
    }
    if (stopped) throw stopped;
    if (failure instanceof YieldRun && renewalUncertain) throw new Error('Renewal uncertain');
    if (failure) throw failure;
  }

  /**
   * Starts the response. A start that is refused for good ends the run instead, unless an earlier
   * try had stored a response after all. Any other failure leaves the run claimed, so it is tried
   * again when its lease ends.
   */
  private async start(
    grant: ResponseGrant,
    run: ChannelRunView,
    fence: ChannelRunFence,
    bundle: ChannelBundle,
    signal: AbortSignal,
    check: () => void,
  ): Promise<ResponsePreparation> {
    try {
      const response = await this.client.response(grant, 'create', signal);
      return { ...grant, responseId: response.id };
    } catch (error) {
      const refused = lastingRefusal(error);
      if (refused) {
        // An older LibreChat does not take the refusal.
        const ended = await this.client.prepare(fence, signal, { refused }).catch(() => null);
        if (ended?.settled || ended?.responseId) return ended;
      }
      const limited = error instanceof ServiceError && error.status === 429;
      const text = limited ? waitingTexts.get(error.code) : undefined;
      if (text) {
        await this.writeStatus(run, bundle, text, signal, check);
        if (isHidden(run) && !run.privacy?.toldAt && (await this.client.tell(fence, signal)))
          await this.say(run, text, signal);
      }
      throw error;
    }
  }

  private async execute(
    initial: ChannelRunView,
    fence: ChannelRunFence,
    signal: AbortSignal,
    check: () => void,
  ): Promise<void> {
    const bundle = await this.client.channel(signal);
    if (
      initial.revision !== bundle.channel.revision ||
      initial.admission.actor.teamId !== bundle.channel.slack.teamId ||
      initial.admission.actor.appId !== bundle.channel.slack.appId
    )
      throw new Error('Run binding changed');
    const token = bundle.credentials.botToken;
    let sessionStatus = '';
    let sessionUpdated = 0;
    let sessionRetry = 0;
    let threadTitled = false;
    let lastProgressWrite = 0;
    const syncProgress = async (current: ChannelRunView) => {
      check();
      if (isHidden(current)) {
        await this.withdraw(current, fence, bundle, signal);
        return this.announce(current, fence, bundle, signal);
      }
      let native = false;
      if (bundle.gateway.nativeSessions) {
        const status = sessionStatusFor(current);
        if (!sessionRetry && sessionStatus === status && Date.now() - sessionUpdated < 60000)
          native = true;
        else if (terminalSnapshot(current) || Date.now() >= sessionRetry) {
          const target = address(current);
          const { appId, teamId } = current.admission.actor;
          const title =
            current.sequence === 1
              ? deriveThreadTitle(
                  current.admission.input,
                  bundle.agent.name,
                  current.admission.files,
                )
              : undefined;
          try {
            await this.slack.setSessionStatus(
              token,
              {
                channel: target.channel,
                threadTs: target.thread_ts,
                status,
                ...(title ? { title } : {}),
              },
              signal,
            );
            sessionStatus = status;
            sessionUpdated = Date.now();
            sessionRetry = 0;
            native = true;
            this.slack.conditions.over('native_status_unavailable', appId, teamId);
          } catch (error) {
            sessionRetry = Date.now() + 60000;
            if (error instanceof SlackWriteError && APP_SETTING_FAILURES.has(error.platform))
              this.slack.conditions.holds(
                'native_status_unavailable',
                appId,
                teamId,
                error.platform,
              );
            else this.log.warn('native_status_unavailable');
          }
          if (!threadTitled && current.sequence === 1 && title && target.channel.startsWith('D')) {
            threadTitled = true;
            try {
              await this.slack.setThreadTitle(
                token,
                { channelId: target.channel, threadTs: target.thread_ts, title },
                signal,
              );
            } catch {
              this.log.warn('native_thread_title_unavailable');
            }
          }
        }
      }
      if (native && !current.progress && !pendingReview(current) && !current.snapshot?.recovery)
        return current;
      const updated = await this.progress(current, fence, bundle, signal, check, lastProgressWrite);
      if (
        updated.progress?.revision !== current.progress?.revision ||
        updated.progress?.attempts !== current.progress?.attempts
      )
        lastProgressWrite = Date.now();
      return updated;
    };
    if (!initial.plan) await this.lifecycle(initial, bundle, 'started', signal);
    let run = await syncProgress(initial);
    if (isStopped(run)) return this.show(run, fence, bundle, signal, check);
    let grant: ResponseGrant | undefined;
    let settledUnstarted = false;
    let signInUrl: string | undefined;
    if (!run.plan) {
      if (
        initial.state === 'queued' &&
        !run.cancellationRequested &&
        (run.admission.files?.length ?? 0) > 0
      ) {
        run = await this.stageInboundFiles(run, fence, bundle, signal, check);
      }
      const threadContext = await this.hydrateThreadContext(initial, bundle, signal);
      let prepared = await this.client.prepare(
        fence,
        signal,
        threadContext
          ? { threadContext, ownThreadText: bundle.channel.threadContext === 'own' }
          : undefined,
      );
      if (!prepared.settled) {
        assertGrant(prepared, run, bundle);
        if (!prepared.responseId) {
          if (run.cancellationRequested)
            throw new Error('Unstarted cancellation awaits reconciliation');
          check();
          prepared = await this.start(prepared, run, fence, bundle, signal, check);
          if (!prepared.settled) {
            assertGrant(prepared, run, bundle);
            run = await this.client.mutate(
              fence,
              'response/bind',
              { responseId: prepared.responseId },
              signal,
            );
            // An earlier try, perhaps of another process, may have left a waiting text.
            if (fence.epoch > 1) await this.writeStatus(run, bundle, workingText, signal, check);
          }
        }
      }
      if (prepared.settled) {
        assertView(prepared.settled, fence, this.config.CHANNEL_ID);
        assertUnstarted(prepared.settled);
        run = prepared.settled;
        settledUnstarted = true;
        ({ signInUrl } = prepared);
      } else grant = prepared;
    }
    for (let polls = 0; !run.plan; polls++) {
      check();
      if (grant)
        await this.client.response(grant, run.cancellationRequested ? 'cancel' : 'read', signal);
      if (!settledUnstarted) run = await this.client.mutate(fence, 'advance', {}, signal);
      assertView(run, fence, this.config.CHANNEL_ID);
      if (grant && run.snapshot?.responseId && run.snapshot.responseId !== grant.responseId)
        throw new Error('Response projection changed');
      if (run.tasks?.length) {
        const stream = this.previews.stream(run.runId, Date.now());
        if (stream) stream.terminalTasks = run.tasks;
      }
      if (run.plan) break;
      run = await syncProgress(run);
      if (
        terminalSnapshot(run) &&
        run.progress?.outcome === 'confirmed' &&
        run.progress.text !== progressText(run)
      )
        run = await syncProgress(run);
      if (run.state !== 'delivering' || !run.snapshot) {
        run = await this.preview(run, fence, bundle, signal, check);
        await this.liveStatus(run, bundle, signal, check);
      }
      if (isStopped(run)) return this.show(run, fence, bundle, signal, check);
      if (run.state === 'delivering' && run.snapshot) {
        if (
          terminalSnapshot(run) &&
          !isHidden(run) &&
          run.progress?.externalMessageKey &&
          ['planned', 'retryable'].includes(run.progress.outcome)
        )
          throw new Error('Terminal progress cleanup pending');
        run = await this.client.mutate(
          fence,
          'plan',
          {
            plan: makeSlackPlan(
              run,
              bundle.gateway.nativeSessions,
              bundle.delivery.maxDeliveryParts,
              {
                telemetryFooter: bundle.delivery.telemetryFooter,
                appTitle: this.config.APP_TITLE,
                signInUrl,
              },
            ),
          },
          signal,
        );
        break;
      }
      if (terminalStates.has(run.state)) return;
      if (
        run.state === 'requires_action' &&
        pendingReview(run) &&
        (isHidden(run) || run.snapshot?.pendingAction?.kind === 'tool_approval')
      ) {
        await this.proactiveApprovalCard(run, bundle, signal);
        // They heard of the run, so nothing more is said until it asks again or ends.
        if (isHidden(run) && !run.privacy?.toldAt) await this.client.tell(fence, signal);
      }
      if (run.state === 'blocked' || run.state === 'requires_action' || polls >= 4) canYield(run);
      await delay(1000, undefined, { signal });
    }
    if (
      !run.plan ||
      !supportedRenderer(run.plan.rendererVersion) ||
      !run.plan.parts.length ||
      run.plan.parts.length > 100
    )
      throw new Error('Unsupported delivery plan');
    if (isHidden(run)) return this.show(run, fence, bundle, signal, check);
    const posted = run.privacy?.postedAt != null;
    const { rendererVersion: renderer, parts } = run.plan;
    const inPlace = this.inPlaceStream(run, parts, renderer);
    if (!inPlace) await this.stopPreview(run, bundle, signal);
    let deliveryFailed = run.receipts.some(
      (receipt) =>
        receipt.outcome === 'permanent_failure' &&
        parts.some((part) => part.required && part.operationId === receipt.operationId),
    );
    for (const part of parts) {
      if (deliveryFailed) break;
      check();
      const traceAvailable = () =>
        !part.traceUrl ||
        run.plan?.parts.some(
          (current) =>
            current.operationId === part.operationId && current.traceUrl === part.traceUrl,
        );
      if (!traceAvailable()) continue;
      if (part.kind === 'artifact')
        run = await this.artifact(run, fence, part, bundle, signal, check);
      else {
        if (
          part.operationId === `${run.runId}:artifact-status` &&
          !part.required &&
          !run.plan?.parts.some(
            (item) =>
              item.kind === 'artifact' &&
              ['unknown', 'inflight'].includes(deliveryReceipt(run, item.operationId).outcome),
          )
        )
          continue;
        let receipt = deliveryReceipt(run, part.operationId);
        if (
          receipt.outcome === 'confirmed' ||
          (!part.required &&
            (['unknown', 'permanent_failure'].includes(receipt.outcome) || receipt.attempts >= 5))
        )
          continue;
        this.retryable(receipt);
        const message = durableSlackMessage(part, renderer);
        try {
          run = await this.client.mutate(
            fence,
            'delivery/begin',
            { operationId: part.operationId },
            signal,
          );
        } catch (error) {
          if (
            part.traceUrl &&
            error instanceof ServiceError &&
            error.status === 409 &&
            error.code === 'trace_unavailable'
          )
            continue;
          throw error;
        }
        if (!traceAvailable()) continue;
        receipt = deliveryReceipt(run, part.operationId);
        if (receipt.outcome !== 'inflight') throw new Error('Delivery begin not persisted');
        check();
        try {
          let result: { channel: string; ts: string };
          if (inPlace && part.operationId === inPlace.operationId) {
            try {
              result = await this.slack.finalizeStream(
                token,
                {
                  channel: inPlace.channel,
                  ts: inPlace.ts,
                  taskDisplayMode: inPlace.taskDisplayMode,
                  tasks: inPlace.tasks,
                  text: inPlace.tail,
                  blocks: inPlace.blocks?.length ? inPlace.blocks : undefined,
                  ...streamSession(run, bundle),
                },
                signal,
              );
              const current = this.previews.stream(run.runId, Date.now());
              if (current?.key === inPlace.key) current.closed = true;
            } catch (error) {
              if (
                !(error instanceof SlackWriteError) ||
                !fallbackStreamErrors.has(error.platform || error.code)
              )
                throw error;
              if (error.platform === 'message_not_in_streaming_state') {
                const current = this.previews.stream(run.runId, Date.now());
                if (current?.key === inPlace.key) current.closed = true;
              } else {
                if (
                  inPlace.taskDisplayMode &&
                  (inPlace.tasks.length || inPlace.tail) &&
                  chunkRejections.has(error.platform)
                )
                  this.previews.refuseChunks(run.admission.actor.teamId, Date.now());
                await this.stopPreview(run, bundle, signal);
              }
              result = await this.slack.deliverPart(token, { ...address(run), ...message }, signal);
            }
          } else {
            result = await this.slack.deliverPart(token, { ...address(run), ...message }, signal);
          }
          receipt = {
            ...receipt,
            outcome: 'confirmed',
            externalMessageKey: `${result.channel}:${result.ts}`,
          };
        } catch (error) {
          receipt = { operationId: part.operationId, ...writeOutcome(error, receipt.attempts) };
        }
        check();
        run = await this.settle(run, fence, receipt, signal);
        if (part.required && receipt.outcome === 'permanent_failure') {
          deliveryFailed = true;
          break;
        }
        if (posted && part.required && receipt.outcome === 'unknown')
          await this.say(run, PRIVATE_TEXTS.uncertain, signal);
        if (receipt.outcome !== 'confirmed' && (part.required || receipt.outcome === 'retryable'))
          throw new Error('Delivery not confirmed');
      }
    }
    check();
    // Short, because the thread's next request waits for the commit.
    const left = deliveryFailed
      ? []
      : await this.cleanUp(
          run,
          token,
          leftovers(run),
          AbortSignal.any([signal, AbortSignal.timeout(CLEANUP_MS)]),
        );
    check();
    run = await this.client.mutate(fence, 'commit', {}, signal);
    if (!terminalStates.has(run.state) || (deliveryFailed && run.state !== 'failed'))
      throw new Error('Commit not confirmed');
    // Release the lane before the best-effort failure notice.
    const lost = artifactParts(run).filter(
      ({ operationId }) => deliveryReceipt(run, operationId).outcome === 'permanent_failure',
    );
    if (lost.length && !deliveryFailed)
      await this.say(run, filesLeft(lost.map(({ text }) => text)), signal);
    if (posted) {
      if (deliveryFailed) await this.say(run, postFailed(this.config.APP_TITLE), signal);
      return;
    }
    if (deliveryFailed) await this.reportUndelivered(run, token, signal);
    /** A note about what an answer left out means nothing when the answer did not arrive. */
    if (!deliveryFailed || run.snapshot?.status === 'failed')
      await this.tellPrivately(run, bundle, signal, signInUrl);
    await this.lifecycle(run, bundle, run.state === 'delivered' ? 'completed' : 'failed', signal);
    if (left.length) {
      const limit = AbortSignal.timeout(this.config.API_CALL_TIMEOUT_MS);
      await this.cleanUp(run, token, left, AbortSignal.any([signal, limit]), true);
    }
  }

  /**
   * Says something to the person who asked, and to nobody else. Best effort: false when it may
   * work later, true when it was sent or Slack refuses it for good.
   */
  private async say(run: Admitted, text: string, signal: AbortSignal): Promise<boolean> {
    try {
      const { credentials } = await this.client.channel(signal);
      await sendNotice(
        this.slack,
        credentials.botToken,
        { ...this.privately(run), text },
        this.log,
        signal,
      );
      return true;
    } catch {
      this.log.warn('slack_private_reply_unavailable');
      return false;
    }
  }

  /**
   * Tells a person that an update stopped their run, after taking back what it wrote in the
   * channel. The server hands this to one gateway at a time, until `noticed` confirms that nothing
   * is left, so a lost answer or a stopped gateway delays the sentence and never loses it.
   */
  private async interrupted(
    { run, told, unsent }: ChannelRunInterrupted['interrupted'],
    signal: AbortSignal,
  ): Promise<void> {
    const bundle = await this.client.channel(signal);
    const cleared = await this.takeBack(run, bundle, signal, false);
    const words = unsent ? filesLeft(unsent) : !told && updateStopped(this.config.APP_TITLE);
    if (words && !(await this.say(run, words, signal))) return;
    await this.client.noticed(run.runId, { told: true, ...(cleared && { cleared }) }, signal);
  }

  /** Where the person who asked reads what is only for them. */
  private privately(run: Admitted) {
    const { admission } = run;
    const { channel, thread_ts: thread } = address(run);
    return {
      channel,
      user: admission.actor.externalUserId,
      thread,
      ...(admission.externalThreadKey !== admission.externalMessageKey && {
        channelThread: thread,
      }),
    };
  }

  /**
   * Tells the person of a private run once: at the start of the first one in a thread why nobody
   * else sees it, later only when it takes a while.
   */
  private async announce(
    run: ChannelRunView,
    fence: ChannelRunFence,
    bundle: ChannelBundle,
    signal: AbortSignal,
  ): Promise<ChannelRunView> {
    const { privacy, snapshot } = run;
    if (!privacy?.private || privacy.toldAt || run.plan || terminalSnapshot(run)) return run;
    const quiet = (snapshot?.elapsedMs ?? 0) < QUIET_MS || snapshot?.status === 'requires_action';
    if (!privacy.first && quiet) return run;
    if (await this.client.tell(fence, signal))
      await this.say(run, PRIVATE_TEXTS[privacy.first ? 'first' : 'working'], signal);
    return { ...run, privacy: { ...privacy, toldAt: Date.now() } };
  }

  /**
   * Takes back what a run wrote in the channel before it was private: messages, reactions and
   * status. Best effort, and tried again until the `last` time while a message is still there.
   */
  private async withdraw(
    run: ChannelRunView,
    fence: ChannelRunFence,
    bundle: ChannelBundle,
    signal: AbortSignal,
    last = false,
  ): Promise<void> {
    // An earlier claim that never told the person worked on it in public: it may have left no
    // message, only reactions and status.
    const earlier = run.privacy?.first === true && !run.privacy.toldAt && fence.epoch > 1;
    const wrote = run.privacy?.stopped || earlier || leftovers(run).length > 0;
    if (this.withdrawn.has(run.runId) || !wrote) return;
    this.withdrawn.add(run.runId);
    if (!(await this.takeBack(run, bundle, signal, last))) this.withdrawn.delete(run.runId);
  }

  /**
   * Removes a run's messages, its working reactions and its working status. False while one of
   * them may still be there and can be tried again; on the `last` time a message is given up.
   */
  private async takeBack(
    run: ChannelRunView,
    bundle: ChannelBundle,
    signal: AbortSignal,
    last: boolean,
  ): Promise<boolean> {
    const messages = leftovers(run);
    const token = bundle.credentials.botToken;
    const limit = AbortSignal.any([signal, AbortSignal.timeout(this.config.API_CALL_TIMEOUT_MS)]);
    const preview = messages.find(({ kind }) => kind === 'preview');
    if (preview) {
      try {
        await this.slack.stopStream(token, messageAddress(run, preview.key), limit);
      } catch {
        /* The message is deleted either way. */
      }
    }
    const left = await this.cleanUp(run, token, messages, limit, last);
    const reacted = await this.react(run, bundle, limit, [
      ['remove', 'eyes'],
      ['remove', 'hourglass_flowing_sand'],
    ]);
    let settled = reacted && !left.length;
    if (!bundle.gateway.nativeSessions) return settled;
    const { channel, thread_ts: threadTs } = address(run);
    try {
      await this.slack.setSessionStatus(token, { channel, threadTs, status: 'active' }, limit);
    } catch (error) {
      this.log.warn('native_status_unavailable');
      settled &&= error instanceof SlackWriteError && error.outcome === 'permanent';
    }
    return settled;
  }

  /**
   * Ends a private run by showing its answer, or how it ended, to its person alone. One that may
   * not have arrived is shown again after the next claim: twice is better than never.
   */
  private async show(
    run: ChannelRunView,
    fence: ChannelRunFence,
    bundle: ChannelBundle,
    signal: AbortSignal,
    check: () => void,
  ): Promise<void> {
    await this.withdraw(run, fence, bundle, signal, true);
    const stopped = run.privacy?.stopped === true;
    const messages = stopped
      ? [{ text: PRIVATE_TEXTS.stopped }]
      : privateAnswer(run, this.config.APP_TITLE);
    const target = this.privately(run);
    const token = bundle.credentials.botToken;
    let delivered = true;
    for (const message of messages) {
      check();
      const notice = { ...target, ...message };
      const outcome = await deliverNotice(this.slack, token, notice, this.log, signal);
      delivered = outcome === 'sent';
      if (delivered) continue;
      if (outcome === 'too_long') {
        const text = tooLong(this.config.APP_TITLE);
        await sendNotice(this.slack, token, { ...target, text }, this.log, signal);
      }
      break;
    }
    check();
    await this.client.mutate(fence, 'shown', { delivered }, signal);
    this.withdrawn.delete(run.runId);
    if (delivered && !stopped) await this.tellPrivately(run, bundle, signal);
  }

  /**
   * Says in the status message what the agent is doing. Unlike a recorded status text, such an
   * update is never saved or repeated: one that fails is dropped and cannot hold up the run.
   */
  private async liveStatus(
    run: ChannelRunView,
    bundle: ChannelBundle,
    signal: AbortSignal,
    check: () => void,
  ): Promise<void> {
    const settings = bundle.delivery.preview;
    if (
      settings?.mode !== 'auto' ||
      !run.progress ||
      !writing(run) ||
      progressText(run) !== workingText
    )
      return;
    const now = Date.now();
    const shown = this.previews.status(run.runId, run.progress.revision, now);
    const early = shown && now - shown.at < settings.statusIntervalMs;
    if (early && run.live?.activity !== 'writing') return;
    const text = liveStatusText(run, settings.statusIntervalMs);
    if (!shown && text === run.progress.text) return;
    await this.writeStatus(run, bundle, text, signal, check);
  }

  /** Replaces what the status message shows in place of the recorded "Working…". */
  private async writeStatus(
    run: ChannelRunView,
    bundle: ChannelBundle,
    text: string,
    signal: AbortSignal,
    check: () => void,
  ): Promise<void> {
    const { progress } = run;
    if (
      isHidden(run) ||
      progress?.outcome !== 'confirmed' ||
      !progress.externalMessageKey ||
      progress.text !== workingText
    )
      return;
    const now = Date.now();
    if (text === this.previews.status(run.runId, progress.revision, now)?.text) return;
    const team = run.admission.actor.teamId;
    const limit =
      bundle.delivery.preview?.appendsPerMinute ??
      channelPreviewConfigSchema.shape.appendsPerMinute.parse(undefined);
    if (!this.previews.take(team, 'append', limit, now)) return;
    this.previews.setStatus(run.runId, { revision: progress.revision, text, at: now });
    check();
    try {
      await this.slack.updateMessageOnce(
        bundle.credentials.botToken,
        { ...progressAddress(run), text, blocks: statusBlocks(run, text) },
        signal,
      );
    } catch (error) {
      if (error instanceof SlackWriteError && error.outcome === 'retryable')
        this.previews.pause(team, error.retryAfterMs, now);
      this.log.warn('live_status_unavailable');
    }
  }

  /**
   * Shows the answer so far in a streamed reply below the status message. The reply is recorded
   * before Slack is asked to start it, so a run never has two; it only ever gains text; and when it
   * cannot go on it stays as it is until the final answer. Nothing here can hold up the answer.
   */
  private async preview(
    run: ChannelRunView,
    fence: ChannelRunFence,
    bundle: ChannelBundle,
    signal: AbortSignal,
    check: () => void,
  ): Promise<ChannelRunView> {
    const settings = bundle.delivery.preview;
    if (settings?.mode !== 'auto' || isHidden(run)) return run;
    const now = Date.now();
    const team = run.admission.actor.teamId;
    const token = bundle.credentials.botToken;
    const record = run.preview;
    if (record?.outcome === 'confirmed' && record.externalMessageKey) {
      const stream = this.previews.stream(run.runId, now);
      if (stream?.key !== record.externalMessageKey || stream.closed) {
        // Started by another process, or before a restart: what it shows is unknown here.
        if (!stream?.closed) await this.stopPreview(run, bundle, signal);
        return run;
      }
      const next = run.live ? previewText(run.live.text) : undefined;
      const taskUpdates =
        stream.taskDisplayMode && run.live?.tasks?.length
          ? buildTaskChunks(
              run.live.tasks,
              stream.tasks ?? new Map(),
              stream.taskDisplayMode,
              stream.planAnnounced === true,
            )
          : undefined;
      const textDelta =
        next && (next.text.length > stream.shown.length || next.note)
          ? next.text.slice(stream.shown.length) + (next.note ?? '')
          : '';
      if (!writing(run) || now - stream.startedAt >= PREVIEW_LIFETIME_MS)
        await this.stopPreview(run, bundle, signal);
      else if (next && !next.text.startsWith(stream.shown)) {
        this.log.warn('preview_text_diverged');
        await this.stopPreview(run, bundle, signal);
      } else if (
        now - stream.lastWrite >=
          Math.max(settings.intervalMs, this.previews.spacing(team, settings.appendsPerMinute)) &&
        (Boolean(taskUpdates?.chunks.length) || Boolean(textDelta)) &&
        this.previews.take(team, 'append', settings.appendsPerMinute, now)
      ) {
        check();
        try {
          await this.slack.appendStream(
            token,
            {
              channel: stream.channel,
              ts: stream.ts,
              taskDisplayMode: stream.taskDisplayMode,
              tasks: taskUpdates?.chunks,
              text: textDelta,
            },
            signal,
          );
          if (taskUpdates?.chunks.length) {
            stream.tasks ??= new Map();
            for (const item of taskUpdates.updates) stream.tasks.set(item.id, item.status);
            if (taskUpdates.planAdded) stream.planAnnounced = true;
          }
          if (next && textDelta) stream.shown = next.text;
          stream.lastWrite = now;
          if (next?.note) await this.stopPreview(run, bundle, signal);
        } catch (error) {
          if (error instanceof SlackWriteError && error.outcome === 'retryable') {
            this.previews.pause(team, error.retryAfterMs, now);
            return run;
          }
          if (
            stream.taskDisplayMode &&
            error instanceof SlackWriteError &&
            chunkRejections.has(error.platform)
          ) {
            // Only a new stream can switch to plain markdown.
            this.previews.refuseChunks(team, now);
            this.log.info('stream_task_chunks_unsupported', { reason: error.platform });
          }
          // An unconfirmed append may have been shown, so nothing more can be added safely.
          if (error instanceof SlackWriteError && error.platform === 'stopped_by_user')
            await this.stopRequested(run, signal);
          await this.stopPreview(run, bundle, signal);
        }
      }
      return run;
    }
    const taskMode =
      settings.taskDisplayMode !== 'off' && !this.previews.chunksRefusedBy(team, now)
        ? settings.taskDisplayMode
        : undefined;
    const liveTasks = taskMode ? run.live?.tasks : undefined;
    if (!writing(run) || (!run.live?.text && !liveTasks?.length)) return run;
    if (
      record &&
      (record.outcome !== 'retryable' || (record.retryAt ?? 0) > now || record.attempts >= 3)
    )
      return run;
    const first = previewText(run.live?.text ?? '');
    const initialTasks =
      taskMode && liveTasks?.length
        ? buildTaskChunks(liveTasks, new Map(), taskMode, false)
        : undefined;
    if (
      (!first.text && !initialTasks?.chunks.length) ||
      this.previews.refusedBy(team, now) ||
      !this.previews.take(team, 'start', settings.startsPerMinute, now)
    )
      return run;
    let begun: ChannelRunView;
    try {
      check();
      begun = await this.client.mutate(fence, 'preview/begin', {}, signal);
    } catch (error) {
      if (becamePrivate(error) || isInterrupted(error)) throw error;
      if (error instanceof ServiceError && [404, 409].includes(error.status)) {
        this.log.warn('preview_unavailable');
        return run;
      }
      throw error;
    }
    assertView(begun, fence, this.config.CHANNEL_ID);
    const attempts = (record?.attempts ?? 0) + 1;
    if (
      begun.preview?.outcome !== 'inflight' ||
      begun.preview.attempts !== attempts ||
      begun.preview.rendererVersion !== CHANNEL_PREVIEW_RENDERER
    )
      return { ...begun, live: run.live };
    let receipt: Omit<ChannelRunPreview, 'rendererVersion'>;
    let started: { channel: string; ts: string } | undefined;
    check();
    try {
      const target = address(begun);
      started = await this.slack.startStream(
        token,
        {
          channel: target.channel,
          threadTs: target.thread_ts,
          teamId: team,
          userId: run.admission.actor.externalUserId,
          taskDisplayMode: taskMode,
          tasks: initialTasks?.chunks,
          text: first.text + (first.note ?? ''),
        },
        signal,
      );
      receipt = {
        attempts,
        outcome: 'confirmed',
        externalMessageKey: `${started.channel}:${started.ts}`,
      };
    } catch (error) {
      if (taskMode && error instanceof SlackWriteError && chunkRejections.has(error.platform)) {
        // Workspace does not accept task_update/plan_update stream chunks yet; degrade to plain text.
        this.previews.refuseChunks(team, now);
        this.log.info('stream_task_chunks_unsupported', { reason: error.platform });
        receipt = {
          attempts,
          outcome: 'retryable',
          errorCode: 'stream_chunks_unsupported',
          retryAt: now,
        };
      } else {
        const failure = previewRefusal(error);
        if (failure.kind === 'refused') {
          this.previews.refuse(team, now);
          this.log.info('stream_capability_refused', { reason: failure.reason });
          receipt = { attempts, outcome: 'permanent_failure', errorCode: 'stream_refused' };
        } else if (failure.kind === 'deferred') {
          this.previews.pause(team, failure.retryAfterMs, now);
          receipt = {
            attempts,
            outcome: 'retryable',
            errorCode: 'transport_retryable',
            retryAt: now + failure.retryAfterMs,
          };
        } else receipt = { attempts, outcome: 'unknown', errorCode: 'transport_uncertain' };
      }
    }
    let settled: ChannelRunView;
    try {
      check();
      settled = await this.client.mutate(fence, 'preview/settle', { receipt }, signal);
      assertView(settled, fence, this.config.CHANNEL_ID);
      if (
        settled.preview?.outcome !== receipt.outcome ||
        settled.preview.externalMessageKey !== receipt.externalMessageKey
      )
        throw new Error('Preview settlement not persisted');
    } catch (error) {
      // Unrecorded, the message would stay beside the final answer: nobody else knows of it.
      if (started) await this.discardPreview(run, bundle, started);
      throw error;
    }
    if (started && receipt.externalMessageKey) {
      const sentTasks = new Map(initialTasks?.updates.map((u) => [u.id, u.status]) ?? []);
      this.previews.keep(run.runId, {
        key: receipt.externalMessageKey,
        team,
        channel: started.channel,
        ts: started.ts,
        shown: first.text,
        startedAt: now,
        lastWrite: now,
        closed: false,
        ...(taskMode
          ? {
              taskDisplayMode: taskMode,
              tasks: sentTasks,
              planAnnounced: initialTasks?.planAdded ?? false,
            }
          : {}),
      });
      if (first.note) await this.stopPreview(settled, bundle, signal);
    }
    return { ...settled, live: run.live };
  }

  /** Checks whether the sole required message part can finalize the live stream in place. */
  private inPlaceStream(
    run: ChannelRunView,
    parts: readonly ChannelDeliveryPart[],
    renderer: string,
  ): {
    operationId: string;
    key: string;
    channel: string;
    ts: string;
    tail: string;
    taskDisplayMode: 'timeline' | 'plan' | undefined;
    tasks: SlackStreamChunk[];
    blocks: ReturnType<typeof durableSlackMessage>['blocks'];
  } | null {
    const key = run.preview?.outcome === 'confirmed' ? run.preview.externalMessageKey : undefined;
    if (!key) return null;
    const now = Date.now();
    const stream = this.previews.stream(run.runId, now);
    if (
      !stream ||
      stream.key !== key ||
      stream.closed ||
      now - stream.startedAt >= PREVIEW_LIFETIME_MS
    )
      return null;
    const part = parts[0];
    if (!part) return null;
    const receipt = deliveryReceipt(run, part.operationId);
    if (
      !['planned', 'retryable'].includes(receipt.outcome) ||
      receipt.externalMessageKey ||
      receipt.attempts >= 5 ||
      (receipt.retryAt ?? 0) > now
    )
      return null;
    const finalized = streamFinalization(run, parts, stream.shown, renderer, this.config.APP_TITLE);
    if (!finalized) return null;
    const closingTasks: SlackStreamChunk[] = [];
    if (stream.taskDisplayMode && stream.terminalTasks?.length) {
      const sent = stream.tasks ?? new Map<string, ChannelRunTaskStatus>();
      const unseen = stream.terminalTasks.filter((task) => !sent.has(task.id));
      const keptUnseen = new Set(unseen.slice(-MAX_FINALIZE_NEW_TASKS).map((task) => task.id));
      const relevant = stream.terminalTasks.filter(
        (task) => sent.has(task.id) || keptUnseen.has(task.id),
      );
      const terminal = buildTaskChunks(
        relevant,
        sent,
        stream.taskDisplayMode,
        stream.planAnnounced === true,
      );
      closingTasks.push(...terminal.chunks);
    }
    return {
      operationId: part.operationId,
      key,
      channel: stream.channel,
      ts: stream.ts,
      tail: finalized.tail,
      taskDisplayMode: stream.taskDisplayMode,
      tasks: closingTasks,
      blocks: finalized.blocks,
    };
  }

  /** Ends the run's streamed reply where it is, once; it keeps its text until the final answer. */
  private async stopPreview(
    run: ChannelRunView,
    bundle: ChannelBundle,
    signal: AbortSignal,
  ): Promise<void> {
    const key = run.preview?.outcome === 'confirmed' ? run.preview.externalMessageKey : undefined;
    if (!key) return;
    const now = Date.now();
    const stream = this.previews.stream(run.runId, now);
    if (stream?.key === key && stream.closed) return;
    const target = messageAddress(run, key);
    this.previews.keep(run.runId, {
      key,
      team: run.admission.actor.teamId,
      ...target,
      shown: stream?.key === key ? stream.shown : '',
      startedAt: stream?.key === key ? stream.startedAt : now,
      lastWrite: now,
      closed: true,
    });
    try {
      await this.slack.stopStream(
        bundle.credentials.botToken,
        { ...target, ...streamSession(run, bundle) },
        AbortSignal.any([signal, AbortSignal.timeout(2000)]),
      );
    } catch {
      this.log.warn('optional_preview_stop_unavailable');
    }
  }

  private async discardPreview(
    run: ChannelRunView,
    bundle: ChannelBundle,
    started: { channel: string; ts: string },
  ): Promise<void> {
    const token = bundle.credentials.botToken;
    try {
      await this.slack.stopStream(
        token,
        { ...started, ...streamSession(run, bundle) },
        AbortSignal.timeout(2000),
      );
    } catch {
      /* The message is deleted either way. */
    }
    try {
      // Its own time limit: a slow stop must not keep the delete from being sent.
      await this.slack.deleteMessage(token, started, AbortSignal.timeout(2000));
    } catch {
      this.log.warn('optional_preview_cleanup_unavailable');
    }
  }

  /**
   * Deletes messages that the delivered reply made pointless and returns those that another try may
   * still remove. Only the last try warns about one that failed for a passing reason.
   */
  private async cleanUp(
    run: ChannelRunView,
    token: string,
    messages: Leftover[],
    signal: AbortSignal,
    last = false,
  ): Promise<Leftover[]> {
    const left: Leftover[] = [];
    for (const message of messages) {
      const { key, kind } = message;
      const isReply = run.receipts.some((receipt) => receipt.externalMessageKey === key);
      if (isReply && kind === 'preview') {
        // Finished in place: the streamed message is the reply.
        this.previews.forget(run.runId);
        continue;
      }
      try {
        if (isReply) throw new SlackWriteError('permanent');
        await this.slack.deleteMessage(token, messageAddress(run, key), signal);
        if (kind === 'preview') this.previews.forget(run.runId);
      } catch (error) {
        if (!last && error instanceof SlackWriteError && error.outcome !== 'permanent')
          left.push(message);
        else this.log.warn(`optional_${kind}_cleanup_unavailable`);
      }
    }
    return left;
  }

  /** Slack's own stop on the streamed reply asks for the same cancellation as the Stop button. */
  private async stopRequested(run: ChannelRunView, signal: AbortSignal): Promise<void> {
    try {
      await this.client.cancel(
        run.runId,
        run.admission.actor,
        run.revision,
        run.admission.externalChannelId,
        signal,
      );
      this.log.info('preview_stop_requested');
    } catch {
      this.log.warn('preview_stop_unconfirmed');
    }
  }

  /**
   * Says that a finished answer did not arrive: in the status message, or without one in a short
   * message in the thread.
   */
  private async reportUndelivered(
    run: ChannelRunView,
    token: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (run.snapshot?.status !== 'completed') return;
    const { progress } = run;
    const key = progress?.outcome === 'confirmed' ? progress.externalMessageKey : undefined;
    const text = ':warning: The agent completed, but Slack could not deliver the reply.';
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(CLEANUP_MS)]);
    try {
      if (!key) {
        await this.slack.postMessage(token, { ...address(run), text }, bounded);
        return;
      }
      if (run.receipts.some((receipt) => receipt.externalMessageKey === key))
        throw new Error('Progress address overlaps answer');
      await this.slack.updateMessageOnce(
        token,
        { ...progressAddress(run), text, blocks: [] },
        bounded,
      );
    } catch {
      this.log.warn('optional_progress_cleanup_unavailable');
    }
  }

  private retryable(receipt: ChannelDeliveryReceipt): void {
    if (
      !['planned', 'retryable'].includes(receipt.outcome) ||
      receipt.upload ||
      receipt.attempts >= 5 ||
      (receipt.retryAt ?? 0) > Date.now()
    )
      throw new Error('Delivery deferred or awaits reconciliation');
  }

  private async settle(
    run: ChannelRunView,
    fence: ChannelRunFence,
    receipt: ChannelDeliveryReceipt,
    signal: AbortSignal,
  ): Promise<ChannelRunView> {
    const { upload: checkpoint, ...wire } = receipt;
    const updated = await this.client.mutate(fence, 'delivery/settle', { receipt: wire }, signal);
    const stored = deliveryReceipt(updated, receipt.operationId);
    if (
      stored.outcome !== receipt.outcome ||
      stored.externalMessageKey !== receipt.externalMessageKey ||
      stored.externalFileId !== receipt.externalFileId ||
      (checkpoint &&
        (stored.upload?.fileId !== checkpoint.fileId || stored.upload.stage !== checkpoint.stage))
    )
      throw new Error('Delivery settlement not persisted');
    return updated;
  }

  private async progress(
    run: ChannelRunView,
    fence: ChannelRunFence,
    bundle: ChannelBundle,
    signal: AbortSignal,
    check: () => void,
    lastWrite: number,
  ): Promise<ChannelRunView> {
    if (run.plan || terminalStates.has(run.state) || run.state === 'blocked') return run;
    let progress = run.progress;
    if (terminalSnapshot(run) && !progress?.externalMessageKey) return run;
    if (
      progress &&
      (progress.rendererVersion !== progressRenderer ||
        ['unknown', 'inflight', 'permanent_failure'].includes(progress.outcome))
    )
      return run;
    const text = progressText(run);
    if (!progress || progress.outcome === 'confirmed') {
      if (progress?.text === text) return run;
      const revision = (progress?.revision ?? 0) + 1;
      check();
      run = await this.client.mutate(
        fence,
        'progress/plan',
        { revision, rendererVersion: progressRenderer, text },
        signal,
      );
      progress = run.progress;
      if (!progress || progress.revision !== revision || progress.text !== text)
        throw new Error('Progress plan not persisted');
    }
    if (!['planned', 'retryable'].includes(progress.outcome) || progress.text.length > 4000)
      throw new Error('Unsupported progress state');
    if ((progress.retryAt ?? 0) > Date.now()) return run;
    if (Date.now() < lastWrite + 1000)
      await delay(lastWrite + 1000 - Date.now(), undefined, { signal });
    check();
    const revision = progress.revision;
    run = await this.client.mutate(fence, 'progress/begin', { revision }, signal);
    progress = run.progress;
    if (
      !progress ||
      progress.revision !== revision ||
      progress.outcome !== 'inflight' ||
      progress.rendererVersion !== progressRenderer ||
      !progress.text ||
      progress.text.length > 4000
    )
      throw new Error('Progress begin not persisted');
    const target = address(run);
    const blocks = statusBlocks(run, progress.text);
    let receipt: Omit<ChannelDeliveryReceipt, 'operationId'>;
    let created: { channel: string; ts: string } | undefined;
    check();
    try {
      if (progress.attempts > 5) throw new SlackWriteError('permanent');
      let posted: { channel: string; ts: string };
      if (progress.externalMessageKey) {
        posted = await this.slack.updateMessageOnce(
          bundle.credentials.botToken,
          { ...progressAddress(run), text: progress.text, blocks },
          signal,
        );
      } else
        posted = created = await this.slack.postMessage(
          bundle.credentials.botToken,
          { ...target, text: progress.text, blocks },
          signal,
        );
      receipt = {
        attempts: progress.attempts,
        outcome: 'confirmed',
        externalMessageKey: `${posted.channel}:${posted.ts}`,
      };
    } catch (error) {
      receipt = writeOutcome(error, progress.attempts);
    }
    try {
      check();
      run = await this.client.mutate(fence, 'progress/settle', { revision, receipt }, signal);
    } catch (error) {
      if (created) await this.discardUnrecorded(fence, bundle, created);
      throw error;
    }
    if (
      run.progress?.revision !== revision ||
      run.progress.outcome !== receipt.outcome ||
      (receipt.outcome === 'confirmed' &&
        run.progress.externalMessageKey !== receipt.externalMessageKey)
    )
      throw new Error('Progress settlement not persisted');
    return run;
  }

  /**
   * Deletes a status message of a run that an update stopped before the message was recorded: the
   * notice takes back only what is stored.
   */
  private async discardUnrecorded(
    fence: ChannelRunFence,
    bundle: ChannelBundle,
    message: { channel: string; ts: string },
  ): Promise<void> {
    const limit = AbortSignal.timeout(this.config.API_CALL_TIMEOUT_MS);
    try {
      if (!(await this.client.renew(fence, limit).then(() => false, isInterrupted))) return;
      await this.slack.deleteMessage(bundle.credentials.botToken, message, limit);
    } catch {
      this.log.warn('optional_progress_cleanup_unavailable');
    }
  }

  private async artifact(
    run: ChannelRunView,
    fence: ChannelRunFence,
    part: ChannelDeliveryPart,
    bundle: ChannelBundle,
    signal: AbortSignal,
    check: () => void,
  ): Promise<ChannelRunView> {
    const artifacts = run.snapshot?.artifacts ?? [];
    const artifact = artifacts.find((item) => item.artifactId === part.artifactId);
    if (!artifact || artifacts.length > 20 || part.required || part.presentation)
      throw new Error('Unsupported artifact part');
    let receipt = deliveryReceipt(run, part.operationId);
    if (['confirmed', 'unknown', 'permanent_failure'].includes(receipt.outcome)) return run;
    if (
      !['planned', 'retryable'].includes(receipt.outcome) ||
      receipt.upload ||
      (receipt.retryAt ?? 0) > Date.now()
    )
      throw new Error('Artifact deferred or awaits reconciliation');
    check();
    run = await this.client.mutate(
      fence,
      'delivery/begin',
      { operationId: part.operationId },
      signal,
    );
    receipt = deliveryReceipt(run, part.operationId);
    if (receipt.outcome !== 'inflight' || receipt.upload)
      throw new Error('Artifact begin not persisted');
    const settle = async (outcome: ChannelDeliveryReceipt['outcome'], errorCode?: string) => {
      check();
      run = await this.settle(run, fence, { ...receipt, outcome, errorCode }, signal);
      if (outcome === 'retryable') throw new Error('Artifact retry deferred');
      return run;
    };
    if (receipt.attempts > 5) return settle('permanent_failure', 'artifact_retry_exhausted');
    let bytes: Buffer;
    try {
      bytes = await this.client.artifact(fence, artifact, signal);
    } catch (error) {
      if (
        error instanceof ServiceError &&
        [401, 403, 409].includes(error.status) &&
        !FILE_REFUSALS.has(error.code)
      )
        throw error;
      return settle('permanent_failure', 'artifact_unavailable');
    }
    check();
    let allocation: { fileId: string; uploadUrl: string };
    try {
      allocation = await this.slack.allocateArtifact(
        bundle.credentials.botToken,
        artifact.filename,
        artifact.bytes,
        signal,
      );
    } catch (error) {
      const outcome = writeOutcome(error, receipt.attempts);
      receipt.retryAt = outcome.retryAt;
      return settle(outcome.outcome, outcome.errorCode);
    }
    const checkpoint = async (stage: 'allocated' | 'uploaded') => {
      check();
      const upload = { fileId: allocation.fileId, stage };
      run = await this.client.mutate(
        fence,
        'delivery/checkpoint',
        { operationId: part.operationId, attempts: receipt.attempts, upload },
        signal,
      );
      const stored = deliveryReceipt(run, part.operationId);
      if (
        stored.outcome !== 'inflight' ||
        stored.attempts !== receipt.attempts ||
        stored.upload?.fileId !== upload.fileId ||
        stored.upload.stage !== stage
      )
        throw new Error('Upload checkpoint not persisted');
      receipt = stored;
    };
    await checkpoint('allocated');
    check();
    try {
      await this.slack.uploadArtifact(allocation.uploadUrl, bytes, signal);
    } catch {
      // Nobody sees a file before its upload is completed, and this one never is.
      return settle('permanent_failure', 'artifact_upload_failed');
    }
    await checkpoint('uploaded');
    check();
    const target = address(run);
    try {
      await this.slack.completeArtifact(
        bundle.credentials.botToken,
        {
          channel: target.channel,
          threadTs: target.thread_ts,
          fileId: allocation.fileId,
          filename: artifact.filename,
        },
        signal,
      );
    } catch (error) {
      const refused = error instanceof SlackWriteError && error.outcome !== 'unknown';
      return refused
        ? settle('permanent_failure', 'artifact_completion_refused')
        : settle('unknown', 'artifact_completion_uncertain');
    }
    receipt.externalFileId = allocation.fileId;
    return settle('confirmed');
  }

  /** Best effort, once the run is settled: see `privateReason`. */
  private async tellPrivately(
    run: ChannelRunView,
    bundle: ChannelBundle,
    signal: AbortSignal,
    signInUrl?: string,
  ): Promise<void> {
    const reason = privateReason(run, this.config.APP_TITLE, signInUrl);
    if (!reason) return;
    try {
      await sendNotice(
        this.slack,
        bundle.credentials.botToken,
        { ...this.privately(run), ...reason },
        this.log,
        signal,
      );
    } catch {
      this.log.warn('slack_private_reason_unavailable');
    }
  }

  /**
   * Hydrates bounded prior Slack thread replies for `@Bot` channel thread mentions before response
   * preparation (never on webhook ingress, and never re-fetched on lease yields after queuing).
   * Subsequent turns in the same actor lane hydrate only intervening replies from other thread
   * participants so collaborative threads stay coherent without duplicating `previous_response_id`.
   */
  /**
   * Downloads and uploads inbound Slack attachments admitted on the asking user's triggering
   * message after claim/authority verification, skipping already-staged files on retry.
   */
  private async stageInboundFiles(
    run: ChannelRunView,
    fence: ChannelRunFence,
    bundle: ChannelBundle,
    signal: AbortSignal,
    check: () => void,
  ): Promise<ChannelRunView> {
    const files = run.admission.files;
    if (run.state !== 'queued' || !files?.length) return run;
    let current = run;
    let stagedAny = false;
    for (const ref of files) {
      check();
      if (current.cancellationRequested) return current;
      const alreadyRecorded =
        current.inboundFiles?.ingested.some((item) => item.externalFileId === ref.externalFileId) ||
        current.inboundFiles?.skipped.some((item) => item.externalFileId === ref.externalFileId);
      if (alreadyRecorded) continue;
      stagedAny = true;
      if (ref.bytes > CHANNEL_INBOUND_MAX_FILE_BYTES) {
        const result = await this.client.skipInboundFile(
          fence,
          ref.externalFileId,
          'too_large',
          signal,
        );
        current = result.run;
        continue;
      }
      const downloaded = await this.slack.downloadFile(
        bundle.credentials.botToken,
        ref.downloadUrl,
        CHANNEL_INBOUND_MAX_FILE_BYTES,
        signal,
        ref.mediaType,
      );
      check();
      if (!downloaded.ok) {
        const result = await this.client.skipInboundFile(
          fence,
          ref.externalFileId,
          downloaded.reason,
          signal,
        );
        current = result.run;
        continue;
      }
      const uploaded = await this.client.uploadInboundFile(
        fence,
        ref.externalFileId,
        downloaded.bytes,
        signal,
      );
      current = uploaded.run;
    }
    if (current.cancellationRequested) return current;
    const willProceed =
      current.admission.input.trim().length > 0 || (current.inboundFiles?.ingested.length ?? 0) > 0;
    const hasNoticeableSkips =
      (current.inboundFiles?.skipped.length ?? 0) > 0 ||
      (current.admission.overflowFiles ?? 0) > 0 ||
      (current.admission.unreadableFiles ?? 0) > 0;
    if (stagedAny && willProceed && hasNoticeableSkips) {
      try {
        const target = address(current);
        await sendNotice(
          this.slack,
          bundle.credentials.botToken,
          {
            channel: target.channel,
            user: current.admission.actor.externalUserId,
            text: formatSkippedFilesNotice(current),
            thread: target.thread_ts,
            ...(current.admission.externalThreadKey !== current.admission.externalMessageKey
              ? { channelThread: target.thread_ts }
              : {}),
          },
          this.log,
          signal,
        );
      } catch {
        this.log.warn('slack_inbound_file_notice_failed');
      }
    }
    return current;
  }

  private async hydrateThreadContext(
    initial: ChannelRunView,
    bundle: ChannelBundle,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    if (initial.state !== 'queued' || bundle.channel.threadContext === 'off') return undefined;
    const { externalChannelId, externalThreadKey, externalMessageKey, eventId, input, actor } =
      initial.admission;
    if (externalChannelId.startsWith('D')) return undefined;
    if (eventId.startsWith('slack-shortcut-') || input.includes('<slack_thread_context>'))
      return undefined;
    const prefix = `${externalChannelId}:`;
    if (!externalThreadKey.startsWith(prefix) || !externalMessageKey.startsWith(prefix))
      return undefined;
    const threadTs = externalThreadKey.slice(prefix.length);
    const messageTs = externalMessageKey.slice(prefix.length);
    if (!threadTs || !messageTs || threadTs === messageTs) return undefined;
    const afterTs =
      initial.previousExternalMessageKey && initial.previousExternalMessageKey.startsWith(prefix)
        ? initial.previousExternalMessageKey.slice(prefix.length)
        : undefined;
    const excludeTsList = (initial.previousDeliveredMessageKeys ?? [])
      .filter((key) => key.startsWith(prefix))
      .map((key) => key.slice(prefix.length))
      .filter(Boolean);
    const fetched = await fetchThreadMessages(
      this.slack,
      bundle.credentials.botToken,
      {
        channel: externalChannelId,
        threadTs,
        ...(afterTs ? { oldest: afterTs, afterTs } : {}),
        latest: messageTs,
        excludeTs: messageTs,
        ...(excludeTsList.length ? { excludeTsList } : {}),
        botUserId: bundle.channel.slack.botUserId,
        botName: bundle.agent.name,
        requesterUserId: actor.externalUserId,
        ownOnly: bundle.channel.threadContext === 'own',
      },
      signal,
    );
    if (!fetched.ok) {
      this.log.warn('slack_thread_context_unavailable', { reason: fetched.reason });
      return undefined;
    }
    if (!fetched.messages.length) return undefined;
    return buildHydratedThreadContext(formatThreadTranscript(fetched.messages, fetched.truncated), {
      intervening: Boolean(afterTs),
    });
  }

  private async lifecycle(
    run: ChannelRunView,
    bundle: ChannelBundle,
    phase: 'started' | 'completed' | 'failed',
    signal: AbortSignal,
  ): Promise<void> {
    if (isHidden(run) || !bundle.gateway.lifecycleReactions) return;
    await this.react(
      run,
      bundle,
      AbortSignal.any([signal, AbortSignal.timeout(2000)]),
      phase === 'started'
        ? [
            ['add', 'eyes'],
            ['add', 'hourglass_flowing_sand'],
          ]
        : [
            ['remove', 'hourglass_flowing_sand'],
            ['add', phase === 'completed' ? 'white_check_mark' : 'warning'],
          ],
    );
  }

  /** False when a reaction may be changed by trying again. */
  private async react(
    run: ChannelRunView,
    bundle: ChannelBundle,
    signal: AbortSignal,
    reactions: ReadonlyArray<readonly ['add' | 'remove', string]>,
  ): Promise<boolean> {
    if (!bundle.gateway.lifecycleReactions) return true;
    const prefix = run.admission.externalChannelId + ':';
    const ts = run.admission.externalMessageKey.slice(prefix.length);
    if (!run.admission.externalMessageKey.startsWith(prefix) || !ts || /[:\s]/.test(ts))
      return true;
    try {
      for (const [operation, name] of reactions)
        await this.slack.reaction(
          bundle.credentials.botToken,
          operation,
          run.admission.externalChannelId,
          ts,
          name,
          signal,
        );
    } catch (error) {
      this.log.warn('optional_lifecycle_unavailable');
      return error instanceof SlackWriteError && error.outcome === 'permanent';
    }
    return true;
  }

  /**
   * Sends one actor-private ephemeral key-value approval card when a run pauses for a simple
   * single-tool approval, bounded per `(tenant, channel, run, action)` in-process so re-yielding
   * never duplicates the card and the thread's Review request button always remains usable.
   *
   * A private run has no such button in the thread, so there every request is sent: with buttons
   * where they fit, else with the Review request button, and as a direct message with a link when
   * Slack refuses a private reply, since buttons only work in the channel of the run. A private
   * card is gone once Slack reloads, so it is sent again when the person writes in the thread.
   */
  private async proactiveApprovalCard(
    run: ChannelRunView,
    bundle: ChannelBundle,
    signal: AbortSignal,
  ): Promise<void> {
    const pending = run.snapshot?.pendingAction;
    const now = Date.now();
    const hidden = isHidden(run);
    if (
      !pending?.actionId ||
      (!hidden && pending.kind !== 'tool_approval') ||
      pending.expiresAt <= now
    )
      return;
    const asked = `${bundle.channel.tenantId}:${run.channelId}:${run.runId}:${pending.actionId}`;
    const key = hidden && run.waiting ? `${asked}:${run.waiting}` : asked;
    const suppressUntil = this.sentApprovals.get(key);
    if (suppressUntil != null && suppressUntil > now) return;
    const markHandled = (until: number = pending.expiresAt) => {
      const current = Date.now();
      for (const [entry, expiresAt] of this.sentApprovals) {
        if (expiresAt <= current) this.sentApprovals.delete(entry);
      }
      if (!this.sentApprovals.has(key) && this.sentApprovals.size >= MAX_PROACTIVE_APPROVAL_CARDS) {
        let soonestKey: string | undefined;
        let soonestExpiry = Number.POSITIVE_INFINITY;
        for (const [entry, expiresAt] of this.sentApprovals) {
          if (expiresAt < soonestExpiry) {
            soonestExpiry = expiresAt;
            soonestKey = entry;
          }
        }
        if (soonestKey) this.sentApprovals.delete(soonestKey);
      }
      this.sentApprovals.set(key, Math.min(pending.expiresAt, until));
    };
    const target = address(run);
    // Without a public message there may be no thread yet, and Slack shows nothing private in one.
    const thread = hidden && !run.waiting ? this.privately(run).channelThread : target.thread_ts;
    try {
      const review = await this.client.review(
        run.runId,
        run.admission.actor,
        run.revision,
        target.channel,
        signal,
      );
      if (review.actionId !== pending.actionId) return;
      const simple =
        review.pendingAction?.expiresAt &&
        !review.pendingDecision &&
        review.pendingAction.actionId === pending.actionId &&
        simpleToolApproval(review.pendingAction);
      let card: ReturnType<typeof approvalCardMessage> | undefined;
      if (simple && review.pendingAction?.expiresAt)
        card = approvalCardMessage(
          {
            runId: run.runId,
            revision: run.revision,
            actionId: review.actionId,
            channelId: target.channel,
            actorId: run.admission.actor.externalUserId,
            expiresAt: review.pendingAction.expiresAt,
          },
          review.pendingAction,
          review.url,
          this.config.APP_TITLE,
        );
      if (!card && hidden && !review.pendingDecision)
        card = { text: progressText(run), blocks: statusBlocks(run, progressText(run))! };
      if (!card) {
        markHandled();
        return;
      }
      markHandled();
      try {
        try {
          await sendPrivate(
            this.slack,
            bundle.credentials.botToken,
            { ...target, thread_ts: thread, user: run.admission.actor.externalUserId, ...card },
            signal,
          );
        } catch (error) {
          const refused = hidden && refusal(error);
          if (!refused) throw error;
          await this.askElsewhere(run, bundle, review.url, refused, signal);
        }
      } catch (error) {
        // Nothing in the channel leads to the request of a private run, so it is sent again.
        if (hidden) this.sentApprovals.delete(key);
        if (error instanceof SlackWriteError && error.outcome === 'retryable') {
          if (error.retryAfterMs > 0) markHandled(Date.now() + error.retryAfterMs);
          else this.sentApprovals.delete(key);
        }
        throw error;
      }
    } catch {
      this.log.warn('proactive_approval_card_unavailable');
    }
  }

  /** Sends the person of a private run to LibreChat to answer what it asks, by direct message. */
  private async askElsewhere(
    run: ChannelRunView,
    bundle: ChannelBundle,
    url: string,
    refused: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (!safePrivateURL(url)) throw new Error('Invalid private review link');
    const title = this.config.APP_TITLE;
    const text = `Your input is needed. Open it in ${title} to continue.`;
    await redirect(
      this.slack,
      bundle.credentials.botToken,
      {
        ...this.privately(run),
        text,
        blocks: [
          { type: 'section', text: { type: 'plain_text', text } },
          {
            type: 'actions',
            elements: [
              {
                type: 'button',
                text: { type: 'plain_text', text: `Review in ${title}` },
                action_id: 'channel_run_open',
                url,
              },
            ],
          },
        ],
      },
      refused,
      this.log,
      signal,
    );
  }
}
