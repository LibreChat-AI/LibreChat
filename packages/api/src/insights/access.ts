import { SystemCapabilities } from '@librechat/data-schemas';
import { PermissionBits, PrincipalType, ResourceType, SystemRoles } from 'librechat-data-provider';
import type { InsightsScope, TInsightsAgent } from 'librechat-data-provider';
import type { Types } from 'mongoose';

type Principal = { principalType: PrincipalType; principalId?: string | Types.ObjectId };
type AgentRecord = {
  _id: Types.ObjectId;
  id: string;
  name?: string;
  tenantId?: string;
  avatar?: string | { filepath?: string } | null;
};

export type InsightsAccessUser = {
  id: string;
  role?: string;
  tenantId?: string;
  idOnTheSource?: string | null;
};

/** What a viewer may read: the scopes, most inclusive first, and the agents they can filter by. */
export type InsightsAccess = {
  /** False when Insights is off for this viewer altogether, rather than on without a grant. */
  enabled: boolean;
  scopes: InsightsScope[];
  agents: TInsightsAgent[];
};

export type InsightsAgentAccessDeps = {
  /** Whether Insights is on for everyone with agent access (`ENABLE_INSIGHTS`). Administrators
   *  read it either way. */
  isInsightsEnabled: () => boolean;
  getAgents: (
    filter: Record<string, unknown>,
    select?: string | Record<string, number>,
  ) => Promise<AgentRecord[]>;
  getUserPrincipals: (input: {
    userId: string;
    role?: string | null;
    idOnTheSource?: string | null;
  }) => Promise<Principal[]>;
  hasCapabilityForPrincipals: (input: {
    principals: Principal[];
    capability: typeof SystemCapabilities.READ_INSIGHTS;
    tenantId?: string;
  }) => Promise<boolean>;
  findAccessibleResources: (
    principals: Principal[],
    resourceType: ResourceType,
    requiredBits: number,
    resourceIds: Types.ObjectId[],
  ) => Promise<Types.ObjectId[]>;
};

const avatarUrl = ({ avatar }: AgentRecord): string | undefined => {
  const url = typeof avatar === 'string' ? avatar : avatar?.filepath;
  return url ? url : undefined;
};

const toChoice = (agent: AgentRecord): TInsightsAgent => ({
  id: agent.id,
  name: agent.name?.trim() || agent.id,
  avatar: avatarUrl(agent),
});

const sortChoices = (agents: AgentRecord[]): TInsightsAgent[] =>
  agents.map(toChoice).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

const disabled: InsightsAccess = { enabled: false, scopes: [], agents: [] };
const none: InsightsAccess = { enabled: true, scopes: [], agents: [] };

export type InsightsAccessOptions = {
  /** `interface.insights`: whether administrators read Insights without `ENABLE_INSIGHTS`. */
  adminDefault?: boolean;
};

export function hasAdminInsights(
  role: string | undefined,
  adminDefault: boolean,
  enabled: boolean,
): boolean {
  return role === SystemRoles.ADMIN && (adminDefault || enabled);
}

export function createInsightsAccessResolver(deps: InsightsAgentAccessDeps) {
  return async (
    user: InsightsAccessUser,
    { adminDefault = true }: InsightsAccessOptions = {},
  ): Promise<InsightsAccess> => {
    const tenantFilter = user.tenantId
      ? { tenantId: user.tenantId }
      : { tenantId: { $exists: false } };
    const enabled = deps.isInsightsEnabled();

    if (hasAdminInsights(user.role, adminDefault, enabled)) {
      const agents = await deps.getAgents(tenantFilter, '_id id name tenantId avatar');
      return { enabled: true, scopes: ['all', 'agents'], agents: sortChoices(agents) };
    }
    if (!enabled) {
      return disabled;
    }

    const agentsPromise = deps.getAgents(tenantFilter, '_id id name tenantId avatar');
    const principals = await deps.getUserPrincipals({
      userId: user.id,
      role: user.role,
      idOnTheSource: user.idOnTheSource,
    });
    const [agents, hasGlobalAccess] = await Promise.all([
      agentsPromise,
      deps.hasCapabilityForPrincipals({
        principals,
        capability: SystemCapabilities.READ_INSIGHTS,
        tenantId: user.tenantId,
      }),
    ]);
    if (hasGlobalAccess) {
      return { enabled: true, scopes: ['all', 'agents'], agents: sortChoices(agents) };
    }
    if (agents.length === 0) {
      return none;
    }

    const privatePrincipals = principals.filter(
      (principal) => principal.principalType !== PrincipalType.PUBLIC,
    );
    const resourceIds = await deps.findAccessibleResources(
      privatePrincipals,
      ResourceType.AGENT,
      PermissionBits.VIEW | PermissionBits.VIEW_INSIGHTS,
      agents.map((agent) => agent._id),
    );
    const allowed = new Set(resourceIds.map((id) => id.toString()));
    const accessible = agents.filter((agent) => allowed.has(agent._id.toString()));
    return accessible.length > 0
      ? { enabled: true, scopes: ['agents'], agents: sortChoices(accessible) }
      : none;
  };
}
