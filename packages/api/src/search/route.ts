import { createPostgresDatabase } from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { SearchHost } from './host';
import { ProtectedSearchUnavailable, startProtectedSearchHost } from './host';
import { registerShutdownTask } from '../app/shutdown';

const key = 'librechatProtectedSearch';
const healthKey = 'librechatProtectedSearchAvailable';

type HostOptions = Omit<Parameters<typeof startProtectedSearchHost>[0], 'config' | 'open'>;

export async function mountProtectedSearch(
  app: { locals: Record<string, unknown> },
  config: AppConfig,
  options: HostOptions,
  connectionString?: string,
): Promise<void> {
  const host = await startProtectedSearchHost({
    ...options,
    config: config.config.protectedSearch,
    open: () =>
      connectionString
        ? createPostgresDatabase({
            connectionString,
            max: 6,
            maxWaiting: 24,
            acquireTimeoutMs: 2_000,
            queryTimeoutMs: 10_000,
            idleTimeoutMs: 5_000,
          })
        : undefined,
  });
  if (!host) return;
  if (config.config.protectedSearch?.enabled === true) {
    app.locals[key] = host;
    app.locals[healthKey] = host.available;
  }
  registerShutdownTask('protected search', () => host.close());
}

function isHost(value: unknown): value is SearchHost {
  return (
    value != null &&
    typeof value === 'object' &&
    'search' in value &&
    typeof value.search === 'function'
  );
}

/** Leave the legacy read untouched unless this deployment selected the protected lane. */
export async function readProtectedSearch(
  req: Request & { user?: { id?: string; tenantId?: string } },
  res: Response,
  query: string,
  limit: number,
): Promise<boolean> {
  const host: unknown = req.app.locals[key];
  if (!isHost(host)) return false;
  try {
    const tenantId = req.user?.tenantId;
    const userId = req.user?.id;
    if (!tenantId || !userId) throw new ProtectedSearchUnavailable();
    const rows = await host.search({ tenantId, userId }, query, limit);
    const messages = rows.map(({ messageId, conversationId, text }) => ({
      messageId,
      conversationId,
      text,
      isCreatedByUser: true,
    }));
    res.status(200).json({ messages, nextCursor: null });
  } catch {
    res.status(503).json({ error: 'Protected search is unavailable' });
  }
  return true;
}

export function sendProtectedSearchAvailability(req: Request, res: Response): boolean {
  if (!isHost(req.app.locals[key])) return false;
  res.send(req.app.locals[healthKey] === true);
  return true;
}
