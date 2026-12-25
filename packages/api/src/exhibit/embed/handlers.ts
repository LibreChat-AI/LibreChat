import { z } from 'zod';
import type { TArtifactError, TArtifactSlot } from 'librechat-data-provider';
import type { RateLimitRequestHandler } from 'express-rate-limit';
import type { AppConfig } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { OpenedSlot, ServedVersions } from '../origin/versions';
import type { LimiterDependencies } from '~/middleware/limiter';
import type { SlotLinks, SlotTicket } from '../origin';
import type { LiveSession } from '../live/servers';
import type { LiveService } from '../live/service';
import type { ServerRequest } from '~/types/http';
import { getSafeErrorMetadata } from '~/utils/errors';
import { createLimiter } from '~/middleware/limiter';
import { publicLinkLimitsOf } from '../public';
import { embedSettingsOf } from './settings';
import { readCalls } from '../live/declare';
import { isRead } from '../origin/content';

const ticketSchema = z.object({ ticket: z.string().min(1).max(1024) }).strict();

type SlotRequest = ServerRequest & { params: Record<string, string | undefined> };
type Handler = (req: SlotRequest, res: Response) => Promise<void>;

/** What a page shows in one of its places, in exchange for the ticket that this place holds. */
export interface SlotHandlers {
  /** For the signed-in person whom the page was opened for. */
  forPerson: Handler;
  /** For a visitor of the public link that shows the page. Asks for no sign-in. */
  forVisitor: Handler;
  /** For a reader of the shared chat that shows it, signed in or not. */
  forReader: Handler;
}

export interface SlotHandlerDeps {
  slots: SlotLinks;
  versions: Pick<ServedVersions, 'openSlot'>;
  live: Pick<LiveService, 'mayJoin'>;
  openSession: (req: ServerRequest, res: Response) => LiveSession;
  logger: { error: (...args: unknown[]) => void };
}

const NOT_FOUND: TArtifactError = { error: { code: 'not_found' } };
const NOTHING: TArtifactSlot = { isShown: false };

type Person = Pick<NonNullable<ServerRequest['user']>, 'id' | 'tenantId'>;

/** A ticket is worth nothing without the session of the person it was made for. */
const isSame = (
  known: { userId: string; tenantId?: string } | undefined,
  person: Person | undefined,
): boolean =>
  known?.userId === person?.id &&
  (known?.tenantId ?? undefined) === (person?.tenantId ?? undefined);

export function createSlotHandlers({
  live,
  slots,
  logger,
  versions,
  openSession,
}: SlotHandlerDeps): SlotHandlers {
  const handle =
    (
      isTheirs: (outer: SlotTicket['outer'], req: SlotRequest) => boolean,
      mayBeLive: (opened: OpenedSlot, req: SlotRequest, res: Response) => Promise<boolean>,
    ): Handler =>
    async (req, res) => {
      res.set('Cache-Control', 'no-store');
      try {
        const parsed = ticketSchema.safeParse(req.body);
        const ticket = parsed.success ? slots.read(parsed.data.ticket) : undefined;
        if (!ticket || !isTheirs(ticket.outer, req)) {
          res.status(404).json(NOT_FOUND);
          return;
        }
        const opened = await versions.openSlot(ticket);
        if (!opened) {
          res.status(200).json(NOTHING);
          return;
        }
        const { embed, inner } = opened;
        const { artifactId } = embed;
        const { version, title, kind } = inner;
        const { tenantId } = ticket.outer;
        const grant = {
          ...ticket,
          artifactId,
          version,
          ...(tenantId !== undefined && { tenantId }),
        };
        const address = slots.address(grant, inner, req.config);
        if (!address) {
          res.status(200).json(NOTHING);
          return;
        }
        const { url, scope, isPlain, expiresAt } = address;
        const isPerson = 'userId' in ticket.outer;
        const isLive = isPerson && (await mayBeLive(opened, req, res));
        const slot: TArtifactSlot = {
          isShown: true,
          title,
          kind,
          url,
          scope,
          expiresAt: expiresAt.toISOString(),
          ...(isPlain && { isPlain }),
          ...(inner.live && !isRead(inner) && { links: inner.live.links }),
          ...(isPerson && { artifactId, version }),
          ...(isLive && inner.live && { live: readCalls(inner.live.calls) }),
        };
        res.status(200).json(slot);
      } catch (error) {
        logger.error('[exhibit] opening a place in a page failed', getSafeErrorMetadata(error));
        if (!res.headersSent) {
          res.status(500).json({ error: { code: 'server_error' } } satisfies TArtifactError);
        }
      }
    };

  const never = async (): Promise<boolean> => false;

  return {
    forPerson: handle(
      (outer, { user }) => 'userId' in outer && user !== undefined && isSame(outer, user),
      async ({ outer, embed, inner }, req, res) =>
        embed.live === true &&
        outer.live !== undefined &&
        inner.live !== undefined &&
        live.mayJoin(openSession(req, res), outer.live, inner.live),
    ),
    forVisitor: handle(
      (outer, { params }) => 'linkId' in outer && outer.linkId === params.linkId,
      never,
    ),
    forReader: handle(
      (outer, { params, user }) =>
        'shareId' in outer && outer.shareId === params.shareId && isSame(outer.reader, user),
      never,
    ),
  };
}

type LimitedRequest = { config?: AppConfig; user?: { id?: string } };

const addressOf = (removePorts: LimiterDependencies['removePorts'], req: Request): string =>
  `address:${removePorts(req) ?? ''}`;

/**
 * A person has a limit of their own. Visitors are counted by network address, and may fill every
 * place of as many pages as they may open by public links.
 */
export function createSlotLimiter({
  limiterCache,
  removePorts,
}: Pick<LimiterDependencies, 'limiterCache' | 'removePorts'>): RateLimitRequestHandler {
  return createLimiter(
    { limiterCache, removePorts },
    {
      namespace: 'artifact_embed_open_limiter',
      window: 1,
      max: ({ config, user }: LimitedRequest) => {
        const { opensPerMinute, maxPerPage } = embedSettingsOf(config);
        return user ? opensPerMinute : publicLinkLimitsOf(config).opensPerMinute * maxPerPage;
      },
      key: (req: Request & LimitedRequest) => req.user?.id ?? addressOf(removePorts, req),
      handler: async (_req, res) => {
        res.status(429).json({ error: { code: 'too_many_embeds' } } satisfies TArtifactError);
      },
    },
  );
}
