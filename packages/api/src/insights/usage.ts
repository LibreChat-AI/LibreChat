import { z } from 'zod';
import { logger } from '@librechat/data-schemas';
import { INSIGHTS_AGENT_ID_MAX_LENGTH, usageKinds } from 'librechat-data-provider';
import type { ToolFixes, UsageDays, UsageDetail, ToolResultsPage } from 'librechat-data-provider';
import type { UsageMethods } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { createInsightsAccessResolver } from './access';
import type { ServerRequest } from '~/types';
import { hasAdminInsights } from './access';
import { insightsConfig } from './handlers';
import { selectedTools } from './selection';
import { getFixes } from './record';
import { findFixes } from './fixes';

type Deps = Pick<
  UsageMethods,
  | 'getUsageSince'
  | 'getItemUsage'
  | 'resolveUsageItem'
  | 'getUsageComparison'
  | 'getUsageSections'
  | 'getToolResults'
  | 'getUsageAgentTools'
  | 'getUsageCalls'
> & {
  isInsightsEnabled: () => boolean;
  resolveAccess: ReturnType<typeof createInsightsAccessResolver>;
};

const route = z.object({ view: z.enum(['item', 'comparison', 'sections', 'tools', 'fixes']) });
const smallAudience = (users: number) => users > 0 && users < 5;
const day = 86_400_000;
const dates = z.enum(['7', '30', '90']).transform((value) => Number(value) as UsageDays);
const kind = z.enum(usageKinds);
const period = z.object({
  days: dates.optional(),
  fromTimestamp: z.string().datetime({ offset: true }).optional(),
  toTimestamp: z.string().datetime({ offset: true }).optional(),
});
const selected = z.object({
  scope: z.literal('agents'),
  agentIds: z
    .string()
    .min(1)
    .max(INSIGHTS_AGENT_ID_MAX_LENGTH)
    .regex(/^[^/]+$/),
});
const item = period.extend({ kind, itemId: z.string().min(1).max(512) }).strict();
const page = z
  .string()
  .regex(/^[1-9]\d{0,6}$/)
  .transform(Number)
  .optional();
const comparison = period
  .extend({ kind: kind.optional(), page, order: z.enum(['asc', 'desc']).optional() })
  .strict();
const tools = period.extend({ page, order: z.enum(['count', 'share']).optional() }).strict();

function bounds(params: z.infer<typeof period>, now: Date) {
  const midnight = (at: Date) => Math.floor(at.getTime() / day) * day;
  const tomorrow = midnight(now) + day;
  const { days, fromTimestamp, toTimestamp } = params;
  if (days) {
    if (fromTimestamp || toTimestamp) return;
    return { start: new Date(tomorrow - days * day), end: new Date(tomorrow) };
  }
  if (!fromTimestamp || !toTimestamp) return;
  const from = new Date(fromTimestamp);
  const to = new Date(toTimestamp);
  const start = midnight(from);
  const end = midnight(to) + day;
  if (!(from <= to) || end > tomorrow || start < tomorrow - 90 * day) return;
  return { start: new Date(start), end: new Date(end) };
}

export function createUsageHandler(deps: Deps) {
  return async (req: ServerRequest, res: Response): Promise<void> => {
    res.set('Cache-Control', 'private, no-store');
    const config = req.config?.interfaceConfig;
    const user = req.user;
    const target = route.safeParse(req.params);
    if (!user?.id) {
      res.sendStatus(401);
      return;
    }
    if (config?.usageStats !== true || !target.success) {
      res.sendStatus(404);
      return;
    }
    try {
      const { view } = target.data;
      const insights = insightsConfig(req);
      const admin = hasAdminInsights(user.role, insights.enabled, deps.isInsightsEnabled());
      const scope = {
        tenantId: user.tenantId,
        configured:
          admin || view === 'fixes' || view === 'tools'
            ? Object.keys(req.config?.mcpConfig ?? {})
            : [],
      };
      const now = new Date();
      const retention = config.usageStatsRetentionDays ?? 90;
      const earliest = (Math.floor(now.getTime() / day) + 1 - retention) * day;
      const partial = (start: Date, since: Date | null) =>
        start.getTime() < earliest || since == null || since > start;
      if (view === 'item') {
        const parsed = item.safeParse(req.query);
        const window = parsed.success && bounds(parsed.data, now);
        if (!parsed.success || !window) {
          res.sendStatus(400);
          return;
        }
        if (!admin && !parsed.data.days) {
          res.sendStatus(403);
          return;
        }
        const { kind, itemId } = parsed.data;
        const entry = await deps.resolveUsageItem({
          ...scope,
          kind,
          itemId,
          ownerId: admin ? undefined : user.id,
        });
        if (!entry) {
          res.sendStatus(404);
          return;
        }
        const [totals, since] = await Promise.all([
          deps.getItemUsage({
            tenantId: scope.tenantId,
            kind,
            itemId: entry.itemId,
            ...window,
            now,
          }),
          deps.getUsageSince(scope.tenantId, now),
        ]);
        const { uses, users } = totals;
        // An empty window has its own state. Small cohorts disclose only the two totals.
        const detail: UsageDetail =
          !admin && smallAudience(users)
            ? { ...entry, uses, users, limited: true }
            : {
                ...entry,
                ...totals,
                limited: false,
                partial: partial(window.start, since),
              };
        res.json(detail);
        return;
      }

      const { scope: requested, agentIds, ...query } = req.query;
      let agentId: string | undefined;
      let canOpenAgent = false;
      if (requested != null || agentIds != null) {
        const parsed = selected.safeParse({ scope: requested, agentIds });
        if (!parsed.success || view === 'comparison') {
          res.sendStatus(400);
          return;
        }
        agentId = parsed.data.agentIds;
        const access = await deps.resolveAccess(user, {
          adminDefault: insights.enabled,
          editorFor: view === 'fixes' ? agentId : undefined,
        });
        canOpenAgent = access.canOpenAgent === true;
        if (
          !access.enabled ||
          !access.scopes.includes('agents') ||
          !access.agents.some((agent) => agent.id === agentId)
        ) {
          res.sendStatus(403);
          return;
        }
      } else if (!admin) {
        res.sendStatus(403);
        return;
      }
      const loadSelection = async () =>
        agentId && !admin
          ? selectedTools(await deps.getUsageAgentTools(scope.tenantId, agentId))
          : undefined;
      const limit = insights.limit ?? 8;
      if (view === 'tools') {
        const parsed = tools.safeParse(query);
        const window = parsed.success && bounds(parsed.data, now);
        if (!parsed.success || !window) {
          res.sendStatus(400);
          return;
        }
        const { page = 1, order = 'count' } = parsed.data;
        const { tenantId } = scope;
        const [results, since] = await Promise.all([
          loadSelection().then((selection) =>
            deps.getToolResults({
              ...scope,
              agentId,
              ...window,
              now,
              limit,
              page,
              order,
              selection,
            }),
          ),
          deps.getUsageSince(tenantId, now, agentId ? 'call' : 'tool'),
        ]);
        const report: ToolResultsPage = {
          items: results.items,
          hasMore: results.hasMore,
          ...(admin && { page: results.page }),
          partial: partial(window.start, since),
        };
        res.json(report);
        return;
      }
      if (view === 'fixes') {
        const parsed = period.strict().safeParse(query);
        const window = parsed.success && bounds(parsed.data, now);
        if (!window) {
          res.sendStatus(400);
          return;
        }
        const [calls, since] = await Promise.all([
          loadSelection().then((selection) =>
            deps.getUsageCalls({ ...scope, agentId, ...window, now, selection }),
          ),
          deps.getUsageSince(scope.tenantId, now, 'call'),
        ]);
        const rules = getFixes(config.insights);
        const short = window.end.getTime() - window.start.getTime() < rules.minDays * day;
        const report: ToolFixes = {
          items: findFixes(calls, rules, !admin),
          ...(agentId && { canOpenAgent }),
          checked: req.config?.endpoints?.agents?.toolRating?.enabled === true,
          partial: partial(window.start, since),
          ...(short && { minDays: rules.minDays }),
        };
        res.json(report);
        return;
      }
      const parsed = comparison.safeParse(query);
      const window = parsed.success && bounds(parsed.data, now);
      if (
        !parsed.success ||
        !window ||
        (view === 'sections' && !period.strict().safeParse(query).success)
      ) {
        res.sendStatus(400);
        return;
      }
      const options = { ...scope, ...window, now, limit };
      if (view === 'sections') {
        const sections = await deps.getUsageSections({ ...options, agentId });
        if (admin) {
          res.json(sections);
          return;
        }
        res.json(
          sections.map(({ kind, uses, users, daily, failed, empty }) => {
            if (smallAudience(users)) return { kind, uses, limited: true };
            if (!uses) return { kind, uses, empty };
            return { kind, uses, failed, daily: daily.map(({ date, uses }) => ({ date, uses })) };
          }),
        );
        return;
      }
      const { kind, page = 1, order } = parsed.data;
      res.json(await deps.getUsageComparison({ ...options, kind, page, order }));
    } catch {
      logger.error('[Insights] Failed to load item usage');
      res.sendStatus(500);
    }
  };
}
