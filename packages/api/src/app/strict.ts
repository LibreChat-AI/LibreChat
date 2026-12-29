import { logger } from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import type { RequestHandler } from 'express';
import type { AppConfigUserLike, GetAppConfigOptions } from './service';
import { getAppConfigOptionsFromUser, resolveStrictAppConfig } from './service';
import { stampRequestRumWithholdHeader } from '../rum/config';
import { getSafeErrorMetadata } from '../utils/errors';
import { stampSettingsRevision } from './revision';

const strictConfig: unique symbol = Symbol('strictAppConfig');
const identityKeys = ['userId', 'role', 'tenantId', 'idOnTheSource'] as const;

type ConfigReader = (options: GetAppConfigOptions) => Promise<AppConfig | undefined>;

type StrictConfigRequest = {
  user?: AppConfigUserLike | null;
  config?: AppConfig;
  [strictConfig]?: {
    request: StrictConfigRequest;
    options: GetAppConfigOptions;
    config: AppConfig;
  };
};

/** Reuse only a successful strict read for the same request identity and config object. */
export async function loadStrictAppConfig(
  req: StrictConfigRequest,
  getAppConfig: ConfigReader,
): Promise<AppConfig> {
  const options = getAppConfigOptionsFromUser(req.user);
  const cached = req[strictConfig];
  if (
    cached &&
    cached.request === req &&
    cached.config === req.config &&
    identityKeys.every((key) => cached.options[key] === options[key])
  ) {
    return cached.config;
  }
  const config = await resolveStrictAppConfig(getAppConfig, req.user);
  if (!config) throw new Error('Effective app configuration unavailable');
  req[strictConfig] = { request: req, options, config };
  return config;
}

/** Replay and keepalive share a strict config read without runtime augmentation. */
export function createReplayConfigLoader(
  read: ConfigReader,
): (req: StrictConfigRequest) => Promise<void> {
  return async (req) => {
    const config = await resolveStrictAppConfig(
      (options) => read({ ...options, skipRuntimeAugmentation: true }),
      req.user,
    );
    if (!config) throw new Error('Effective app configuration unavailable');
    req.config = config;
  };
}

export function createStrictConfigMiddleware(getAppConfig: ConfigReader): RequestHandler {
  return async (req: StrictConfigRequest & { path: string }, res, next) => {
    try {
      req.config = await loadStrictAppConfig(req, getAppConfig);
      stampSettingsRevision(req, res);
      stampRequestRumWithholdHeader(req, res);
      next();
    } catch (error) {
      logger.error('Strict config middleware error:', {
        error: getSafeErrorMetadata(error),
        userRole: req.user?.role,
        path: req.path,
      });
      next(error);
    }
  };
}
