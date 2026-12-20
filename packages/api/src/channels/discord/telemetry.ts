export type DiscordTelemetryCommand = 'link' | 'status' | 'ask' | 'confirm' | 'ping' | 'unknown';
export type DiscordIngressPath = 'ping' | 'fast' | 'durable' | 'refused';
export type DiscordIngressOutcome = 'accepted' | 'duplicate' | 'refused';
export type DiscordIngressReason =
  | 'ok'
  | 'unauthorized_gateway'
  | 'disabled'
  | 'malformed_request'
  | 'body_too_large'
  | 'timestamp_skew'
  | 'unknown_application'
  | 'bad_signature'
  | 'malformed_json'
  | 'application_mismatch'
  | 'unsupported_interaction'
  | 'invalid_options'
  | 'capacity'
  | 'rate_limited'
  | 'conflict'
  | 'unavailable'
  | 'error';
export type DiscordDeliveryRoute =
  | 'GET @original'
  | 'PATCH @original'
  | 'DELETE @original'
  | 'POST followup';
export type DiscordDeliveryOutcome = 'ok' | 'retry' | 'discard';
export type DiscordDeliveryReason =
  | 'delivered'
  | 'ack_verified'
  | 'rate_limited'
  | 'paused'
  | 'expired'
  | 'ack_missing'
  | 'network'
  | 'server_error'
  | 'client_error'
  | 'revoked_public';
export type DiscordRateScope = 'global' | 'shared' | 'user' | 'interaction';
export type DiscordWorkerOutcome = 'prepared' | 'delivered' | 'deferred' | 'discarded' | 'handoff';
export type DiscordWorkerReason =
  | 'executed'
  | 'finished'
  | 'unreadable'
  | 'key_unavailable'
  | 'mismatch'
  | 'lease_lapsed'
  | 'delivery_retry'
  | 'delivery_discard'
  | 'access_changed'
  | 'unconfigured'
  | 'generation_started'
  | 'generation_rejected'
  | 'generation_pending'
  | 'invalid_reply'
  | 'error'
  | 'failed'
  | 'expired';

export interface DiscordIngressDecision {
  correlationId?: string;
  applicationId?: string;
  path: DiscordIngressPath;
  command: DiscordTelemetryCommand;
  outcome: DiscordIngressOutcome;
  reason: DiscordIngressReason;
  httpStatus: number;
  latencyMs: number;
  traceId?: string;
}
/** One Discord webhook call, or the reason none was sent. */
export interface DiscordDeliveryCall {
  route: DiscordDeliveryRoute;
  httpStatus: number;
  outcome: DiscordDeliveryOutcome;
  reason: DiscordDeliveryReason;
  /** A shared-scope 429, which Discord leaves out of its invalid request limit. */
  exempt?: boolean;
}
export interface DiscordDeliveryDecision extends DiscordDeliveryCall {
  correlationId: string;
  applicationId: string;
  command: DiscordTelemetryCommand;
  attempts: number;
}
export interface DiscordWorkerDecision {
  correlationId: string;
  applicationId: string;
  command: DiscordTelemetryCommand;
  stage: 'processing' | 'reply';
  outcome: DiscordWorkerOutcome;
  reason: DiscordWorkerReason;
  attempts: number;
  lagMs: number;
}
export interface DiscordMetricsSink {
  ingress: (
    path: DiscordIngressPath,
    command: DiscordTelemetryCommand,
    outcome: DiscordIngressOutcome,
    httpStatus: number,
    seconds: number,
  ) => void;
  delivery: (
    route: DiscordDeliveryRoute,
    outcome: DiscordDeliveryOutcome,
    httpStatus: number,
  ) => void;
  lag: (seconds: number) => void;
  leases: (delta: 1 | -1) => void;
  rateWait: (scope: DiscordRateScope) => void;
  /** Discord's invalid request ban is per IP, so the count carries no application label. */
  invalid: (status: number) => void;
}
export interface DiscordTelemetry {
  ingress: (decision: DiscordIngressDecision) => void;
  delivery: (decision: DiscordDeliveryDecision) => void;
  worker: (decision: DiscordWorkerDecision) => void;
  lease: (delta: 1 | -1) => void;
  rate: (scope: DiscordRateScope) => void;
}
type Fields = Record<string, string | number>;

const snowflake = /^[1-9]\d{0,19}$/;
const trace = /^[0-9a-f]{32}$/;
const epoch = BigInt(1420070400000);

/** Creation time of a Discord snowflake in epoch milliseconds. */
export function discordSnowflakeTime(id: string): number {
  return snowflake.test(id) ? Number((BigInt(id) >> BigInt(22)) + epoch) : Number.NaN;
}

/** Reads the 32-hex trace id from a strict W3C version 00 `traceparent`. */
export function discordTraceId(header: string | undefined): string | undefined {
  return /^00-([0-9a-f]{32})-[0-9a-f]{16}-0[01]$/.exec(header ?? '')?.[1];
}

const count = (value: number): number =>
  Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
const id = (value: string | undefined): string | undefined =>
  value !== undefined && snowflake.test(value) ? value : undefined;

/**
 * Builds every metadata field explicitly, so a caller passing a wider object cannot leak
 * anything beyond the allowlisted keys. Identifiers are re-validated as snowflakes or hex.
 */
export function createDiscordTelemetry(deps: {
  logger: { info: (message: string, metadata?: Fields) => void };
  metrics?: DiscordMetricsSink;
}): DiscordTelemetry {
  const { logger, metrics } = deps;
  const safe = (work: () => void) => {
    try {
      work();
    } catch {
      // Telemetry must never change the outcome of the request it describes.
    }
  };
  return {
    ingress: (decision) =>
      safe(() => {
        const fields: Fields = {};
        const correlation = id(decision.correlationId);
        const application = id(decision.applicationId);
        if (correlation) fields.correlationId = correlation;
        if (application) fields.applicationId = application;
        fields.path = decision.path;
        fields.command = decision.command;
        fields.outcome = decision.outcome;
        fields.reason = decision.reason;
        fields.httpStatus = count(decision.httpStatus);
        fields.latencyMs = count(decision.latencyMs);
        if (decision.traceId && trace.test(decision.traceId)) fields.traceId = decision.traceId;
        logger.info('discord.ingress.decision', fields);
        metrics?.ingress(
          decision.path,
          decision.command,
          decision.outcome,
          count(decision.httpStatus),
          count(decision.latencyMs) / 1000,
        );
      }),
    delivery: (decision) =>
      safe(() => {
        const status = count(decision.httpStatus);
        const application = id(decision.applicationId);
        logger.info('discord.delivery.outcome', {
          correlationId: id(decision.correlationId) ?? '',
          applicationId: application ?? '',
          command: decision.command,
          route: decision.route,
          attempts: count(decision.attempts),
          httpStatus: status,
          outcome: decision.outcome,
          reason: decision.reason,
        });
        metrics?.delivery(decision.route, decision.outcome, status);
        const counted = status === 401 || status === 403 || (status === 429 && !decision.exempt);
        if (counted) metrics?.invalid(status);
      }),
    worker: (decision) =>
      safe(() => {
        const lag = count(decision.lagMs);
        logger.info('discord.worker.decision', {
          correlationId: id(decision.correlationId) ?? '',
          applicationId: id(decision.applicationId) ?? '',
          command: decision.command,
          stage: decision.stage,
          outcome: decision.outcome,
          reason: decision.reason,
          attempts: count(decision.attempts),
          lagMs: lag,
        });
        // Only a first claim measures queue lag; later claims include deliberate retry delays.
        if (decision.stage === 'processing' && decision.attempts === 0) metrics?.lag(lag / 1000);
      }),
    lease: (delta) => safe(() => metrics?.leases(delta)),
    rate: (scope) => safe(() => metrics?.rateWait(scope)),
  };
}
