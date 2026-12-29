import type { AccountingBasis, ResponseAccounting } from './responseAccounting';

export const CHANNEL_DELIVERY_TEXT_MAX_CHARS = 40_000;
export const CHANNEL_DELIVERY_PRESENTATION_MAX_BYTES = 64_000;
/** The most text of an unfinished answer a run's view carries; Slack streams at most 12,000. */
export const CHANNEL_PREVIEW_MAX_CHARS = 12_000;
/** Hard upper bound on hydrated Slack thread context attached when preparing a run's response. */
export const CHANNEL_THREAD_CONTEXT_MAX_CHARS = 16_000;
/** How the thread context names the files of a message, which the agent gets no more of. */
export const CHANNEL_FILE_NAMES = 'Attached in Slack';
/** Normalizes a Slack file name so transcript escaping and unopened-file checks see the same name. */
export function sanitizeChannelFileName(name: string): string {
  return name
    .replace(/[\p{Cc}\p{Cf}[\]<>]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
/** Starts the event ID of a run that holds the text of a whole thread as its input. */
export const CHANNEL_SUMMARIZE_EVENT_PREFIX = 'slack-shortcut-summarize:';
/** The same, stating that the text holds only what the asking person wrote. */
export const CHANNEL_SUMMARIZE_OWN_EVENT_PREFIX = `${CHANNEL_SUMMARIZE_EVENT_PREFIX}own:`;
/** Hard ceilings for inbound Slack attachments per turn (further tightened by fileConfig). */
export const CHANNEL_INBOUND_MAX_FILES = 4;
export const CHANNEL_INBOUND_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const CHANNEL_INBOUND_MAX_TOTAL_BYTES = 20 * 1024 * 1024;
export const CHANNEL_INBOUND_MAX_TEXT_FALLBACK_CHARS = 32_000;
/**
 * A run is stored in one document (at most 16 MiB). JSON escaping can expand
 * strings sixfold; eightfold leaves room for the service's lease envelope.
 * This is a protocol safety ceiling, not an operator rendering preference.
 */
export const CHANNEL_RUN_MAX_JSON_BYTES = 128 * 1024 * 1024;

/** A run was refused until its user signs in again; the response's `url` is where they can. */
export const CHANNEL_SIGN_IN_REQUIRED = 'channel_sign_in_required';
/** The page that lets runs act for a user who is away. */
export const BACKGROUND_SIGN_IN_PATH = '/background-sign-in';

/** Verified transport identities are supplied by the gateway, never by Agent output. */
export interface SlackChannelRunActor {
  provider?: never;
  applicationId?: never;
  guildId?: never;
  teamId: string;
  appId: string;
  externalUserId: string;
}

export interface DiscordChannelRunActor {
  provider: 'discord';
  applicationId: string;
  guildId: string;
  externalUserId: string;
  teamId?: never;
  appId?: never;
}

export type ProviderChannelRunActor = SlackChannelRunActor | DiscordChannelRunActor;

export type ChannelRunActor = SlackChannelRunActor;

export interface ChannelRunPrincipal {
  userId: string;
  channelRevision: string;
  linkId?: string;
  linkRevision?: string;
}

/** Bounded inbound Slack attachment descriptor admitted with a user message. */
export interface ChannelInboundFileRef {
  externalFileId: string;
  filename: string;
  mediaType: string;
  bytes: number;
  downloadUrl: string;
  mode?: string;
}

export type ChannelInboundFileSkipReason =
  | 'missing_scope'
  | 'too_large'
  | 'total_limit'
  | 'unsupported_type'
  | 'vision_disabled'
  | 'files_disabled'
  | 'document_unsupported'
  | 'invalid_content'
  | 'download_failed';

export interface ChannelIngestedFileView {
  externalFileId: string;
  filename: string;
  mediaType: string;
  bytes: number;
  kind: 'image' | 'document' | 'text';
  fileId?: string;
}

export interface ChannelIngestedFile extends ChannelIngestedFileView {
  /** Bounded UTF-8 fallback content when provider lacks native document input for CSV/snippets. */
  inlineText?: string;
}

export interface ChannelSkippedFile {
  externalFileId: string;
  filename: string;
  reason: ChannelInboundFileSkipReason;
}

export interface ChannelRunInboundFilesView {
  ingested: ChannelIngestedFileView[];
  skipped: ChannelSkippedFile[];
}

export type ChannelResponseInputPart =
  | { type: 'input_text'; text: string }
  | { type: 'input_image'; file_id: string; detail?: 'auto' | 'low' | 'high' }
  | { type: 'input_file'; file_id: string; filename?: string };

export interface ChannelResponseInputItem {
  type?: 'message';
  role: 'user';
  content: ChannelResponseInputPart[];
}

export type ChannelResponseInput = string | ChannelResponseInputItem[];

/** Why a run was refused for good before it started; `start_refused` stands for every other reason. */
export const CHANNEL_RUN_REFUSALS = [
  'access_denied',
  'model_not_found',
  'response_not_found',
  'insufficient_quota',
  'terms_not_accepted',
  'content_policy_violation',
  'TWO_FACTOR_ENROLLMENT_REQUIRED',
  'background_sign_in_required',
  'start_refused',
] as const;
export type ChannelRunRefusal = (typeof CHANNEL_RUN_REFUSALS)[number];
/** The most a plugin may say to the sender about a message it refused. */
export const CHANNEL_REFUSAL_REASON_MAX_CHARS = 500;

/**
 * Why a run that had started failed, chosen by LibreChat where the failure happens and worded by
 * the gateway. None of them carries any part of the failure's own text.
 */
export const CHANNEL_RUN_FAILURES = [
  'model_sign_in',
  'user_key',
  'model_unavailable',
  'model_busy',
  'input_too_long',
  'content_blocked',
  'step_limit',
  'timed_out',
  'tool_sign_in',
  'tool_missing',
  'tool_denied',
  'tool_unavailable',
  'plugin_refused',
  'plugin_check_failed',
  'update_interrupted',
  'access_unchecked',
] as const;
export type ChannelRunFailure = (typeof CHANNEL_RUN_FAILURES)[number];

export type ChannelRunFailureCode =
  | ChannelRunRefusal
  | ChannelRunFailure
  | 'waited_too_long'
  | 'review_expired'
  | 'inbound_files_missing_scope'
  | 'inbound_files_vision_disabled'
  | 'inbound_files_disabled'
  | 'inbound_files_document_unsupported'
  | 'inbound_files_too_large'
  | 'inbound_files_unsupported_type'
  | 'inbound_files_unreadable';

export interface ChannelRunAdmission {
  eventId: string;
  externalChannelId: string;
  externalThreadKey: string;
  externalMessageKey: string;
  actor: ChannelRunActor;
  /** May be empty only when `files` is non-empty. */
  input: string;
  /** Set by LibreChat where `input` could not be protected, so the run is refused without it. */
  withheld?: true;
  files?: ChannelInboundFileRef[];
  /** Count of additional files dropped at ingress beyond `CHANNEL_INBOUND_MAX_FILES`. */
  overflowFiles?: number;
  /** Count of external or non-Slack attachments dropped at ingress. */
  unreadableFiles?: number;
}

export type ChannelRunState =
  | 'queued'
  | 'executing'
  | 'requires_action'
  | 'delivering'
  | 'delivered'
  | 'failed'
  | 'cancelled'
  | 'blocked';

export interface ChannelRunFence {
  runId: string;
  owner: string;
  epoch: number;
}

export interface ChannelRunUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedTokens?: number;
  reasoningTokens?: number;
}

export interface ChannelSummaryMetric<T> {
  coverage: 'complete' | 'partial' | 'unavailable';
  coveredRuns: number;
  /** Present only when every expected run is covered. */
  value?: T;
  /** A known subtotal, never presented as the full thread total. */
  knownValue?: T;
}

/** Current run plus prior attempts in this actor/link revision's lane, not other thread actors. */
export interface ChannelRunSummary {
  version: 1;
  scope: 'actor_lane';
  throughSequence: number;
  includesCurrent: true;
  priorRuns: number;
  expectedRuns: number;
  observedRuns: number;
  costUSD: ChannelSummaryMetric<string> & { basis?: AccountingBasis };
  /** Sum of per-run admission-to-final durations, not the thread's wall-clock span. */
  elapsedMs: ChannelSummaryMetric<number>;
  tokens: ChannelSummaryMetric<
    Pick<ChannelRunUsage, 'inputTokens' | 'outputTokens' | 'totalTokens'>
  >;
  /** Existing authorized trace UI session; never a collector URL or a raw OAuth URL. */
  session?: { url: string };
}

/** Why a completed run's answer is not whole. */
export type ChannelRunIncomplete = 'max_output_tokens' | 'max_tool_calls' | 'content_filter';

/** This is a safe projection, not the Agent transcript or private reasoning. */
export interface ChannelRunSnapshot {
  recovery?: 'execution_state_unavailable';
  responseId?: string;
  text: string;
  status: 'running' | 'requires_action' | 'completed' | 'failed' | 'cancelled';
  /** Stable machine-readable failure code mapped to user-safe copy by the channel renderer. */
  failureCode?: ChannelRunFailureCode;
  /** What a plugin said about a message it refused. For its sender alone, and always shown as text. */
  failureReason?: string;
  /** The answer was written without tools that did not load, for this reason. */
  toolsLeftOut?: ChannelRunFailureCode;
  incomplete?: ChannelRunIncomplete;
  /** True when a failed run hit a transient error and may be retried by its actor. */
  retryable?: boolean;
  elapsedMs: number;
  usage?: ChannelRunUsage;
  accounting?: ResponseAccounting;
  summary?: ChannelRunSummary;
  artifacts?: ChannelArtifact[];
  artifactsUnavailable?: boolean;
  activity?: 'working' | 'tool_requested' | 'tool_finished';
  pendingAction?: {
    actionId: string;
    kind: 'tool_approval' | 'ask_user_question' | 'oauth';
    expiresAt: number;
  };
}

export interface ChannelArtifact {
  artifactId: string;
  filename: string;
  mediaType: string;
  bytes: number;
  sha256: string;
}

/** A deterministic render plan is immutable once its first transport operation starts. */
export interface ChannelDeliveryPart {
  operationId: string;
  kind: 'message' | 'artifact';
  required: boolean;
  text: string;
  /** Provider-defined, versioned JSON presentation; immutable alongside the text fallback. */
  presentation?: { format: string; payload: string };
  /** Optional diagnostic operation; reauthorized independently of immutable answer delivery. */
  traceUrl?: string;
  /** Opaque server-authorized artifact identity; never an arbitrary URL or disk path. */
  artifactId?: string;
}

export interface ChannelDeliveryPlan {
  revision: string;
  rendererVersion: string;
  parts: ChannelDeliveryPart[];
}

export type ChannelDeliveryOutcome =
  | 'planned'
  | 'inflight'
  | 'confirmed'
  | 'retryable'
  | 'unknown'
  | 'permanent_failure';

export interface ChannelDeliveryReceipt {
  operationId: string;
  outcome: ChannelDeliveryOutcome;
  attempts: number;
  externalMessageKey?: string;
  externalFileId?: string;
  retryAt?: number;
  errorCode?: string;
  upload?: { fileId: string; stage: 'allocated' | 'uploaded' };
}

export interface ChannelRunProgress
  extends Omit<ChannelDeliveryReceipt, 'operationId' | 'externalFileId'> {
  revision: number;
  rendererVersion: string;
  text: string;
}

/** Renderer of the streamed message that shows an answer while it is written. */
export const CHANNEL_PREVIEW_RENDERER = 'slack-preview-v1';

/**
 * The streamed message that shows an answer while it is written. Recorded before Slack is asked to
 * start it, so a run never starts two; its text is never stored.
 */
export interface ChannelRunPreview
  extends Omit<ChannelDeliveryReceipt, 'operationId' | 'externalFileId' | 'upload'> {
  rendererVersion: string;
}

/** Who may see what a run says. A run without one is undecided, and says nothing in public. */
export interface ChannelRunPrivacy {
  /** The run uses what belongs to the asking person, so only they see it until they post it. */
  private: boolean;
  /** The first private run of its thread: the person is told once why the others see nothing. */
  first?: boolean;
  /** It started as a normal run and was stopped before it used the person's own access. */
  stopped?: boolean;
  /** The person was told that the run works. */
  toldAt?: number;
  /** The answer was sent to the person. */
  shownAt?: number;
  /** Slack refused every private way, so the person got nothing. */
  undelivered?: boolean;
  /** The person pressed "Post here". */
  postedAt?: number;
}

/** Whether a run may write where others read: decided as normal, or posted by its person. */
export function isPublicRun(run: { privacy?: ChannelRunPrivacy }): boolean {
  return run.privacy?.private === false || typeof run.privacy?.postedAt === 'number';
}

export interface ChannelRunView {
  runId: string;
  channelId: string;
  revision: string;
  state: ChannelRunState;
  admission: ChannelRunAdmission;
  sequence: number;
  snapshot?: ChannelRunSnapshot;
  progress?: ChannelRunProgress;
  preview?: ChannelRunPreview;
  plan?: ChannelDeliveryPlan;
  receipts: ChannelDeliveryReceipt[];
  cancellationRequested: boolean;
  privacy?: ChannelRunPrivacy;
  /** Messages that wait in the thread while a private run asks for input; never stored on the run. */
  waiting?: number;
  /** Public web link to continue this run's conversation in LibreChat; never stored on the run. */
  conversationUrl?: string;
  /** Public web link to sign in when the run ended for want of it; never stored on the run. */
  signInUrl?: string;
  /** The answer so far while the run works; never stored with the run. */
  live?: ChannelRunLive;
  /** Terminal tool-step outcomes from the final response; never stored with the run. */
  tasks?: ChannelRunLiveTask[];
  /** Latest Slack input message key already consumed in this actor's lane, for intervening-reply hydration. */
  previousExternalMessageKey?: string;
  /** Slack message keys delivered by the previous turn in this actor's lane, excluded from intervening context. */
  previousDeliveredMessageKeys?: string[];
  /** Staged inbound file outcomes for idempotent worker retries; never carries raw file bytes. */
  inboundFiles?: ChannelRunInboundFilesView;
}

/** What an agent is doing while it works; never what it thinks or raw tool arguments. */
export const CHANNEL_RUN_ACTIVITIES = ['thinking', 'tools', 'writing'] as const;
export type ChannelRunActivity = (typeof CHANNEL_RUN_ACTIVITIES)[number];

export const CHANNEL_RUN_TASK_STATUSES = ['pending', 'in_progress', 'complete', 'error'] as const;
export type ChannelRunTaskStatus = (typeof CHANNEL_RUN_TASK_STATUSES)[number];

/** Safe live tool-step summary for Slack native streaming task/plan cards; never holds args or output. */
export interface ChannelRunLiveTask {
  id: string;
  name: string;
  status: ChannelRunTaskStatus;
}

/** The start of an unfinished answer, at most `CHANNEL_PREVIEW_MAX_CHARS`, and its full length. */
export interface ChannelRunLive {
  /** Empty until the agent writes its first words. */
  text: string;
  length: number;
  activity?: ChannelRunActivity;
  /** Bounded live tool-step names and states for native task_update/plan_update stream chunks. */
  tasks?: ChannelRunLiveTask[];
}

/** Renewal extends a fence's lifetime without returning another run snapshot. */
export interface ChannelRunLeaseRenewal {
  fence: ChannelRunFence;
  leaseExpiresAt: number;
}
export interface ChannelRunLease extends ChannelRunLeaseRenewal {
  run: ChannelRunView;
}
/** Answers a claim when a person lost the agent after they posted an answer: it stays private. */
export interface ChannelRunUnposted {
  unposted: Pick<ChannelRunView, 'admission'>;
}
/**
 * Answers a claim when an older server stopped a held run during an update. One gateway at a time
 * gets it: it takes back what the run wrote in the channel, tells the person unless there is nothing
 * left to say (`told`: a button press said it, or the whole answer is in the channel), and confirms
 * with `noticed`. Without that it is answered again after the lease. With the text in the channel,
 * `unsent` names the files of the answer that never followed, which the person still has to hear.
 */
export interface ChannelRunInterrupted {
  interrupted: { run: ChannelRunView; told?: true; unsent?: string[] };
}
/** Credentials are absent when a cancelled or refused run settles before execution starts. */
export interface ChannelResponseGrant {
  settled?: never;
  apiKey: string;
  requestKey: string;
  responseId?: string;
  request: {
    model: string;
    input: ChannelResponseInput;
    background: true;
    store: true;
    previous_response_id?: string;
    timezone?: string;
  };
}
export type ChannelResponsePreparation =
  | ChannelResponseGrant
  /** With `signInUrl`, it ended because the user must sign in again. */
  | { settled: ChannelRunView; signInUrl?: string };
