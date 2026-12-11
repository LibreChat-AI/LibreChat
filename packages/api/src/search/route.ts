import type { Request, Response, RequestHandler } from 'express';
import type { SearchHost } from './host';
import { sanitizeAzureMessages } from '../cdn/response';

export const protectedSearchKey = 'librechatProtectedSearch';

function isHost(value: unknown): value is SearchHost {
  return (
    value != null &&
    typeof value === 'object' &&
    'search' in value &&
    typeof value.search === 'function'
  );
}

/** Leave the legacy read untouched unless this deployment selected the protected lane. */
export async function sendMessageSearch(
  req: Request & { user?: { id?: string; tenantId?: string } },
  res: Response,
  query: string,
  limit: number,
  legacy: () => Promise<object>,
  endpoint?: string,
  privateAzure = false,
): Promise<Response> {
  const host: unknown = req.app.locals[protectedSearchKey];
  if (!isHost(host)) {
    const result = await legacy();
    if ('messages' in result && Array.isArray(result.messages)) {
      return res.status(200).json({
        ...result,
        messages: sanitizeAzureMessages(result.messages, endpoint, privateAzure),
      });
    }
    return res.status(200).json(result);
  }
  try {
    const tenantId = req.user?.tenantId;
    const userId = req.user?.id;
    if (!tenantId || !userId)
      return res.status(503).json({ error: 'Protected search is unavailable' });
    const rows = await host.search({ tenantId, userId }, query, limit);
    const messages = rows.map(({ messageId, conversationId, text, title }) => ({
      messageId,
      conversationId,
      text,
      title,
      isCreatedByUser: true,
    }));
    return res.status(200).json({ messages, nextCursor: null });
  } catch {
    return res.status(503).json({ error: 'Protected search is unavailable' });
  }
}

export function createSearchAvailability(legacy: () => Promise<boolean>): RequestHandler {
  return async (req, res) => {
    const host: unknown = req.app.locals[protectedSearchKey];
    res.send(isHost(host) ? host.available : await legacy());
  };
}
