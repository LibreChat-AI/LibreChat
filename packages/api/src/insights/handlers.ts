import { logger } from '@librechat/data-schemas';
import {
  INSIGHTS_SEARCH_MAX_LENGTH,
  INSIGHTS_SEARCH_MIN_LENGTH,
  INSIGHTS_AGENT_ID_MAX_LENGTH,
  resolveInsightsConfig,
} from 'librechat-data-provider';
import type {
  InsightsScope,
  TInsightsParams,
  TInsightsSelectionResponse,
} from 'librechat-data-provider';
import type { InsightsMethods } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { InsightsAccess, InsightsAccessOptions } from './access';
import type { ServerRequest } from '~/types';
import { getSafeErrorMetadata } from '~/utils/errors';

type InsightsHandlerDeps = {
  resolveAccess: (
    user: NonNullable<ServerRequest['user']>,
    options: InsightsAccessOptions,
  ) => Promise<InsightsAccess>;
  getInsights: InsightsMethods['getInsights'];
  getInsightsConversations: InsightsMethods['getInsightsConversations'];
};

const firstQueryValue = (value: unknown): string | undefined => {
  if (Array.isArray(value)) {
    return firstQueryValue(value[0]);
  }
  return typeof value === 'string' ? value : undefined;
};

const positiveInteger = (value: unknown, fallback: number): number => {
  const parsed = Number.parseInt(firstQueryValue(value) ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const stringValue = (input: unknown): string | undefined => {
  const value = firstQueryValue(input)?.trim();
  return value ? value : undefined;
};

const stringValues = (input: unknown): string[] => {
  const values = Array.isArray(input) ? input : [input];
  return [
    ...new Set(values.map(stringValue).filter((value): value is string => value != null)),
  ].sort((a, b) => a.localeCompare(b));
};

const validRanges = new Set<TInsightsParams['range']>(['24h', '7d', '30d', 'custom']);

const insightsRange = (value: unknown): TInsightsParams['range'] | undefined => {
  const range = stringValue(value) as TInsightsParams['range'] | undefined;
  return range && validRanges.has(range) ? range : undefined;
};

const timeZoneValue = (value: unknown): string | undefined => {
  const timeZone = stringValue(value)?.slice(0, 100);
  if (!timeZone) {
    return undefined;
  }
  try {
    new Intl.DateTimeFormat('en', { timeZone }).format();
    return timeZone;
  } catch {
    return undefined;
  }
};

/** The deployment's `interface.insights`: `false`, or `{ enabled: false }`, turns the
 *  administrator default off, and `{ limit }` sets the rows in each ranking. */
const insightsConfig = (req: ServerRequest) =>
  resolveInsightsConfig(req.config?.interfaceConfig?.insights);

const accessOptions = (req: ServerRequest): InsightsAccessOptions => ({
  adminDefault: insightsConfig(req).enabled,
});

const refusals = {
  401: { message: 'Authentication required' },
  404: { message: 'Not found' },
  403: { message: 'Forbidden' },
};

/** Reads the scope and filters every Insights request shares, or the refusal when the viewer may
 *  not read what they asked for. */
async function readRequest(
  req: ServerRequest,
  resolveAccess: InsightsHandlerDeps['resolveAccess'],
) {
  if (!req.user) {
    return { status: 401 as const };
  }
  const access = await resolveAccess(req.user, accessOptions(req));
  if (!access.enabled) {
    return { status: 404 as const };
  }
  if (access.scopes.length === 0) {
    return { status: 403 as const };
  }
  const requestedScope = stringValue(req.query.scope) as InsightsScope | undefined;
  if (requestedScope != null && !access.scopes.includes(requestedScope)) {
    return { status: 403 as const };
  }
  const requestedAgentIds = stringValues(req.query.agentIds);
  const pickedAgents = requestedAgentIds.length > 0 && access.scopes.includes('agents');
  const scope = requestedScope ?? (pickedAgents ? 'agents' : access.scopes[0]);
  const authorizedAgentIds = new Set(access.agents.map((agent) => agent.id));
  if (
    requestedAgentIds.some(
      (agentId) =>
        agentId.length > INSIGHTS_AGENT_ID_MAX_LENGTH || !authorizedAgentIds.has(agentId),
    )
  ) {
    return { status: 403 as const };
  }
  const { limit, showDetails, commentLimit, adminAutoSelectAllAgents } = insightsConfig(req);
  const agentIds = requestedAgentIds.length > 0 ? requestedAgentIds : [...authorizedAgentIds];
  const inspectable = new Set(access.detailAgentIds);
  return {
    status: 200 as const,
    selectionRequired:
      !adminAutoSelectAllAgents &&
      access.scopes.includes('all') &&
      requestedScope == null &&
      requestedAgentIds.length === 0,
    options: {
      scope,
      agents: access.agents,
      agentIds,
      details: showDetails && agentIds.every((agentId) => inspectable.has(agentId)),
      commentLimit,
      tenantId: stringValue(req.user.tenantId),
      ...(limit != null && { limit }),
      range: insightsRange(req.query.range),
      fromTimestamp: stringValue(req.query.fromTimestamp),
      toTimestamp: stringValue(req.query.toTimestamp),
      timeZone: timeZoneValue(req.query.timeZone),
    },
  };
}

export function createInsightsAccessHandler({
  resolveAccess,
}: Pick<InsightsHandlerDeps, 'resolveAccess'>) {
  return async (req: ServerRequest, res: Response): Promise<void> => {
    try {
      if (!req.user) {
        res.status(401).json(refusals[401]);
        return;
      }
      const { enabled, scopes } = await resolveAccess(req.user, accessOptions(req));
      if (!enabled) {
        res.status(404).json(refusals[404]);
        return;
      }
      if (scopes.length === 0) {
        res.status(403).json(refusals[403]);
        return;
      }
      res.json({ access: true, scopes });
    } catch (error) {
      logger.error('[Insights] Failed to load access status', getSafeErrorMetadata(error));
      res.status(500).json({ message: 'Failed to load insights access' });
    }
  };
}

export function createInsightsHandler({
  resolveAccess,
  getInsights,
}: Pick<InsightsHandlerDeps, 'resolveAccess' | 'getInsights'>) {
  return async (req: ServerRequest, res: Response): Promise<void> => {
    try {
      const request = await readRequest(req, resolveAccess);
      if (request.status !== 200) {
        res.status(request.status).json(refusals[request.status]);
        return;
      }
      if (request.selectionRequired) {
        const selection: TInsightsSelectionResponse = {
          selectionRequired: true,
          agents: request.options.agents,
        };
        res.json(selection);
        return;
      }
      res.json(await getInsights(request.options));
    } catch (error) {
      logger.error('[Insights] Failed to load dashboard', getSafeErrorMetadata(error));
      res.status(500).json({ message: 'Failed to load insights' });
    }
  };
}

export function createInsightsConversationsHandler({
  resolveAccess,
  getInsightsConversations,
}: Pick<InsightsHandlerDeps, 'resolveAccess' | 'getInsightsConversations'>) {
  return async (req: ServerRequest, res: Response): Promise<void> => {
    try {
      const request = await readRequest(req, resolveAccess);
      if (request.status !== 200) {
        res.status(request.status).json(refusals[request.status]);
        return;
      }
      if (!request.options.details) {
        res.status(403).json(refusals[403]);
        return;
      }
      const requestedSearch = stringValue(req.query.search)?.slice(0, INSIGHTS_SEARCH_MAX_LENGTH);
      res.json(
        await getInsightsConversations({
          ...request.options,
          page: positiveInteger(req.query.page, 1),
          pageSize: Math.min(50, Math.max(5, positiveInteger(req.query.pageSize, 10))),
          search:
            requestedSearch && requestedSearch.length >= INSIGHTS_SEARCH_MIN_LENGTH
              ? requestedSearch
              : undefined,
        }),
      );
    } catch (error) {
      logger.error('[Insights] Failed to load conversations', getSafeErrorMetadata(error));
      res.status(500).json({ message: 'Failed to load insights conversations' });
    }
  };
}
