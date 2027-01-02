import { EXHIBITS_CONFIG_KEY, readArtifactRecordChange } from 'librechat-data-provider';
import type { TArtifactAddress, TArtifactError, TArtifactErrorCode } from 'librechat-data-provider';
import type { NextFunction, Request, Response } from 'express';
import type { AppConfig } from '@librechat/data-schemas';
import type { ArtifactCaller, ArtifactFile, ArtifactOutcome, ArtifactService } from './service';
import type { TokenRetirementSignals } from '~/auth/twoFactor';
import type { ViewLinks } from './origin';
import type { Parsed } from './input';
import {
  parseVersionList,
  parseLabelChange,
  parsePublish,
  parseCreate,
  parseNumber,
  parseUpdate,
  parseCopy,
  parseList,
} from './input';
import { getContentFilterError } from '~/middleware/contentFilter';
import { getSafeErrorMetadata } from '~/utils/errors';
import { parseNames, parseNotes } from './notes';
import { credentialsOf } from './origin/viewer';
import { parseMarkup } from './markup';
import { parseReport } from './report';

/** Codes that are not simply a bad request. */
const statuses: Partial<Record<TArtifactErrorCode, number>> = {
  file_too_large: 413,
  version_too_large: 413,
  artifact_limit: 403,
  forbidden: 403,
  not_found: 404,
  version_not_found: 404,
  report_too_large: 413,
  markup_too_large: 413,
  markup_disabled: 403,
  notes_full: 409,
  records_disabled: 403,
  records_full: 409,
  record_conflict: 409,
  record_too_large: 413,
  names_changed: 409,
  note_not_found: 404,
  version_conflict: 409,
  revision_conflict: 409,
  live_disabled: 403,
  embeds_disabled: 403,
  build_failed: 422,
  build_unavailable: 503,
  view_unavailable: 503,
};

/** Stands for the number of the newest version, which a link to the artifact does not know. */
const LIVE = 'live';

/** A wildcard parameter arrives as its decoded segments. */
type ArtifactRequest = Request<Record<string, string | string[]>> & {
  user?: TokenRetirementSignals & {
    id: string;
    role?: string;
    tenantId?: string;
    idOnTheSource?: string | null;
  };
  config?: AppConfig;
};
type Handler = (req: ArtifactRequest, res: Response) => Promise<void>;
type Run = (req: ArtifactRequest, res: Response, caller: ArtifactCaller) => Promise<void>;
type NumberedRun = (
  req: ArtifactRequest,
  res: Response,
  caller: ArtifactCaller,
  number: number,
) => Promise<void>;

export interface ArtifactHandlers {
  /** Goes before everything that reads an artifact or a role. */
  requireEnabled: (req: ArtifactRequest, res: Response, next: NextFunction) => void;
  list: Handler;
  create: Handler;
  /** Makes an artifact of the caller's own from one version of this one. */
  copy: Handler;
  get: Handler;
  update: Handler;
  exposure: Handler;
  archive: Handler;
  unarchive: Handler;
  remove: Handler;
  publish: Handler;
  listVersions: Handler;
  getVersion: Handler;
  /** Gives out the address that shows a version to the person who asks. */
  view: Handler;
  label: Handler;
  /** Keeps what the panel found out when it displayed a version. */
  report: Handler;
  /** Keeps where the person marked a version, for their agent. */
  markup: Handler;
  listRecords: Handler;
  changeRecord: Handler;
  listNotes: Handler;
  /** Keeps notes on a version, for everybody who sees the artifact. */
  keepNotes: Handler;
  /** Sets whether notes show who wrote them. */
  nameNotes: Handler;
  removeNote: Handler;
  getFile: Handler;
}

export interface ArtifactHandlerDeps {
  service: ArtifactService;
  links: ViewLinks;
  logger: { error: (...args: unknown[]) => void };
}

const payload = (error: TArtifactError['error']): TArtifactError => ({ error });

function sendFailure(res: Response, error: TArtifactError['error']): void {
  res.status(statuses[error.code] ?? 400).json(payload(error));
}

function send<T>(res: Response, outcome: ArtifactOutcome<T>, status = 200): void {
  if (!outcome.ok) {
    sendFailure(res, outcome.error);
    return;
  }
  res.status(status).json(outcome.value);
}

function param(req: ArtifactRequest, name: string): string {
  const value = req.params[name];
  return Array.isArray(value) ? value.join('/') : (value ?? '');
}

/** Never a page: nothing a user wrote may run on this origin. */
async function sendFile(req: ArtifactRequest, res: Response, file: ArtifactFile): Promise<void> {
  res.set('ETag', `"${file.sha256}"`);
  res.set('Cache-Control', 'private, max-age=0, must-revalidate');
  if (req.fresh) {
    res.status(304).end();
    return;
  }
  const content = await file.read();
  res.attachment(file.path.slice(file.path.lastIndexOf('/') + 1));
  res.set('Content-Type', 'application/octet-stream');
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Content-Security-Policy', "sandbox; default-src 'none'");
  res.status(200).send(content);
}

/** REST boundary of the artifact library: reads the request, calls the service, maps the result. */
export function createArtifactHandlers({
  links,
  logger,
  service,
}: ArtifactHandlerDeps): ArtifactHandlers {
  const handle =
    (name: string, run: Run): Handler =>
    async (req, res) => {
      try {
        const { user, config } = req;
        if (!user || !config) {
          throw new Error('[exhibit] Request has no user or configuration');
        }
        const { id, role, tenantId, idOnTheSource } = user;
        await run(req, res, {
          config,
          user: { id, role: role ?? '', tenantId, idOnTheSource: idOnTheSource ?? null },
        });
      } catch (error) {
        const blocked = getContentFilterError(error);
        if (blocked) {
          res.status(blocked.statusCode).json(blocked.body);
          return;
        }
        logger.error(`[exhibit] ${name} failed`, getSafeErrorMetadata(error));
        if (res.headersSent) {
          res.destroy();
          return;
        }
        res.removeHeader('ETag');
        res.status(500).json(payload({ code: 'server_error' }));
      }
    };

  /** For routes that take input: answers a malformed one without calling the service. */
  const handleInput = <I, T>(
    name: string,
    parse: (req: ArtifactRequest) => Parsed<I>,
    run: (caller: ArtifactCaller, id: string, input: I) => Promise<ArtifactOutcome<T>>,
    status?: number,
  ): Handler =>
    handle(name, async (req, res, caller) => {
      const input = parse(req);
      if (!input.ok) {
        sendFailure(res, input.error);
        return;
      }
      send(res, await run(caller, param(req, 'id'), input.value), status);
    });

  const handleNumber = (name: string, run: NumberedRun): Handler =>
    handle(name, async (req, res, caller) => {
      const number = parseNumber(param(req, 'number'));
      if (number === null) {
        sendFailure(res, { code: 'not_found' });
        return;
      }
      await run(req, res, caller, number);
    });

  /** A session may have switched accounts in another tab while this page was open. */
  const handleRecords = (name: string, run: NumberedRun) =>
    handleNumber(name, async (req, res, caller, number) => {
      res.set('Cache-Control', 'no-store');
      if (req.query.viewer !== caller.user.id) {
        sendFailure(res, { code: 'forbidden' });
        return;
      }
      await run(req, res, caller, number);
    });

  return {
    requireEnabled: (req, res, next) => {
      if (req.config?.[EXHIBITS_CONFIG_KEY]?.enabled === true) {
        next();
        return;
      }
      sendFailure(res, { code: 'not_found' });
    },
    list: handleInput(
      'List',
      (req) => parseList(req.query),
      async (caller, _id, input) => ({
        ok: true,
        value: await service.list(caller, {
          ...input,
          withLinks: true,
          withOwners: input.scope !== 'mine',
        }),
      }),
    ),
    create: handleInput(
      'Create',
      (req) => parseCreate(req.body),
      (caller, _id, input) => service.create(caller, input),
      201,
    ),
    copy: handleInput('Copy', (req) => parseCopy(req.body), service.copy, 201),
    get: handle('Get', async (req, res, caller) => {
      send(res, await service.get(caller, param(req, 'id')));
    }),
    update: handleInput('Update', (req) => parseUpdate(req.body), service.update),
    exposure: handle('Exposure', async (req, res, caller) => {
      res.set('Cache-Control', 'private, no-store');
      send(res, await service.exposure(caller, param(req, 'id')));
    }),
    archive: handle('Archive', async (req, res, caller) => {
      send(res, await service.archive(caller, param(req, 'id'), true));
    }),
    unarchive: handle('Unarchive', async (req, res, caller) => {
      send(res, await service.archive(caller, param(req, 'id'), false));
    }),
    remove: handle('Delete', async (req, res, caller) => {
      const removed = await service.remove(caller, param(req, 'id'));
      if (!removed.ok) {
        sendFailure(res, removed.error);
        return;
      }
      res.status(204).end();
    }),
    publish: handleInput('Publish', (req) => parsePublish(req.body), service.publish, 201),
    listVersions: handleInput(
      'Version list',
      (req) => parseVersionList(req.query),
      service.listVersions,
    ),
    getVersion: handleNumber('Version', async (req, res, caller, number) => {
      send(res, await service.getVersion(caller, param(req, 'id'), number));
    }),
    view: handle('View', async (req, res, { user, config }) => {
      const asked = param(req, 'number');
      const number = asked === LIVE ? undefined : parseNumber(asked);
      if (number === null) {
        sendFailure(res, { code: 'not_found' });
        return;
      }
      const opened = await service.getVersion({ user, config }, param(req, 'id'), number);
      if (!opened.ok) {
        sendFailure(res, opened.error);
        return;
      }
      const { artifactId } = opened.value.artifact;
      const { number: version, live } = opened.value.version;
      const { id: userId, tenantId } = user;
      const credentials = credentialsOf(req.user ?? {});
      const grant = { userId, credentials, artifactId, version, tenantId };
      const link = links({ ...grant, ...(live && { live: true }) }, config);
      if (!link) {
        sendFailure(res, { code: 'view_unavailable' });
        return;
      }
      const address: TArtifactAddress = {
        ...opened.value,
        url: link.url,
        expiresAt: link.expiresAt.toISOString(),
      };
      res.set('Cache-Control', 'no-store');
      res.status(200).json(address);
    }),
    label: handleNumber('Label', async (req, res, caller, number) => {
      const input = parseLabelChange(req.body);
      if (!input.ok) {
        sendFailure(res, input.error);
        return;
      }
      send(res, await service.label(caller, param(req, 'id'), number, input.value.label));
    }),
    report: handleNumber('Report', async (req, res, caller, number) => {
      const input = parseReport(req.body);
      const saved = input.ok
        ? await service.report(caller, param(req, 'id'), number, input.value)
        : input;
      if (!saved.ok) {
        sendFailure(res, saved.error);
        return;
      }
      res.status(204).end();
    }),
    markup: handleNumber('Markup', async (req, res, caller, number) => {
      const input = parseMarkup(req.body);
      const saved = input.ok
        ? await service.markup(caller, param(req, 'id'), number, input.value)
        : input;
      send(res, saved, 201);
    }),
    listRecords: handleRecords('Shared records', async (req, res, caller, number) => {
      const since = typeof req.query.since === 'string' ? req.query.since : undefined;
      send(res, await service.records.list(caller, param(req, 'id'), number, since));
    }),
    changeRecord: handleRecords('Change record', async (req, res, caller, number) => {
      const input = readArtifactRecordChange(req.body);
      if (!input) {
        sendFailure(res, { code: 'invalid_request' });
        return;
      }
      send(res, await service.records.change(caller, param(req, 'id'), number, input));
    }),
    listNotes: handle('Note list', async (req, res, caller) => {
      send(res, await service.notes.list(caller, param(req, 'id')));
    }),
    keepNotes: handleNumber('Notes', async (req, res, caller, number) => {
      const input = parseNotes(req.body);
      const kept = input.ok
        ? await service.notes.keep(caller, param(req, 'id'), number, input.value)
        : input;
      send(res, kept, 201);
    }),
    nameNotes: handle('Note names', async (req, res, caller) => {
      const input = parseNames(req.body);
      const named = input.ok
        ? await service.notes.name(caller, param(req, 'id'), input.value.isNamed)
        : input;
      send(res, named);
    }),
    removeNote: handle('Note deletion', async (req, res, caller) => {
      const removed = await service.notes.remove(caller, param(req, 'id'), param(req, 'noteId'));
      if (!removed.ok) {
        sendFailure(res, removed.error);
        return;
      }
      res.status(204).end();
    }),
    getFile: handleNumber('File', async (req, res, caller, number) => {
      const file = await service.getFile(caller, param(req, 'id'), number, param(req, 'path'));
      if (!file.ok) {
        sendFailure(res, file.error);
        return;
      }
      await sendFile(req, res, file.value);
    }),
  };
}
