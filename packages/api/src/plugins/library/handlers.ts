import fs from 'fs';
import { z } from 'zod';
import type { PluginErrorCode, PluginError } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { PluginCaller, PluginOutcome, PluginService } from './service';
import { getContentFilterError } from '~/middleware/contentFilter';
import { getSafeErrorMetadata } from '~/utils/errors';
import { pluginUploadLimits } from './limits';

/** Codes that are not simply a bad request. */
const statuses: Partial<Record<PluginErrorCode, number>> = {
  plugin_too_large: 413,
  repository_not_found: 404,
  github_rate_limited: 429,
  github_unavailable: 502,
  github_timeout: 504,
  plugin_not_found: 422,
  plugin_invalid: 422,
  plugin_name_changed: 409,
  agreement_required: 409,
  version_conflict: 409,
  package_changed: 409,
  plugin_limit: 403,
  forbidden: 403,
  not_found: 404,
  server_error: 500,
};

/** JSON, or the fields beside an uploaded ZIP file. */
const packageRequest = z.object({
  address: z.string().trim().min(1).max(2048).optional(),
  path: z.string().max(4096).optional(),
  commit: z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .optional(),
});
const checksum = z.string().regex(/^[a-f0-9]{64}$/);
const packageOrder = packageRequest.extend({ checksum });
const installChange = z.object({
  enabled: z.boolean(),
  accept: z.number().int().positive().optional(),
});

type PluginRequest = Request<Record<string, string | string[]>> & {
  user?: { id: string; role?: string; tenantId?: string; idOnTheSource?: string | null };
  config?: AppConfig;
  file?: { path: string };
};
type Handler = (req: PluginRequest, res: Response) => Promise<void>;
type Middleware = (
  req: PluginRequest,
  res: Response,
  next: (error?: { code?: string }) => void,
) => void;
type Run<T> = (req: PluginRequest, caller: PluginCaller) => Promise<PluginOutcome<T>>;

export interface PluginHandlers {
  list: Handler;
  preview: Handler;
  add: Handler;
  get: Handler;
  getSkill: Handler;
  previewUpdate: Handler;
  update: Handler;
  remove: Handler;
  saveInstall: Handler;
  removeInstall: Handler;
  /** Reads an uploaded ZIP file within the configured limits, before the handlers that take one. */
  readUpload: Middleware;
}

export interface PluginHandlerDeps {
  service: PluginService;
  /** Middleware that writes the field `file` of a form to the disk, where it can wait its turn. */
  receiveFile: (limits: ReturnType<typeof pluginUploadLimits>) => Middleware;
  logger: { error: (...args: unknown[]) => void };
}

/** An uploaded file comes before an address. */
function originOf({ file }: PluginRequest, address?: string) {
  if (file) {
    return { file: file.path };
  }
  return address === undefined ? undefined : { address };
}

function param(req: PluginRequest, name: string): string {
  const value = req.params[name];
  return typeof value === 'string' ? value : '';
}

const invalid: { ok: false; error: PluginError } = {
  ok: false,
  error: { code: 'invalid_request' },
};

/** REST boundary of the plugins people add: reads the request, calls the service, maps the result. */
export function createPluginHandlers({
  logger,
  service,
  receiveFile,
}: PluginHandlerDeps): PluginHandlers {
  function sendFailure(res: Response, error: PluginError): void {
    res.status(statuses[error.code] ?? 400).json({ error });
  }

  const handle =
    <T>(name: string, run: Run<T>, status = 200): Handler =>
    async (req, res) => {
      try {
        const { user, config } = req;
        if (!user || !config) {
          throw new Error('[plugins] Request has no user or configuration');
        }
        const { id, role = '', tenantId, idOnTheSource = null } = user;
        const outcome = await run(req, { config, user: { id, role, tenantId, idOnTheSource } });
        if (!outcome.ok) {
          sendFailure(res, outcome.error);
          return;
        }
        if (outcome.value === null) {
          res.status(204).end();
          return;
        }
        res.status(status).json(outcome.value);
      } catch (error) {
        const blocked = getContentFilterError(error);
        if (blocked) {
          res.status(blocked.statusCode).json(blocked.body);
          return;
        }
        logger.error(`[plugins] ${name} failed`, getSafeErrorMetadata(error));
        sendFailure(res, { code: 'server_error' });
      }
    };

  return {
    readUpload: (req, res, next) =>
      receiveFile(pluginUploadLimits(req.config))(req, res, (error) => {
        if (!error) {
          const { file } = req;
          if (file) {
            res.once('close', () => fs.rm(file.path, { force: true }, () => undefined));
          }
          next();
          return;
        }
        const isTooLarge = error.code === 'LIMIT_FILE_SIZE';
        sendFailure(res, { code: isTooLarge ? 'plugin_too_large' : 'invalid_request' });
      }),
    list: handle('List', (_req, caller) => service.list(caller)),
    preview: handle('Preview', async (req, caller) => {
      const input = packageRequest.safeParse(req.body ?? {});
      const origin = originOf(req, input.data?.address);
      if (!input.success || !origin) {
        return invalid;
      }
      const { path, commit } = input.data;
      return service.preview(caller, { origin, path, commit });
    }),
    add: handle(
      'Add',
      async (req, caller) => {
        const input = packageOrder.safeParse(req.body ?? {});
        const origin = originOf(req, input.data?.address);
        if (!input.success || !origin) {
          return invalid;
        }
        const { path, commit, checksum } = input.data;
        return service.add(caller, { origin, path, commit, checksum });
      },
      201,
    ),
    get: handle('Get', (req, caller) => service.get(caller, param(req, 'id'))),
    getSkill: handle('Skill', (req, caller) =>
      service.getSkill(caller, param(req, 'id'), param(req, 'name')),
    ),
    previewUpdate: handle('Update preview', async (req, caller) => {
      const input = packageRequest.safeParse(req.body ?? {});
      if (!input.success) {
        return invalid;
      }
      const { address, path, commit } = input.data;
      const origin = originOf(req, address);
      return service.previewUpdate(caller, param(req, 'id'), { origin, path, commit });
    }),
    update: handle('Update', async (req, caller) => {
      const input = packageOrder.safeParse(req.body ?? {});
      if (!input.success) {
        return invalid;
      }
      const { address, path, commit, checksum } = input.data;
      const origin = originOf(req, address);
      return service.update(caller, param(req, 'id'), { origin, path, commit, checksum });
    }),
    remove: handle('Remove', (req, caller) => service.remove(caller, param(req, 'id'))),
    saveInstall: handle('Install', async (req, caller) => {
      const input = installChange.safeParse(req.body);
      return input.success ? service.saveInstall(caller, param(req, 'id'), input.data) : invalid;
    }),
    removeInstall: handle('Uninstall', (req, caller) =>
      service.removeInstall(caller, param(req, 'id')),
    ),
  };
}
