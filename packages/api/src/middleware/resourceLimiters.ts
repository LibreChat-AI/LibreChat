import { ipKeyGenerator } from 'express-rate-limit';
import { ViolationTypes } from 'librechat-data-provider';
import type { AugmentedRequest, RateLimitRequestHandler } from 'express-rate-limit';
import type { Request, Response } from 'express';
import type { LimiterDependencies } from './limiter';
import { getRateLimitReset } from '../utils/limiter';
import { createLimiter } from './limiter';

type Dependencies = LimiterDependencies<string | number>;
type Pair<Name extends string> = Record<`${Name}${'Ip' | 'User'}Limiter`, RateLimitRequestHandler>;
type OnLimit = (req: Request, res: Response) => unknown;

const userKey = (req: Request) => (req as Request & { user?: { id?: string } }).user?.id;

function resource(
  deps: Dependencies,
  prefix: string,
  scope: 'ip' | 'user',
  defaultMax: number,
  defaultWindow: number,
  type: ViolationTypes,
  message: string,
  onLimit?: OnLimit,
) {
  const key = prefix + '_' + scope.toUpperCase();
  const max = parseInt(deps.env[key + '_MAX'] ?? '') || defaultMax;
  const window = parseInt(deps.env[key + '_WINDOW'] ?? '') || defaultWindow;
  const score = deps.env[prefix + '_VIOLATION_SCORE'] ?? (prefix === 'SHARE' ? 0 : undefined);
  const ipKey =
    prefix === 'SHARE'
      ? (req: Request) => {
          const ip = deps.removePorts(req);
          return ip == null ? ip : ipKeyGenerator(ip);
        }
      : deps.removePorts;
  return createLimiter(deps, {
    namespace: prefix.toLowerCase() + '_' + scope + '_limiter',
    max,
    window,
    key: scope === 'user' ? userKey : ipKey,
    skip: prefix === 'SHARE' && scope === 'user' ? (req) => userKey(req) == null : undefined,
    handler: async (req, res) => {
      await deps.logViolation(
        req,
        res,
        type,
        { type, max, limiter: scope, windowInMinutes: window },
        prefix === 'FILE_USAGE' ? deps.env.FILE_UPLOAD_VIOLATION_SCORE : score,
      );
      if (onLimit) {
        await onLimit(req, res);
        return;
      }
      res.status(429).json({ message });
    },
  });
}

export function createForkLimiters(deps: Dependencies): Pair<'fork'> {
  const type = ViolationTypes.FILE_UPLOAD_LIMIT;
  const message = 'Too many requests. Try again later';
  return {
    forkIpLimiter: resource(deps, 'FORK', 'ip', 30, 1, type, message),
    forkUserLimiter: resource(deps, 'FORK', 'user', 7, 1, type, message),
  };
}

export function createImportLimiters(deps: Dependencies): Pair<'import'> {
  const type = ViolationTypes.FILE_UPLOAD_LIMIT;
  const message = 'Too many conversation import requests. Try again later';
  return {
    importIpLimiter: resource(deps, 'IMPORT', 'ip', 100, 15, type, message),
    importUserLimiter: resource(deps, 'IMPORT', 'user', 50, 15, type, message),
  };
}

export function createSTTLimiters(deps: Dependencies): Pair<'stt'> {
  const type = ViolationTypes.STT_LIMIT;
  const message = 'Too many STT requests. Try again later';
  return {
    sttIpLimiter: resource(deps, 'STT', 'ip', 100, 1, type, message),
    sttUserLimiter: resource(deps, 'STT', 'user', 50, 1, type, message),
  };
}

export function createTTSLimiters(deps: Dependencies): Pair<'tts'> {
  const type = ViolationTypes.TTS_LIMIT;
  const message = 'Too many TTS requests. Try again later';
  return {
    ttsIpLimiter: resource(deps, 'TTS', 'ip', 100, 1, type, message),
    ttsUserLimiter: resource(deps, 'TTS', 'user', 50, 1, type, message),
  };
}

export function createShareLimiters(deps: Dependencies): Pair<'share'> {
  const type = ViolationTypes.SHARE_LIMIT;
  const message = 'Too many shared link requests. Try again later';
  return {
    shareIpLimiter: resource(deps, 'SHARE', 'ip', 100, 1, type, message),
    shareUserLimiter: resource(deps, 'SHARE', 'user', 60, 1, type, message),
  };
}

export function createFileLimiters(deps: Dependencies, onLimit?: OnLimit): Pair<'fileUpload'> {
  const type = ViolationTypes.FILE_UPLOAD_LIMIT;
  const message = 'Too many file upload requests. Try again later';
  return {
    fileUploadIpLimiter: resource(deps, 'FILE_UPLOAD', 'ip', 100, 15, type, message, onLimit),
    fileUploadUserLimiter: resource(deps, 'FILE_UPLOAD', 'user', 50, 15, type, message, onLimit),
  };
}

export function createFileUsageLimiter(deps: Dependencies): RateLimitRequestHandler {
  return resource(
    deps,
    'FILE_USAGE',
    'user',
    120,
    15,
    ViolationTypes.FILE_UPLOAD_LIMIT,
    'Too many file usage requests. Try again later',
  );
}

export function createMessageLimiters(
  deps: Dependencies & {
    denyRequest: (req: Request, res: Response, details: object) => Promise<unknown>;
  },
): Pair<'message'> {
  const score = deps.env.MESSAGE_VIOLATION_SCORE;
  const build = (scope: 'ip' | 'user') => {
    const prefix = 'MESSAGE_' + scope.toUpperCase();
    const max = deps.env[prefix + '_MAX'] ?? 40;
    const window = Number(deps.env[prefix + '_WINDOW'] ?? 1);
    return createLimiter(deps, {
      max,
      window,
      namespace: 'message_' + scope + '_limiter',
      key: scope === 'user' ? userKey : deps.removePorts,
      handler: async (req, res) => {
        const type = ViolationTypes.MESSAGE_LIMIT;
        const details = {
          type,
          max,
          limiter: scope,
          windowInMinutes: window,
          ...getRateLimitReset((req as AugmentedRequest).rateLimit, window * 60000),
        };
        await deps.logViolation(req, res, type, details, score);
        await deps.denyRequest(req, res, details);
      },
    });
  };
  return { messageIpLimiter: build('ip'), messageUserLimiter: build('user') };
}

export function createToolCallLimiter(deps: Dependencies): RateLimitRequestHandler {
  const type = ViolationTypes.TOOL_CALL_LIMIT;
  const score = deps.env.TOOL_CALL_VIOLATION_SCORE;
  return createLimiter(deps, {
    namespace: 'tool_call_limiter',
    window: 1 / 60,
    max: 1,
    key: userKey,
    handler: async (req, res) => {
      await deps.logViolation(
        req,
        res,
        type,
        { type, max: 1, limiter: 'user', windowInMinutes: 1 },
        score,
      );
      res.status(429).json({ message: 'Too many tool call requests. Try again later' });
    },
  });
}

export function createPromptUsageLimiter(
  deps: Pick<Dependencies, 'limiterCache' | 'removePorts'>,
): RateLimitRequestHandler {
  return createLimiter(deps, {
    namespace: 'prompt_usage_limiter',
    window: 1,
    max: 30,
    key: userKey,
    message: () => 'Too many prompt usage requests. Try again later',
  });
}
