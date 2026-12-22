import { feedbackSchema, isRetiredEndpoint } from 'librechat-data-provider';
import { getTenantId, logger, SYSTEM_TENANT_ID } from '@librechat/data-schemas';
import type { AppConfig, IMessage } from '@librechat/data-schemas';
import type { AppConfigUserLike, GetAppConfigOptions } from '~/app/service';
import type { LangfuseScoreDestination } from './destinations';
import type { TraceMask } from './mask';
import { isLangfuseMetricsOnlyPrivacy, isLangfuseTraceAllowed } from './policy';
import { protectsChatTelemetry } from '~/protection/telemetry';
import { runDirectoryOperation } from '~/acl/directory';
import { resolveStrictAppConfig } from '~/app/service';
import { getSafeErrorMetadata } from '~/utils/errors';
import { getScoreDestinations } from './destinations';
import { mergeHeaders } from '~/utils/headers';
import { traceIdForMessage } from './trace';
import { getTraceMask } from './mask';

export type LangfuseFeedback = {
  rating?: 'thumbsUp' | 'thumbsDown';
  tag?: string;
  text?: string;
};

export type LangfuseFeedbackMetadata = Record<string, string | number | boolean | null | undefined>;

export type SendFeedbackScoreParams = {
  traceId: string;
  /** Stable source-specific identity; omitted for the existing browser feedback score. */
  scoreId?: string;
  /** Retained provider identity date for durable channel feedback updates. */
  scoreTimestamp?: string;
  signal?: AbortSignal;
  /** Internal dispatch fence for callers holding a bounded export lease. Never serialized. */
  assertActive?: () => void;
  sampled?: boolean;
  destinationIds?: string[];
  feedback?: LangfuseFeedback | null;
  metadata?: LangfuseFeedbackMetadata;
  observationId?: string;
  appConfig?: AppConfig;
  /**
   * Must mirror the value used when the trace was generated. `destinationIds`
   * only restricts feedback to destinations that carry a stable id, so a caller
   * that opts out of central export has to re-assert it here for destinations
   * whose project identity is unknown.
   */
  centralTraceExportEnabled?: boolean;
  /**
   * Whether the message belongs to a temporary chat. Checked on its own because
   * a resumed turn's response stores no trace record to carry the decision.
   */
  isTemporary?: boolean | null;
};

const ENVIRONMENT = process.env.LANGFUSE_TRACING_ENVIRONMENT;

type LangfuseScorePayload = {
  id: string;
  traceId: string;
  name: 'user-feedback';
  timestamp?: string;
  value: number;
  dataType: 'BOOLEAN';
  comment?: string;
  metadata: Record<string, string | number | boolean>;
  observationId?: string;
  environment?: string;
};

function cleanMetadata(
  metadata: LangfuseFeedbackMetadata,
): Record<string, string | number | boolean> {
  return Object.entries(metadata).reduce<Record<string, string | number | boolean>>(
    (result, [key, value]) => {
      if (value == null || (typeof value === 'string' && value.trim() === '')) {
        return result;
      }
      result[key] = value;
      return result;
    },
    {},
  );
}

async function dispatchScore(
  destination: LangfuseScoreDestination,
  scoreId: string,
  method: 'POST' | 'DELETE',
  body: string | undefined,
  signal: AbortSignal | undefined,
): Promise<number | undefined> {
  const url = `${destination.baseUrl}/api/public/scores`;
  const response = await fetch(method === 'POST' ? url : `${url}/${encodeURIComponent(scoreId)}`, {
    method,
    signal,
    headers: mergeHeaders(destination.headers, {
      Authorization: destination.authorization,
      ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
    }),
    body,
    redirect: 'error',
  });
  // The body is not part of the score contract. Release it without reading or logging it.
  void response.body?.cancel().catch(() => {});
  if (response.ok || (method === 'DELETE' && response.status === 404)) {
    return;
  }
  return response.status;
}

/** Metadata keys carrying user-written or personal values, dropped under
 *  metricsOnly: the sender is a person's display name, tag is user input. */
const FEEDBACK_CONTENT_METADATA_KEYS = new Set(['sender', 'tag']);

function stripFeedbackContent(
  metadata: Record<string, string | number | boolean>,
): Record<string, string | number | boolean> {
  return Object.fromEntries(
    Object.entries(metadata).filter(([key]) => !FEEDBACK_CONTENT_METADATA_KEYS.has(key)),
  );
}

function buildScorePayload({
  scoreId,
  scoreTimestamp,
  traceId,
  feedback,
  metadata,
  observationId,
  metricsOnly,
}: {
  scoreId: string;
  scoreTimestamp?: string;
  traceId: string;
  feedback: LangfuseFeedback;
  metadata: LangfuseFeedbackMetadata;
  observationId?: string;
  metricsOnly: boolean;
}): LangfuseScorePayload {
  const fullMetadata = cleanMetadata({
    ...metadata,
    rating: feedback.rating,
    tag: feedback.tag,
  });
  return {
    id: scoreId,
    ...(scoreTimestamp ? { timestamp: scoreTimestamp } : {}),
    traceId,
    name: 'user-feedback',
    value: feedback.rating === 'thumbsUp' ? 1 : 0,
    dataType: 'BOOLEAN',
    comment: metricsOnly
      ? undefined
      : [feedback.tag, feedback.text].filter(Boolean).join(': ') || undefined,
    metadata: metricsOnly ? stripFeedbackContent(fullMetadata) : fullMetadata,
    ...(observationId ? { observationId } : {}),
    ...(ENVIRONMENT ? { environment: ENVIRONMENT } : {}),
  };
}

/**
 * A protected chat's score carries what its trace does: the rating and ids as
 * they are, the tag and text after the mask has read them, and no sender. Each
 * is read on its own, as the feedback filter reads them, before the comment
 * joins them: a pattern anchored to the start of the text would not match
 * behind a tag. Text the mask cannot read is replaced.
 */
async function maskFeedback(
  feedback: LangfuseFeedback,
  mask: TraceMask,
): Promise<LangfuseFeedback> {
  const read = async (text: string | undefined): Promise<string | undefined> =>
    text ? mask.text(text).catch(() => mask.redaction) : text;
  return { ...feedback, tag: await read(feedback.tag), text: await read(feedback.text) };
}

/**
 * Whether feedback was taken back on a message whose trace recorded where it went. Removing the
 * score sends no content, only its id, to projects that already hold it, so a policy set since
 * the export must not keep it there. Without that record the policy still decides.
 */
function isRecordedRemoval({
  feedback,
  sampled,
  destinationIds,
}: Pick<SendFeedbackScoreParams, 'feedback' | 'sampled' | 'destinationIds'>): boolean {
  return !feedback?.rating && sampled === true && destinationIds != null;
}

export async function sendFeedbackScore({
  traceId,
  scoreId: requestedScoreId,
  scoreTimestamp,
  signal,
  assertActive,
  sampled,
  destinationIds,
  feedback,
  metadata = {},
  observationId,
  appConfig,
  centralTraceExportEnabled,
  isTemporary,
}: SendFeedbackScoreParams): Promise<void> {
  assertActive?.();
  signal?.throwIfAborted();
  if (!traceId || destinationIds?.length === 0) {
    return;
  }
  const removal = isRecordedRemoval({ feedback, sampled, destinationIds });
  if (!removal && !isLangfuseTraceAllowed(appConfig, isTemporary)) {
    return;
  }
  const mask = protectsChatTelemetry(appConfig) ? getTraceMask(appConfig) : undefined;
  if (!removal && protectsChatTelemetry(appConfig) && mask == null) {
    return;
  }

  const destinationIdSet = destinationIds == null ? undefined : new Set(destinationIds);
  const destinations = (
    await getScoreDestinations(appConfig, traceId, sampled, { centralTraceExportEnabled, removal })
  ).filter(({ id }) => destinationIdSet == null || (id != null && destinationIdSet.has(id)));
  assertActive?.();
  signal?.throwIfAborted();
  if (destinations.length === 0) {
    return;
  }

  const scoreId = requestedScoreId ?? `feedback-${traceId}`;
  const rated = feedback?.rating ? feedback : undefined;
  const exported = rated != null && mask != null ? await maskFeedback(rated, mask) : rated;
  assertActive?.();
  signal?.throwIfAborted();
  const payload =
    exported == null
      ? undefined
      : buildScorePayload({
          scoreId,
          scoreTimestamp,
          traceId,
          feedback: exported,
          metadata: mask == null ? metadata : { ...metadata, sender: undefined },
          observationId,
          metricsOnly: isLangfuseMetricsOnlyPrivacy(appConfig),
        });

  const operation = payload ? 'create' : 'delete';
  const method = payload ? 'POST' : 'DELETE';
  const body = payload ? JSON.stringify(payload) : undefined;
  const results = await Promise.allSettled(
    destinations.map((destination) => dispatchScore(destination, scoreId, method, body, signal)),
  );
  const failures: string[] = [];

  results.forEach((result, index) => {
    const destination = destinations[index];
    if (result.status === 'fulfilled' && result.value === undefined) {
      logger.debug(
        `[langfuse] ${destination.name} feedback score ${
          payload ? 'sent' : 'deleted'
        } for trace ${traceId} (${feedback?.rating ?? 'none'})`,
      );
      return;
    }

    const status = result.status === 'fulfilled' ? `HTTP ${result.value}` : 'request failed';
    const failure = `${destination.name} feedback score ${operation} failed: ${status}`;
    logger.error(`[langfuse] ${failure}`);
    failures.push(`langfuse ${failure}`);
  });

  if (failures.length > 0) {
    throw new Error(failures.join('; '));
  }
}

type BrowserFeedbackMessage = Pick<
  IMessage,
  | 'messageId'
  | 'parentMessageId'
  | 'conversationId'
  | 'endpoint'
  | 'sender'
  | 'isCreatedByUser'
  | 'isUserSubmitted'
  | 'isTemporary'
  | 'expiredAt'
  | 'tokenCount'
  | 'langfuseSampled'
  | 'langfuseRunId'
  | 'langfuseDestinationIds'
  | 'langfuseCentralTraceExportEnabled'
> & { feedback?: LangfuseFeedback | IMessage['feedback'] | null };

/** Bounds one export, so a stalled dependency cannot hold back the exports queued behind it. */
const EXPORT_TIMEOUT_MS = 10_000;

const queued = new Map<string, Promise<void>>();

/** Runs the tasks of one key one after another, in the order they were asked for. */
function inOrder(key: string, task: () => Promise<void>): Promise<void> {
  const run = (queued.get(key) ?? Promise.resolve()).then(task);
  const settle = () => {
    if (queued.get(key) === tail) queued.delete(key);
  };
  const tail: Promise<void> = run.then(settle, settle);
  queued.set(key, tail);
  return run;
}

/**
 * Best-effort export of saved feedback; neither policy denial nor sink failure changes the local
 * write. Exports of one message run in order and each sends the feedback stored at that moment.
 */
export async function exportBrowserFeedback(
  req: { user?: AppConfigUserLike | null; config?: AppConfig },
  message: BrowserFeedbackMessage,
  read: (options: GetAppConfigOptions) => Promise<AppConfig | undefined>,
  retentionDeadline: Date | undefined,
  getMessage: (filter: {
    user: string;
    messageId: string;
  }) => Promise<Pick<BrowserFeedbackMessage, 'feedback'> | null>,
): Promise<void> {
  const user = req.user;
  const {
    langfuseSampled: sampled,
    langfuseDestinationIds: destinationIds,
    langfuseCentralTraceExportEnabled: centralTraceExportEnabled,
    isTemporary,
    expiredAt,
  } = message;
  // Legacy rows without a routing record cannot borrow today's route.
  if (
    !user?.id ||
    !req.config ||
    message.isCreatedByUser !== false ||
    message.isUserSubmitted === true ||
    isRetiredEndpoint(message.endpoint) ||
    sampled !== true ||
    !destinationIds?.length ||
    typeof centralTraceExportEnabled !== 'boolean'
  ) {
    return;
  }
  const expired = () => {
    const now = Date.now();
    return (
      (expiredAt != null && !(expiredAt.getTime() > now)) ||
      (retentionDeadline != null && !(retentionDeadline.getTime() > now))
    );
  };
  try {
    if (expired()) return;
    const tenantId = getTenantId();
    if (
      tenantId === SYSTEM_TENANT_ID ||
      (user.tenantId != null && user.tenantId !== tenantId) ||
      (process.env.TENANT_ISOLATION_STRICT === 'true' && !tenantId)
    ) {
      return;
    }
    const feedback = message.feedback == null ? null : feedbackSchema.safeParse(message.feedback);
    if (feedback?.success === false) return;
    const traceId = traceIdForMessage(message.langfuseRunId ?? message.messageId);
    const temporary = isTemporary || retentionDeadline != null;
    if (
      !isRecordedRemoval({ feedback: feedback?.data, sampled, destinationIds }) &&
      !isLangfuseTraceAllowed(req.config, temporary)
    ) {
      return;
    }
    const userId = user.id;
    await inOrder(`${tenantId ?? ''}:${userId}:${message.messageId}`, () => {
      const signal = AbortSignal.timeout(EXPORT_TIMEOUT_MS);
      return runDirectoryOperation(signal, async () => {
        // The ordinary config middleware can fall back; only a strict read can permit export.
        const appConfig = await resolveStrictAppConfig(
          (options) => read({ ...options, skipRuntimeAugmentation: true }),
          user,
        );
        if (appConfig == null || appConfig.interfaceConfig?.feedback === false || expired()) {
          return;
        }
        const stored = await getMessage({ user: userId, messageId: message.messageId });
        /** A message that is gone has nothing left to rate, though its score can still be removed. */
        if (!stored && feedback) {
          return;
        }
        const current = stored?.feedback == null ? null : feedbackSchema.safeParse(stored.feedback);
        if (current?.success === false) {
          return;
        }
        await sendFeedbackScore({
          signal,
          traceId,
          sampled,
          destinationIds,
          centralTraceExportEnabled,
          isTemporary: temporary,
          appConfig,
          assertActive: () => {
            if (expired()) throw new Error('Feedback source expired');
          },
          feedback: current?.data,
          metadata: {
            messageId: message.messageId,
            parentMessageId: message.parentMessageId,
            conversationId: message.conversationId,
            sessionId: message.conversationId,
            userId,
            tenantId,
            endpoint: message.endpoint,
            sender: message.sender,
            isCreatedByUser: message.isCreatedByUser,
            tokenCount: message.tokenCount,
          },
        });
      });
    });
  } catch (error) {
    logger.warn('[langfuse] Browser feedback export failed', getSafeErrorMetadata(error));
  }
}
