import { z } from 'zod';
import type { TArtifactError, TArtifactCheck } from 'librechat-data-provider';
import type { RateLimitRequestHandler } from 'express-rate-limit';
import type { AppConfig } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { ChatGrant, ReadAddress, ViewGrant } from './origin';
import type { LimiterDependencies } from '~/middleware/limiter';
import type { ServedVersions } from './origin/versions';
import type { ServerRequest } from '~/types/http';
import type { OpenPublicLink } from './public';
import { getSafeErrorMetadata } from '~/utils/errors';
import { createLimiter } from '~/middleware/limiter';
import { publicLinkLimitsOf } from './public';

/** As many places as a page can ask for. */
const MAX_PLACES = 20;
const address = z.string().min(1).max(2048);
const askedSchema = z
  .object({ page: address, places: z.array(address).max(MAX_PLACES).default([]) })
  .strict();

type CheckRequest = ServerRequest & { params: Record<string, string | undefined> };
type Handler = (req: CheckRequest, res: Response) => Promise<void>;
type Reading = NonNullable<ServerRequest['user']> | undefined;

/**
 * What an open page asks every few seconds about what it shows. It is answered with no more than
 * whether to keep it: nothing is signed or counted as a view, and an address that was never good
 * gets the same answer as one that ended.
 */
export interface CheckHandlers {
  /** For a page of a public link. Asks for no sign-in. */
  forVisitor: Handler;
  /** For an artifact of a shared chat that is open, signed in or not. */
  forReader: Handler;
}

export interface CheckHandlerDeps {
  openLink: OpenPublicLink;
  versions: Pick<ServedVersions, 'isShownStill'>;
  /** What an address was made for, also after it has ended. */
  read: (address: string) => ReadAddress | undefined;
  logger: { error: (...args: unknown[]) => void };
}

/** A chat's address is good only for the person it was made for. */
const isTheirs = ({ reader }: ChatGrant, user: Reading): boolean =>
  reader?.userId === user?.id && (reader?.tenantId ?? undefined) === (user?.tenantId ?? undefined);

export function createCheckHandlers({
  read,
  logger,
  openLink,
  versions,
}: CheckHandlerDeps): CheckHandlers {
  const handle =
    (run: Handler): Handler =>
    async (req, res) => {
      res.set('Cache-Control', 'private, no-store');
      try {
        await run(req, res);
      } catch (error) {
        logger.error('[exhibit] checking an open page failed', getSafeErrorMetadata(error));
        if (!res.headersSent) {
          res.status(500).json({ error: { code: 'server_error' } } satisfies TArtifactError);
        }
      }
    };

  /**
   * The indices of the places that have to be asked for again. A place belongs to the page that
   * asks only if it was made for the same version of the same artifact.
   */
  async function findStale(
    addresses: string[],
    page: ViewGrant,
    isHere: (outer: ViewGrant) => boolean,
  ): Promise<number[]> {
    const kept = await Promise.all(
      addresses.map(async (one) => {
        const grant = read(one)?.grant;
        return (
          grant !== undefined &&
          'slot' in grant &&
          grant.outer.artifactId === page.artifactId &&
          grant.outer.version === page.version &&
          isHere(grant.outer) &&
          versions.isShownStill(grant)
        );
      }),
    );
    return kept.flatMap((isKept, index) => (isKept ? [] : [index]));
  }

  return {
    forVisitor: handle(async (req, res) => {
      const asked = askedSchema.safeParse(req.body);
      if (!asked.success) {
        res.status(400).json({ error: { code: 'invalid_request' } } satisfies TArtifactError);
        return;
      }
      const linkId = req.params.linkId ?? '';
      const found = read(asked.data.page);
      const grant = found?.grant;
      const page = grant && 'linkId' in grant && grant.linkId === linkId ? grant : undefined;
      const link = page && (await openLink(linkId, page.revision));
      if (!page || !link) {
        res.status(200).json({ page: 'gone', stale: [] } satisfies TArtifactCheck);
        return;
      }
      /** Only the holder of an address that this link really had learns that there is a newer one. */
      if (!(await versions.isShownStill(page))) {
        res.status(200).json({ page: 'replaced', stale: [] } satisfies TArtifactCheck);
        return;
      }
      const stale = await findStale(
        asked.data.places,
        page,
        (outer) => 'linkId' in outer && outer.linkId === linkId,
      );
      /**
       * An address that has ended loads no place anew, and an older version stays no longer than
       * its address, so then the page is loaded again.
       */
      if (found?.hasEnded && (stale.length > 0 || link.version !== page.version)) {
        res.status(200).json({ page: 'replaced', stale: [] } satisfies TArtifactCheck);
        return;
      }
      res.status(200).json({ page: 'shown', stale } satisfies TArtifactCheck);
    }),

    forReader: handle(async (req, res) => {
      const asked = askedSchema.safeParse(req.body);
      if (!asked.success) {
        res.status(400).json({ error: { code: 'invalid_request' } } satisfies TArtifactError);
        return;
      }
      const { user } = req;
      /** A session that has ended is renewed by the page. It says nothing about the chat. */
      if (!user && req.headers.authorization) {
        res.status(401).json({ error: { code: 'sign_in' } } satisfies TArtifactError);
        return;
      }
      const { shareId, artifactId, version } = req.params;
      const isHere = (grant: ChatGrant): boolean =>
        grant.shareId === shareId && isTheirs(grant, user);
      const found = read(asked.data.page);
      const page = found?.grant;
      if (
        !page ||
        'slot' in page ||
        !('shareId' in page) ||
        !isHere(page) ||
        page.artifactId !== artifactId ||
        String(page.version) !== version ||
        !(await versions.isShownStill(page))
      ) {
        res.status(200).json({ page: 'gone', stale: [] } satisfies TArtifactCheck);
        return;
      }
      const stale = await findStale(
        asked.data.places,
        page,
        (outer) => 'shareId' in outer && isHere(outer),
      );
      /** An address that has ended loads no place anew, so then the page is loaded again. */
      if (found?.hasEnded && stale.length > 0) {
        res.status(200).json({ page: 'replaced', stale: [] } satisfies TArtifactCheck);
        return;
      }
      res.status(200).json({ page: 'shown', stale } satisfies TArtifactCheck);
    }),
  };
}

type LimitedRequest = { config?: AppConfig; user?: { id?: string } };

/**
 * A limit of its own, so that pages left open take nothing from those who open one. An open page
 * asks about four times a minute: ten times what may be opened leaves room for some 250 of them
 * behind one address. Over it, a page keeps what it shows and asks later.
 */
export function createCheckLimiter({
  limiterCache,
  removePorts,
}: Pick<LimiterDependencies, 'limiterCache' | 'removePorts'>): RateLimitRequestHandler {
  return createLimiter(
    { limiterCache, removePorts },
    {
      namespace: 'artifact_open_check_limiter',
      window: 1,
      max: ({ config }: LimitedRequest) => publicLinkLimitsOf(config).opensPerMinute * 10,
      key: (req: Request & LimitedRequest) => req.user?.id ?? `address:${removePorts(req) ?? ''}`,
      handler: async (_req, res) => {
        res.set('Cache-Control', 'private, no-store');
        res.status(429).json({ error: { code: 'too_many_checks' } } satisfies TArtifactError);
      },
    },
  );
}
