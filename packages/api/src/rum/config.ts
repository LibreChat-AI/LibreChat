import { logger } from '@librechat/data-schemas';
import { hasActivePiiFields, RUM_WITHHOLD_MESSAGE_BODIES_HEADER } from 'librechat-data-provider';
import type { FiltersConfig, TRumConfig, TTelemetryConfig } from 'librechat-data-provider';
import type { RequestHandler } from 'express';
import { getRumProxyClientUrl, isRumProxyEnabled, isRumClientLogsEnabled } from './proxy';
import { resolveRumPolicy } from './policy';
import { isEnabled } from '~/utils';

type MessageFilters = {
  readonly messages?: {
    readonly pii?: {
      readonly action?: string;
      readonly fields?: readonly string[];
      readonly starterPatterns?: readonly unknown[];
      readonly customPatterns?: readonly unknown[];
    };
  };
};

export type RumConfigOptions = {
  /** Content filters read by the route; omitted when none are configured. */
  filters?: FiltersConfig | MessageFilters;
  /** False when the app config could not be read, leaving the redaction rule unknown. */
  filtersKnown?: boolean;
};

/** Whether `filters.messages.pii` actively replaces personal details in message text. */
export function isMessageRedactionEnabled(filters?: FiltersConfig | MessageFilters): boolean {
  const pii = filters?.messages?.pii;
  return pii?.action === 'redact' && hasActivePiiFields(pii, ['text']);
}

type RumHeaderResponse = { setHeader: (name: string, value: string) => unknown };
type RumHeaderConfig = {
  filters?: FiltersConfig | MessageFilters;
  config?: { telemetry?: TTelemetryConfig; filters?: FiltersConfig | MessageFilters };
};
type RumHeaderPolicy = Pick<TRumConfig, 'advancedNetworkCapture' | 'withholdMessageBodies'>;

export interface RumWithholdHeader {
  mark: RequestHandler;
  stamp: (config: RumHeaderConfig | undefined, res: RumHeaderResponse) => void;
}

/** Stamps the live RUM message-body rule independently of updateNotice when capture or redaction is active. */
export function stampRumWithholdHeader(
  res: RumHeaderResponse,
  rum?: RumHeaderPolicy,
  filters?: FiltersConfig | MessageFilters,
): void {
  if (!rum) {
    if (isMessageRedactionEnabled(filters)) {
      res.setHeader(RUM_WITHHOLD_MESSAGE_BODIES_HEADER, '1');
    }
    return;
  }
  if (!rum.advancedNetworkCapture && rum.withholdMessageBodies === false) return;
  res.setHeader(
    RUM_WITHHOLD_MESSAGE_BODIES_HEADER,
    rum.withholdMessageBodies === false ? '0' : '1',
  );
}

/**
 * Builds middleware and per-request stamper backed by a live base-config reader so hot-reloaded
 * `filters` never leave routes without `configMiddleware` stamping a stale startup `0`, and
 * restrictive `1` headers still reach running browser sessions even if RUM is later disabled.
 */
export function createRumWithholdHeader(
  readBaseConfig?: () => RumHeaderConfig | undefined,
  env: NodeJS.ProcessEnv = process.env,
): RumWithholdHeader {
  const read = () => (typeof readBaseConfig === 'function' ? readBaseConfig() : undefined);
  const resolve = (config: RumHeaderConfig | undefined): RumHeaderPolicy | undefined => {
    if (!config) return undefined;
    const withholdMessageBodies = isMessageRedactionEnabled(
      config.filters ?? config.config?.filters,
    );
    const enabled = resolveRumPolicy(config.config?.telemetry, env).enabled;
    if (!enabled && !withholdMessageBodies) return undefined;
    return {
      advancedNetworkCapture: enabled && isEnabled(env.RUM_ADVANCED_NETWORK_CAPTURE),
      withholdMessageBodies,
    };
  };
  return {
    mark: (_req, res, next) => {
      stampRumWithholdHeader(res, resolve(read()));
      next();
    },
    stamp: (config, res) => {
      const current = resolve(read());
      const request = resolve(config);
      if (!current && !request) return;
      const withholdMessageBodies =
        current?.withholdMessageBodies === true || request?.withholdMessageBodies === true;
      if (!withholdMessageBodies && (!current || !request)) return;
      stampRumWithholdHeader(res, {
        advancedNetworkCapture: Boolean(
          current?.advancedNetworkCapture || request?.advancedNetworkCapture,
        ),
        withholdMessageBodies,
      });
    },
  };
}

/** Updates the RUM message-body header from a request's already-loaded app config. */
export function stampRequestRumWithholdHeader(
  req: { config?: RumHeaderConfig; app?: { locals?: { rumWithhold?: RumWithholdHeader } } },
  res: RumHeaderResponse,
): void {
  req.app?.locals?.rumWithhold?.stamp(req.config, res);
}

function parseNumber(value: string | undefined): number | undefined {
  if (!value?.trim()) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseUrl(value: string | undefined): URL | undefined {
  try {
    return value ? new URL(value) : undefined;
  } catch {
    return undefined;
  }
}

function isSafeRumUrl(url: URL): boolean {
  if (url.username || url.password) return false;
  return (
    url.protocol === 'https:' ||
    (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
  );
}

function isSafeTraceTarget(target: string): boolean {
  return !target.includes('*') && parseUrl(target)?.protocol === 'https:';
}

/** Publish only browser-safe settings; collector credentials stay server-side. */
export function getRumConfig(
  telemetry?: TTelemetryConfig,
  options?: RumConfigOptions,
): TRumConfig | undefined {
  const env = process.env;
  const policy = resolveRumPolicy(telemetry, env);
  if (!policy.enabled) return undefined;
  if (env.RUM_PROVIDER && env.RUM_PROVIDER !== 'hyperdx') {
    logger.warn(`[config] Unsupported RUM provider "${env.RUM_PROVIDER}", disabling RUM`);
    return undefined;
  }
  const authMode = env.RUM_AUTH_MODE || 'publicToken';
  if (authMode !== 'publicToken' && authMode !== 'proxy') {
    logger.warn(`[config] Unsupported RUM auth mode "${authMode}", disabling RUM`);
    return undefined;
  }

  let rumUrl: string;
  if (authMode === 'proxy') {
    if (!isRumProxyEnabled(telemetry)) {
      logger.warn('[config] RUM proxy mode requires RUM_PROXY_TARGET_URL, disabling RUM');
      return undefined;
    }
    rumUrl = getRumProxyClientUrl();
  } else {
    const url = parseUrl(env.RUM_URL);
    if (!url || !isSafeRumUrl(url)) {
      logger.warn('[config] Invalid RUM_URL, disabling RUM');
      return undefined;
    }
    if (!env.RUM_PUBLIC_TOKEN) {
      logger.warn('[config] RUM publicToken mode requires RUM_PUBLIC_TOKEN, disabling RUM');
      return undefined;
    }
    rumUrl = url.href.replace(/\/$/, '');
  }

  const rawTargets = (env.RUM_TRACE_PROPAGATION_TARGETS ?? '')
    .split(',')
    .map((target) => target.trim())
    .filter(Boolean);
  const tracePropagationTargets = rawTargets.filter(isSafeTraceTarget);
  if (rawTargets.length !== tracePropagationTargets.length) {
    logger.info('[config] Ignored unsafe RUM trace propagation targets');
  }
  const configuredSampleRate = parseNumber(env.RUM_SAMPLE_RATE);
  const sampleRate =
    configuredSampleRate != null && configuredSampleRate >= 0 && configuredSampleRate <= 1
      ? configuredSampleRate
      : undefined;
  const consoleCapture = isEnabled(env.RUM_CONSOLE_CAPTURE);
  const advancedNetworkCapture = isEnabled(env.RUM_ADVANCED_NETWORK_CAPTURE);
  const withholdMessageBodies =
    options == null || options.filtersKnown === false
      ? true
      : isMessageRedactionEnabled(options.filters);
  if (consoleCapture) {
    logger.warn('[config] RUM console capture is enabled and may collect sensitive browser logs');
  }
  if (advancedNetworkCapture) {
    logger.warn('[config] RUM advanced network capture is enabled and may collect payload data');
  }

  return {
    provider: 'hyperdx',
    enabled: true,
    url: rumUrl,
    serviceName: env.RUM_SERVICE_NAME || 'librechat-web',
    authMode,
    ...(authMode === 'publicToken' ? { publicToken: env.RUM_PUBLIC_TOKEN } : {}),
    ...(tracePropagationTargets.length > 0 ? { tracePropagationTargets } : {}),
    consoleCapture,
    sessionReplay: policy.sessionReplay,
    disableReplay: !policy.sessionReplay.enabled,
    advancedNetworkCapture,
    withholdMessageBodies,
    ...(sampleRate != null ? { sampleRate } : {}),
    ...(env.RUM_ENVIRONMENT ? { environment: env.RUM_ENVIRONMENT } : {}),
    clientLogs: isRumClientLogsEnabled(telemetry),
  };
}
