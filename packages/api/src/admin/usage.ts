import { logger } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { ServerRequest } from '~/types/http';
import { parsePagination } from './pagination';
import { parseIsoDate } from './dateFilter';

export interface AdminUsageUserSummary {
  user: string;
  name?: string;
  email?: string;
  totalCost: number;
  transactionCount: number;
}

export interface AdminUsageSummaryResult {
  items: AdminUsageUserSummary[];
  total: number;
}

export interface AdminUsageDeps {
  getUserUsageSummary: (params: {
    startDate?: Date;
    endDate?: Date;
    limit: number;
    offset: number;
  }) => Promise<AdminUsageSummaryResult>;
}

export function createAdminUsageHandlers(deps: AdminUsageDeps): {
  getUsageSummary: (req: ServerRequest, res: Response) => Promise<Response>;
} {
  const { getUserUsageSummary } = deps;

  async function getUsageSummaryHandler(req: ServerRequest, res: Response) {
    try {
      const { limit, offset } = parsePagination(req.query);
      const start = parseIsoDate(req.query.startDate, 'start');
      if (!start.ok) {
        return res.status(400).json({ error: start.error });
      }
      const end = parseIsoDate(req.query.endDate, 'end');
      if (!end.ok) {
        return res.status(400).json({ error: end.error });
      }
      if (start.value && end.value && start.value > end.value) {
        return res.status(400).json({ error: 'startDate must not be later than endDate' });
      }

      const { items, total } = await getUserUsageSummary({
        startDate: start.value,
        endDate: end.value,
        limit,
        offset,
      });

      return res.status(200).json({ items, total, limit, offset });
    } catch (error) {
      logger.error('[adminUsage] getUsageSummary error:', error);
      return res.status(500).json({ error: 'Failed to load usage summary' });
    }
  }

  return {
    getUsageSummary: getUsageSummaryHandler,
  };
}
