import { z } from 'zod';
import type { ChannelProviderSummary } from 'librechat-data-provider';
import type { Request, Response, RequestHandler } from 'express';
import type { ChannelLinkAdapter, ChannelLinkFailure } from './types';
import type { ApiChannelRegistration } from '../registry';
import type { SafeErrorMetadata } from '~/utils/errors';
import type { ChannelLinkPrincipal } from '../identity';
import { browserRoute } from '../identityHttp';

export interface ChannelLinkHandlers {
  /**
   * Passes segments that name no registered provider to the next route, so legacy
   * `/links/:linkId` keeps working; a registered provider without links stays here.
   */
  known: RequestHandler;
  summary: RequestHandler;
  page: RequestHandler;
  revoke: RequestHandler;
  revokeAll: RequestHandler;
}

const statuses: Record<ChannelLinkFailure, number> = {
  invalid_input: 400,
  changed: 409,
  unavailable: 503,
};
const failure = (code: string) => ({ error: { code } });
const query = z.object({
  cursor: z.string().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});
const revokeBody = z.object({ revision: z.string().min(1).max(128) }).strict();
const revokeAllBody = z.object({ expectedActiveCount: z.number().int().min(0) }).strict();

/**
 * Mount behind JWT; writes additionally behind same-origin. Providers come from the API's
 * Channels registrations: each one is recognized, and serves links when it registers them.
 */
export function createChannelLinkHandlers(deps: {
  registrations: readonly ApiChannelRegistration[];
  links: () => Promise<{ pageSize: number; summaryScanLimit: number; snapshotLimit: number }>;
  /** Told once a link is removed, so the sign-in stored for its runs goes too. */
  onUnlink?: (userId: string) => Promise<void>;
  /** Receives sanitized metadata for a failure a route answers with 503. */
  logError?: (metadata: SafeErrorMetadata) => void;
}): ChannelLinkHandlers {
  const providers = new Set<string>(deps.registrations.map(({ name }) => name));
  const adapters = new Map<string, ChannelLinkAdapter>();
  for (const { name, channels } of deps.registrations) {
    if (!channels.links) continue;
    if (channels.links.provider !== name)
      throw new TypeError(`Channel registration ${name} serves links for another provider`);
    adapters.set(name, channels.links);
  }
  const scoped = (
    handler: (
      req: Request,
      res: Response,
      principal: ChannelLinkPrincipal,
      adapter: ChannelLinkAdapter,
    ) => Promise<void>,
  ) =>
    browserRoute(
      async (req, res, principal) => {
        const provider = String(req.params.provider);
        const adapter = adapters.get(provider);
        if (!adapter) {
          if (providers.has(provider)) res.status(503).json(failure('unavailable'));
          else res.status(404).json(failure('unknown_provider'));
          return;
        }
        await handler(req, res, principal, adapter);
      },
      failure,
      deps.logError,
    );
  const send = <T>(
    res: Response,
    result: { ok: true; value: T } | { ok: false; error: { code: ChannelLinkFailure } },
  ) => {
    if (result.ok) res.json(result.value);
    else res.status(statuses[result.error.code]).json(failure(result.error.code));
  };
  return {
    known: (req, _res, next) =>
      providers.has(String(req.params.provider)) ? next() : next('route'),
    summary: browserRoute(
      async (_req, res, principal) => {
        const { summaryScanLimit, snapshotLimit } = await deps.links();
        // A provider's outage rejects the whole summary (503), so it never reads as no links.
        const rows = await Promise.all(
          [...adapters.values()].map((adapter) =>
            adapter.summary(principal, summaryScanLimit, snapshotLimit),
          ),
        );
        res.json({
          providers: rows.filter(
            (row): row is ChannelProviderSummary => row != null && row.totalCount > 0,
          ),
        });
      },
      failure,
      deps.logError,
    ),
    page: scoped(async (req, res, principal, adapter) => {
      const parsed = query.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json(failure('invalid_input'));
        return;
      }
      // The configured page size bounds Discord fan-out, so a query can only ask for less.
      const { pageSize } = await deps.links();
      const limit = Math.min(parsed.data.limit ?? pageSize, pageSize);
      send(res, await adapter.page(principal, parsed.data.cursor, limit));
    }),
    revoke: scoped(async (req, res, principal, adapter) => {
      const parsed = revokeBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json(failure('invalid_input'));
        return;
      }
      const { linkId } = req.params;
      const result = await adapter.revoke(principal, String(linkId), parsed.data.revision);
      if (result.ok) await deps.onUnlink?.(principal.userId);
      send(res, result);
    }),
    revokeAll: scoped(async (req, res, principal, adapter) => {
      const parsed = revokeAllBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json(failure('invalid_input'));
        return;
      }
      const { summaryScanLimit, snapshotLimit } = await deps.links();
      const result = await adapter.revokeAll(
        principal,
        parsed.data.expectedActiveCount,
        summaryScanLimit,
        snapshotLimit,
      );
      if (result.ok) await deps.onUnlink?.(principal.userId);
      if (!result.ok && 'activeCount' in result.error) {
        res.status(409).json({ error: result.error });
        return;
      }
      send(res, result);
    }),
  };
}
