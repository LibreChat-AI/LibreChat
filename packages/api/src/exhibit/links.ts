import { z } from 'zod';
import type {
  TArtifactLink,
  TArtifactError,
  TPublicArtifact,
  TArtifactLinkState,
  TArtifactHiddenPlaces,
} from 'librechat-data-provider';
import type { RateLimitRequestHandler } from 'express-rate-limit';
import type { NextFunction, Request, Response } from 'express';
import type { AppConfig } from '@librechat/data-schemas';
import type {
  PublicLink,
  PublicLinks,
  PublicLinkAudit,
  OpenPublicLink,
  PublicLinkInput,
  PublicLinkFailure,
} from './public';
import type { LimiterDependencies } from '~/middleware/limiter';
import type { FindHiddenPlaces } from './embed/hidden';
import type { ServerRequest } from '~/types/http';
import type { ArtifactCaller } from './service';
import type { ViewLinks } from './origin';
import { getSafeErrorMetadata } from '~/utils/errors';
import { createLimiter } from '~/middleware/limiter';
import { embedSettingsOf } from './embed/settings';
import { publicLinkLimitsOf } from './public';

const LINK_ID = z.string().regex(/^[A-Za-z0-9_-]{32}$/);

const saveSchema = z
  .object({
    seen: z.object({ linkId: LINK_ID, revision: z.number().int().min(0) }).nullable(),
    version: z.number().int().min(1).nullable(),
    days: z.number().int().nullable().optional(),
    replace: z.boolean().optional(),
  })
  .strict();

/** `live` is the newest, as for the address of a view. */
const versionSchema = z.union([
  z.literal('live'),
  z
    .string()
    .regex(/^[1-9]\d{0,8}$/)
    .transform(Number),
]);

/** The one answer for every link that does not work, also when the visitor asked too often. */
const NOT_FOUND: TArtifactError = { error: { code: 'not_found' } };

type LinkRequest = ServerRequest & { params: Record<string, string | undefined> };
/** What the limits read: the configuration, and for links made, who makes them. */
type LimitedRequest = { config?: AppConfig; user?: { id?: string } };
type Handler = (req: LinkRequest, res: Response) => Promise<void>;

export interface LinkHandlers {
  /** The artifact's link, for people who may share it. */
  get: Handler;
  /** Makes, changes or replaces the link. */
  save: Handler;
  /** Also for people who manage artifacts, and while public links are switched off. */
  withdraw: Handler;
  /** What visitors of a link would not see in a version, for people who may share it. */
  hidden: Handler;
  /** Without sign-in: what a link shows. Reads no session, no cookie and no header of the visitor. */
  open: Handler;
}

export interface LinkHandlerDeps {
  links: PublicLinks;
  openLink: OpenPublicLink;
  findHidden: FindHiddenPlaces;
  views: ViewLinks;
  audit: (req: ServerRequest) => PublicLinkAudit;
  logger: { error: (...args: unknown[]) => void };
}

const toWire = ({ expiresAt, createdAt, ...link }: PublicLink): TArtifactLink => ({
  ...link,
  createdAt: createdAt.toISOString(),
  expiresAt: expiresAt?.toISOString() ?? null,
});

function failure(error: PublicLinkFailure): { status: number; body: TArtifactError } {
  switch (error.code) {
    case 'not_found':
    case 'version_not_found':
      return { status: 404, body: { error: { code: error.code } } };
    case 'forbidden':
    case 'links_disabled':
      return { status: 403, body: { error: { code: error.code } } };
    case 'invalid_end':
      return { status: 400, body: { error: { code: error.code, maxDays: error.maxDays } } };
    case 'link_conflict':
      return {
        status: 409,
        body: { error: { code: error.code, link: error.current && toWire(error.current) } },
      };
  }
}

/** The artifact id of the route, and the person and their configuration. */
function callerOf(req: LinkRequest): ArtifactCaller {
  const { user, config } = req;
  if (!user || !config) {
    throw new Error('[exhibit] Request has no user or configuration');
  }
  const { id, role, tenantId, idOnTheSource } = user;
  return { config, user: { id, role: role ?? '', tenantId, idOnTheSource: idOnTheSource ?? null } };
}

/** Keeps the page and its answer out of search engines, caches and other sites' logs. */
function setPrivate(res: Response): void {
  res.set('Cache-Control', 'no-store');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.set('Referrer-Policy', 'no-referrer');
}

/** REST boundary of public links: reads the request, calls the service, maps the result. */
export function createLinkHandlers({
  links,
  openLink,
  findHidden,
  views,
  audit,
  logger,
}: LinkHandlerDeps): LinkHandlers {
  const handle =
    (name: string, run: Handler): Handler =>
    async (req, res) => {
      try {
        await run(req, res);
      } catch (error) {
        logger.error(`[exhibit] ${name} failed`, getSafeErrorMetadata(error));
        if (!res.headersSent) {
          res.status(500).json({ error: { code: 'server_error' } } satisfies TArtifactError);
        }
      }
    };

  const id = (req: LinkRequest): string => req.params.id ?? '';

  return {
    get: handle('reading a public link', async (req, res) => {
      res.set('Cache-Control', 'no-store');
      const caller = callerOf(req);
      const [outcome, ends] = await Promise.all([links.get(caller, id(req)), links.ends(caller)]);
      if (!outcome.ok) {
        const { status, body } = failure(outcome.error);
        res.status(status).json(body);
        return;
      }
      const state: TArtifactLinkState = {
        link: outcome.value && toWire(outcome.value),
        ...(ends && { ends }),
        ...(embedSettingsOf(req.config).enabled && { hasEmbeds: true }),
      };
      res.status(200).json(state);
    }),

    hidden: handle('looking for hidden places', async (req, res) => {
      res.set('Cache-Control', 'no-store');
      const asked = versionSchema.safeParse(req.params.number);
      if (!asked.success) {
        res.status(404).json(NOT_FOUND);
        return;
      }
      const number = asked.data === 'live' ? undefined : asked.data;
      const outcome = await findHidden(callerOf(req), id(req), number);
      if (!outcome.ok) {
        const { status, body } = failure(outcome.error);
        res.status(status).json(body);
        return;
      }
      res.status(200).json({ places: outcome.value } satisfies TArtifactHiddenPlaces);
    }),

    save: handle('saving a public link', async (req, res) => {
      res.set('Cache-Control', 'no-store');
      const parsed = saveSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: { code: 'invalid_request' } } satisfies TArtifactError);
        return;
      }
      const input: PublicLinkInput = parsed.data;
      const outcome = await links.save(callerOf(req), id(req), input, audit(req));
      if (!outcome.ok) {
        const { status, body } = failure(outcome.error);
        res.status(status).json(body);
        return;
      }
      res.status(200).json(toWire(outcome.value));
    }),

    withdraw: handle('withdrawing a public link', async (req, res) => {
      const outcome = await links.withdraw(callerOf(req), id(req), audit(req));
      if (!outcome.ok) {
        const { status, body } = failure(outcome.error);
        res.status(status).json(body);
        return;
      }
      res.status(200).json(outcome.value);
    }),

    open: handle('opening a public link', async (req, res) => {
      setPrivate(res);
      const linkId = req.params.linkId ?? '';
      const found = LINK_ID.safeParse(linkId).success ? await openLink(linkId) : null;
      const signed =
        found &&
        views(
          {
            linkId,
            revision: found.revision,
            newest: found.newest,
            version: found.version,
            artifactId: found.artifactId,
            tenantId: found.tenantId,
            ...(found.live && { live: true }),
          },
          req.config,
        );
      if (!found || !signed) {
        res.status(404).json(NOT_FOUND);
        return;
      }
      /** Four fields and nothing else: no id, owner, tenant, version or file of the artifact. */
      const shown: TPublicArtifact = {
        title: found.title,
        kind: found.kind,
        url: signed.url,
        expiresAt: signed.expiresAt.toISOString(),
      };
      res.status(200).json(shown);
    }),
  };
}

export interface LinkLimiters {
  /** Opens of public links from one network address. Goes after `withConfig`. */
  opens: RateLimitRequestHandler;
  /** Of those, the ones that found no working link. Goes after `opens`. */
  refusals: RateLimitRequestHandler;
  /** Links a person makes, changes or replaces. Goes after the person's configuration. */
  changes: RateLimitRequestHandler;
}

/**
 * For the page of a public link, `/share/artifact/:linkId`, whatever `NO_INDEX` says. Its address
 * is the secret of the link, so no request it makes may carry it as a referrer.
 */
export function publicPageHeaders(_req: Request, res: Response, next: NextFunction): void {
  setPrivate(res);
  next();
}

const notFound = async (_req: Request, res: Response): Promise<void> => {
  setPrivate(res);
  res.status(404).json(NOT_FOUND);
};

/**
 * Counted in Redis where there is one, so the limits hold across servers. A visitor over a limit
 * hears the same "not found" as for a link that never existed, so the answer tells nothing.
 */
export function createLinkLimiters(
  deps: Pick<LimiterDependencies, 'limiterCache' | 'removePorts'>,
): LinkLimiters {
  const limitsOf = (req: LimitedRequest) => publicLinkLimitsOf(req.config);
  return {
    opens: createLimiter(deps, {
      namespace: 'artifact_link_open_ip_limiter',
      window: 1,
      max: (req: LimitedRequest) => limitsOf(req).opensPerMinute,
      handler: notFound,
    }),
    refusals: createLimiter(deps, {
      namespace: 'artifact_link_refusal_ip_limiter',
      window: 1,
      onlyFailed: true,
      max: (req: LimitedRequest) => limitsOf(req).refusalsPerMinute,
      handler: notFound,
    }),
    changes: createLimiter(deps, {
      namespace: 'artifact_link_change_user_limiter',
      window: 1,
      max: (req: LimitedRequest) => limitsOf(req).changesPerMinute,
      key: (req: LimitedRequest) => req.user?.id,
      handler: async (_req, res) => {
        res.status(429).json({ error: { code: 'too_many_links' } } satisfies TArtifactError);
      },
    }),
  };
}

/**
 * Gives a visitor's request the configuration of the server, from librechat.yaml: a visitor has no
 * account, so no role or tenant can change it.
 */
export function createBaseConfigMiddleware(
  loadConfig: () => Promise<AppConfig | undefined>,
  logger: { error: (...args: unknown[]) => void },
): (req: LimitedRequest, res: Response, next: NextFunction) => Promise<void> {
  return async (req, res, next) => {
    try {
      req.config = await loadConfig();
    } catch (error) {
      logger.error('[exhibit] Configuration for a public link failed', getSafeErrorMetadata(error));
      setPrivate(res);
      res.status(500).json({ error: { code: 'server_error' } } satisfies TArtifactError);
      return;
    }
    next();
  };
}
