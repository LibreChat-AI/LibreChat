import { RateLimitPrefix } from 'librechat-data-provider';
import type { TCustomConfig } from 'librechat-data-provider';

const agentRunEnvVars = [
  ['userMax', 'AGENT_RUN_USER_MAX'],
  ['userWindowInMinutes', 'AGENT_RUN_USER_WINDOW'],
  ['keyMax', 'AGENT_RUN_KEY_MAX'],
  ['keyWindowInMinutes', 'AGENT_RUN_KEY_WINDOW'],
  ['concurrentMax', 'AGENT_RUN_CONCURRENT_MAX'],
  ['concurrentLeaseInSeconds', 'AGENT_RUN_CONCURRENT_LEASE'],
] as const;

const ipv6RangeEnvVars = [
  ['prefix', 'IPV6_RANGE_PREFIX'],
  ['signInFactor', 'IPV6_RANGE_SIGN_IN_FACTOR'],
  ['accountFactor', 'IPV6_RANGE_ACCOUNT_FACTOR'],
] as const;

/**
 *
 * @param rateLimits
 */
export const handleRateLimits = (rateLimits?: TCustomConfig['rateLimits']): void => {
  if (!rateLimits) {
    return;
  }

  const rateLimitKeys = {
    agentEvents: 'AGENT_EVENT',
    promptResolve: 'PROMPT_RESOLVE',
    fileUploads: RateLimitPrefix.FILE_UPLOAD,
    conversationsImport: RateLimitPrefix.IMPORT,
    tts: RateLimitPrefix.TTS,
    stt: RateLimitPrefix.STT,
    emailChange: RateLimitPrefix.EMAIL_CHANGE,
    emailChangeConfirm: RateLimitPrefix.EMAIL_CHANGE_CONFIRM,
  };

  Object.entries(rateLimitKeys).forEach(([key, prefix]) => {
    const rateLimit = rateLimits[key as keyof typeof rateLimitKeys];
    if (rateLimit) {
      setRateLimitEnvVars(prefix, rateLimit);
    }
  });

  const { ipv6Range } = rateLimits;
  const ranges = ipv6Range || {
    prefix: undefined,
    signInFactor: ipv6Range,
    accountFactor: ipv6Range,
  };
  for (const [field, envVar] of ipv6RangeEnvVars) {
    const value = ranges[field];
    if (value !== undefined) {
      process.env[envVar] = value.toString();
    }
  }

  const runs = rateLimits.agentRuns;
  for (const [field, envVar] of agentRunEnvVars) {
    const value = runs?.[field];
    if (value !== undefined) {
      process.env[envVar] = value.toString();
    }
  }
};

type RateLimitConfig = {
  ipMax?: number | undefined;
  ipWindowInMinutes?: number | undefined;
  userMax?: number | undefined;
  userWindowInMinutes?: number | undefined;
};

/**
 * Set environment variables for rate limit configurations
 *
 * @param prefix - Prefix for environment variable names
 * @param rateLimit - Rate limit configuration object
 */
const setRateLimitEnvVars = (prefix: string, rateLimit: RateLimitConfig) => {
  const envVarsMapping = {
    ipMax: `${prefix}_IP_MAX`,
    ipWindowInMinutes: `${prefix}_IP_WINDOW`,
    userMax: `${prefix}_USER_MAX`,
    userWindowInMinutes: `${prefix}_USER_WINDOW`,
  };

  Object.entries(envVarsMapping).forEach(([key, envVar]) => {
    const value = rateLimit[key as keyof RateLimitConfig];
    if (value !== undefined) {
      process.env[envVar] = value.toString();
    }
  });
};
