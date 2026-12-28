import { createHmac } from 'node:crypto';
import { APP_REVISION_HEADER, APP_REVISION_META } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { RequestHandler } from 'express';
import { getCatalogSettings } from '~/endpoints/models';

const CODE_LENGTH = 12;

export interface AppRevisionOptions {
  /** The built `index.html` as it is on disk; it names every entry file by content. */
  html: string;
  /** Shared by all instances of a deployment, so the same build and settings get the same code. */
  secret?: string;
  /** The startup config the deployment serves before anybody's own settings apply. */
  startup?: object;
  /** Holds the model lists that come from the environment; only their hash leaves this module. */
  env?: NodeJS.ProcessEnv;
  /** `interface.updateNotice` of the deployment. Off, replies and the page carry no code. */
  enabled?: boolean;
}

/** Codes for what this server serves now. A tab compares them with its own to offer a reload. */
export interface AppRevisionCodes {
  /** The page with the code of its own app files. */
  tag: (html: string) => string;
  /** Names the current app files on a reply. */
  mark: RequestHandler;
  /** The header for a signed-in person whose settings are loaded, or null when they get none. */
  describe: (config: AppConfig) => string | null;
}

/** What the stamping reads of a request, so any route can use it. */
export interface RevisionRequest {
  user?: unknown;
  config?: AppConfig;
  app?: { locals?: { appRevision?: AppRevisionCodes } };
}

interface RevisionResponse {
  setHeader: (name: string, value: string) => unknown;
  removeHeader: (name: string) => unknown;
}

export function createAppRevision({
  html,
  secret,
  startup,
  env = {},
  enabled = true,
}: AppRevisionOptions): AppRevisionCodes {
  if (!enabled || !secret) {
    return {
      tag: (page) => page,
      mark: (_req, _res, next) => next(),
      describe: () => null,
    };
  }

  const code = (scope: string, value: string) =>
    createHmac('sha256', secret)
      .update(`app-revision:${scope}:${value}`)
      .digest('hex')
      .slice(0, CODE_LENGTH);
  const app = code('app', html);
  const deployment = code('startup', JSON.stringify([startup ?? {}, getCatalogSettings(env)]));

  return {
    tag: (page) =>
      page.replace(
        /<head\b[^>]*>/i,
        (head) => `${head}<meta name="${APP_REVISION_META}" content="${app}">`,
      ),
    mark: (_req, res, next) => {
      res.setHeader(APP_REVISION_HEADER, app);
      next();
    },
    describe: (config) => {
      if (config.interfaceConfig?.updateNotice === false) {
        return null;
      }
      return `${app}.${code('settings', `${deployment}:${config.revision ?? ''}`)}`;
    },
  };
}

/**
 * Adds the settings code to the reply of a signed-in person whose settings the request has
 * already loaded. Signed-out replies are left with the app code alone.
 */
export function stampSettingsRevision(req: RevisionRequest, res: RevisionResponse): void {
  const codes = req.app?.locals?.appRevision;
  if (!codes || !req.user || !req.config) {
    return;
  }
  const value = codes.describe(req.config);
  if (value == null) {
    res.removeHeader(APP_REVISION_HEADER);
    return;
  }
  res.setHeader(APP_REVISION_HEADER, value);
}
