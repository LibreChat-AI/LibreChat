import { z } from 'zod';
import type { ChannelLinkProvider, ChannelProviderSummary } from 'librechat-data-provider';
import type { Request, Response, RequestHandler } from 'express';
import type { ChannelLinkAdapter, ChannelLinkFailure } from './types';
import type { ChannelLinkPrincipal } from '../identity';
import { browserRoute } from '../identityHttp';

export interface ChannelLinkHandlers {
  /** Passes non-provider segments to the next route, so legacy `/links/:linkId` keeps working. */
  known: RequestHandler;
  summary: RequestHandler;
  page: RequestHandler;
  revoke: RequestHandler;
  revokeAll: RequestHandler;
}

const providers = new Set<string>(['slack', 'discord'] satisfies ChannelLinkProvider[]);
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

/** Mount behind JWT; writes additionally behind same-origin. */
export function createChannelLinkHandlers(deps: {
  adapters: Array<ChannelLinkAdapter | undefined>;
  links: () => Promise<{ pageSize: number; summaryScanLimit: number }>;
}): ChannelLinkHandlers {
  const adapters = new Map<string, ChannelLinkAdapter>();
  for (const adapter of deps.adapters) if (adapter) adapters.set(adapter.provider, adapter);
  const scoped = (
    handler: (
      req: Request,
      res: Response,
      principal: ChannelLinkPrincipal,
      adapter: ChannelLinkAdapter,
    ) => Promise<void>,
  ) =>
    browserRoute(async (req, res, principal) => {
      const adapter = adapters.get(String(req.params.provider));
      if (!adapter) {
        res.status(404).json(failure('unknown_provider'));
        return;
      }
      await handler(req, res, principal, adapter);
    }, failure);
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
    summary: browserRoute(async (_req, res, principal) => {
      const { summaryScanLimit } = await deps.links();
      const rows = await Promise.all(
        [...adapters.values()].map((adapter) => adapter.summary(principal, summaryScanLimit)),
      );
      res.json({
        providers: rows.filter(
          (row): row is ChannelProviderSummary => row != null && row.totalCount > 0,
        ),
      });
    }, failure),
    page: scoped(async (req, res, principal, adapter) => {
      const parsed = query.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json(failure('invalid_input'));
        return;
      }
      const limit = parsed.data.limit ?? (await deps.links()).pageSize;
      send(res, await adapter.page(principal, parsed.data.cursor, limit));
    }),
    revoke: scoped(async (req, res, principal, adapter) => {
      const parsed = revokeBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json(failure('invalid_input'));
        return;
      }
      send(res, await adapter.revoke(principal, String(req.params.linkId), parsed.data.revision));
    }),
    revokeAll: scoped(async (req, res, principal, adapter) => {
      const parsed = revokeAllBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json(failure('invalid_input'));
        return;
      }
      const { summaryScanLimit } = await deps.links();
      const result = await adapter.revokeAll(
        principal,
        parsed.data.expectedActiveCount,
        summaryScanLimit,
      );
      if (!result.ok && 'activeCount' in result.error) {
        res.status(409).json({ error: result.error });
        return;
      }
      send(res, result);
    }),
  };
}
