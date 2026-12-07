import * as agentsRuntime from '@librechat/agents';
import { isEphemeralAgentId, isForcedTemporaryRetention } from 'librechat-data-provider';
import type { TStartupConfig, TLangfuseUnavailableReason } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import { protectsChatTelemetry } from '~/protection/telemetry';
import { isFalseEnv, isTrueEnv } from './utils';
import { normalizeString } from '~/utils/text';
import { getTraceMask } from './mask';

const DEFAULT_SAMPLE_RATE = 1;
const MAX_TRACE_ID_ACCUMULATION = 0xffffffff;

export function isLangfuseTenantExportEnabled(): boolean {
  return !isTrueEnv(process.env.LANGFUSE_FANOUT_TENANT_EXPORT_DISABLED);
}

/**
 * Whether the deployment's Langfuse privacy policy suppresses exported
 * content. Applies to every Langfuse egress, not only trace spans: feedback
 * scores must drop user-written text and personal names too, keeping only
 * the rating and correlation ids.
 */
export function isLangfuseMetricsOnlyPrivacy(appConfig?: Pick<AppConfig, 'langfuse'>): boolean {
  return appConfig?.langfuse?.privacy?.mode === 'metricsOnly';
}

/**
 * Whether the installed `@librechat/agents` runtime enforces
 * `LangfuseConfig.privacy` (content redaction and media suppression).
 * Runtimes without the export ignore the field, so a privacy mode must
 * disable trace export for the run rather than send unmasked content.
 */
export function isLangfusePrivacyMaskingSupported(): boolean {
  return (
    (
      agentsRuntime as {
        LANGFUSE_PRIVACY_ENFORCEMENT_SUPPORTED?: boolean;
      }
    ).LANGFUSE_PRIVACY_ENFORCEMENT_SUPPORTED === true
  );
}

/**
 * Whether the installed `@librechat/agents` runtime can mask trace content
 * and record under a suppressed context. One without the export treats
 * `masked` as `metricsOnly` and records nothing for a protected chat.
 */
export function isLangfuseMaskedPrivacySupported(): boolean {
  return (
    (
      agentsRuntime as {
        LANGFUSE_MASKED_PRIVACY_SUPPORTED?: boolean;
      }
    ).LANGFUSE_MASKED_PRIVACY_SUPPORTED === true
  );
}

/** `masked` reaches every destination, `tenant` only the tenant's own, `off` none. */
export type ProtectedTraceMode = 'masked' | 'tenant' | 'off';

/**
 * Where the trace of a chat on a PII-protected deployment may go
 * (`langfuse.protectedTraces.mode`, default `masked`). It is `off` whenever
 * the content could not be masked: an unknown mode, `privacy.mode:
 * metricsOnly`, a runtime that cannot mask, or no PII pattern to scan with.
 */
export function resolveProtectedTraceMode(appConfig: AppConfig | undefined): ProtectedTraceMode {
  const mode: string = appConfig?.langfuse?.protectedTraces?.mode ?? 'masked';
  if (mode !== 'masked' && mode !== 'tenant') {
    return 'off';
  }
  if (
    isLangfuseMetricsOnlyPrivacy(appConfig) ||
    !isLangfuseMaskedPrivacySupported() ||
    getTraceMask(appConfig) == null
  ) {
    return 'off';
  }
  return mode;
}

/**
 * Whether a run's trace and scores reach the central project. A protected
 * chat under `protectedTraces.mode: tenant` never does, whatever the caller
 * asked for.
 */
export function allowsCentralTrace(
  appConfig: AppConfig | undefined,
  requested: boolean | undefined = true,
): boolean {
  return (
    requested &&
    !(appConfig?.langfuse?.protectedTraces?.mode === 'tenant' && protectsChatTelemetry(appConfig))
  );
}

export function isLangfuseCentralMediaUploadDisabled(): boolean {
  return isTrueEnv(process.env.LANGFUSE_FANOUT_CENTRAL_MEDIA_UPLOAD_DISABLED);
}

export function isLangfuseFanoutEnabled(): boolean {
  return (
    isTrueEnv(process.env.LANGFUSE_FANOUT_ENABLED) &&
    normalizeString(process.env.LANGFUSE_FANOUT_COLLECTOR_URL) != null
  );
}

export function hasLangfuseEnvCredentials(): boolean {
  return (
    normalizeString(process.env.LANGFUSE_PUBLIC_KEY) != null &&
    normalizeString(process.env.LANGFUSE_SECRET_KEY) != null
  );
}

export function usesLangfuseMultiTenantRouting(): boolean {
  return process.env.TENANT_ISOLATION_STRICT === 'true' || isLangfuseFanoutEnabled();
}

export function getLangfuseSampleRate(): number {
  const value = normalizeString(process.env.LANGFUSE_SAMPLE_RATE);
  if (value == null) {
    return DEFAULT_SAMPLE_RATE;
  }

  const sampleRate = Number(value);
  if (!Number.isFinite(sampleRate)) {
    return DEFAULT_SAMPLE_RATE;
  }
  return Math.min(1, Math.max(0, sampleRate));
}

export function isLangfuseTracingEnabled(): boolean {
  return !isFalseEnv(process.env.LANGFUSE_TRACING_ENABLED) && getLangfuseSampleRate() > 0;
}

function traceIdAccumulation(traceId: string): number {
  // Match OpenTelemetry's TraceIdRatioBasedSampler so one trace has one stable
  // sampling decision across trace export and later feedback scores.
  let accumulation = 0;
  for (let offset = 0; offset < 32; offset += 8) {
    const part = Number.parseInt(traceId.slice(offset, offset + 8), 16);
    accumulation = (accumulation ^ part) >>> 0;
  }
  return accumulation;
}

/**
 * A temporary chat reaches no Langfuse destination unless the deployment opts
 * in. `interface.retentionMode: "ephemeral"` makes every chat temporary, so it
 * counts even when the caller only knows a row's stored flag. Read strictly,
 * since admin config patches persist without validation. A chat on a
 * PII-protected deployment reaches one only with its content masked.
 */
export function isLangfuseTraceAllowed(
  appConfig: AppConfig | undefined,
  isTemporary?: boolean | null,
): boolean {
  if (protectsChatTelemetry(appConfig) && resolveProtectedTraceMode(appConfig) === 'off') {
    return false;
  }
  if (appConfig?.langfuse?.trace?.temporaryChats === true) {
    return true;
  }
  return (
    isTemporary !== true && !isForcedTemporaryRetention(appConfig?.interfaceConfig?.retentionMode)
  );
}

export function isLangfuseTraceSampled(traceId: string): boolean {
  if (!isLangfuseTracingEnabled()) {
    return false;
  }

  const sampleRate = getLangfuseSampleRate();
  if (sampleRate >= 1) {
    return true;
  }
  if (!/^[0-9a-f]{32}$/i.test(traceId)) {
    return false;
  }

  return traceIdAccumulation(traceId) < Math.floor(sampleRate * MAX_TRACE_ID_ACCUMULATION);
}

const DEFAULT_PROMPT_SYNC_TIMEOUT_MS = 10_000;
const MIN_PROMPT_SYNC_TIMEOUT_MS = 1_000;
const MAX_PROMPT_SYNC_TIMEOUT_MS = 60_000;

export function isLangfusePromptSyncAvailable(): boolean {
  return isTrueEnv(process.env.LANGFUSE_PROMPT_SYNC_AVAILABLE);
}

export function getLangfusePromptSyncTimeoutMs(): number {
  const value = normalizeString(process.env.LANGFUSE_PROMPT_SYNC_TIMEOUT_MS);
  if (value == null) {
    return DEFAULT_PROMPT_SYNC_TIMEOUT_MS;
  }

  const timeoutMs = Number(value);
  if (!Number.isFinite(timeoutMs)) {
    return DEFAULT_PROMPT_SYNC_TIMEOUT_MS;
  }
  return Math.round(
    Math.min(MAX_PROMPT_SYNC_TIMEOUT_MS, Math.max(MIN_PROMPT_SYNC_TIMEOUT_MS, timeoutMs)),
  );
}

const DEFAULT_PROMPT_SYNC_LOCK_LEASE_MS = 300_000;
const MIN_PROMPT_SYNC_LOCK_LEASE_MS = 60_000;
const MAX_PROMPT_SYNC_LOCK_LEASE_MS = 3_600_000;

/** Prompt sync lock lease, in milliseconds. Configured on librechat.yaml's
 *  langfuse.promptSync.lockLeaseMs; clamps to the supported range and falls
 *  back to the default when unset. */
export function getLangfusePromptSyncLockLeaseMs(appConfig: AppConfig | undefined): number {
  const leaseMs = appConfig?.langfuse?.promptSync?.lockLeaseMs;
  if (leaseMs == null) {
    return DEFAULT_PROMPT_SYNC_LOCK_LEASE_MS;
  }
  return Math.round(
    Math.min(MAX_PROMPT_SYNC_LOCK_LEASE_MS, Math.max(MIN_PROMPT_SYNC_LOCK_LEASE_MS, leaseMs)),
  );
}

const DEFAULT_PROMPT_SYNC_MAX_PAGES = 50;
const MIN_PROMPT_SYNC_MAX_PAGES = 1;
const MAX_PROMPT_SYNC_MAX_PAGES = 1000;

/** Page cap for one sync request, in pages of up to 100 Langfuse prompts
 *  each. Configured on librechat.yaml's langfuse.promptSync.maxPages;
 *  clamps to the supported range and falls back to the default when unset. */
export function getLangfusePromptSyncMaxPages(appConfig: AppConfig | undefined): number {
  const maxPages = appConfig?.langfuse?.promptSync?.maxPages;
  if (maxPages == null) {
    return DEFAULT_PROMPT_SYNC_MAX_PAGES;
  }
  return Math.round(
    Math.min(MAX_PROMPT_SYNC_MAX_PAGES, Math.max(MIN_PROMPT_SYNC_MAX_PAGES, maxPages)),
  );
}

/** Whether the deployment offers Langfuse connection settings, and if not, why. */
export type LangfuseConnectionAvailability =
  | { available: true }
  | { available: false; reason: TLangfuseUnavailableReason };

/**
 * Whether admins can store a Langfuse connection: tracing is on, and either traces route per
 * tenant through a fanout collector that exports to tenants' projects, or a single-tenant
 * deployment has no Langfuse credentials in its environment (which would take the connection's
 * place). Otherwise the reason names the setting that stops it.
 */
export function getLangfuseConnectionAvailability(): LangfuseConnectionAvailability {
  if (!isLangfuseTracingEnabled()) {
    return { available: false, reason: 'tracing_disabled' };
  }
  if (usesLangfuseMultiTenantRouting()) {
    if (!isLangfuseFanoutEnabled()) {
      return { available: false, reason: 'fanout_disabled' };
    }
    if (!isLangfuseTenantExportEnabled()) {
      return { available: false, reason: 'tenant_export_disabled' };
    }
    return { available: true };
  }
  if (hasLangfuseEnvCredentials()) {
    return { available: false, reason: 'env_credentials' };
  }
  return { available: true };
}

export function isLangfuseConnectionAvailable(): boolean {
  return getLangfuseConnectionAvailability().available;
}

/** Settings remain available for prompt reads when trace connection editing is disabled. */
export function isLangfuseSettingsAvailable(): boolean {
  return isLangfuseConnectionAvailable() || isLangfusePromptSyncAvailable();
}

/** One permission check supplies both settings gates. Trace links keep their connection gate. */
export function getLangfuseSettingsAccess(
  canManage: boolean,
): Pick<TStartupConfig, 'langfuseConnectionAccess' | 'langfusePromptSyncAccess'> {
  return {
    langfuseConnectionAccess: canManage && isLangfuseConnectionAvailable(),
    langfusePromptSyncAccess: canManage && isLangfusePromptSyncAvailable(),
  };
}

/**
 * Under `langfuse.trace.scope: agents`, a run of an ephemeral agent (a plain
 * model chat) is not traced. An unknown agent id counts as ephemeral, so a
 * caller that forgets to pass one fails closed rather than leaking the chat.
 */
export function isLangfuseScopeExcluded(
  scope: string | undefined,
  agentId: string | null | undefined,
): boolean {
  return scope === 'agents' && isEphemeralAgentId(agentId);
}
