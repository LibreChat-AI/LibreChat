import { SystemCapabilities } from '@librechat/data-schemas';
import {
  PermissionBits,
  PrincipalType,
  ResourceType,
  SystemRoles,
  hasPermissions,
  PermissionTypes,
  Permissions,
} from 'librechat-data-provider';
import type { InsightsScope, TInsightsAgent } from 'librechat-data-provider';
import type { AllMethods } from '@librechat/data-schemas';
import type { Types } from 'mongoose';
import type { CheckAccessParams } from '~/middleware/access';
import { checkAccess } from '~/middleware/access';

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
  /** Only the selected fixes report requests an editor destination. */
  canOpenAgent?: boolean;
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
    capability: typeof SystemCapabilities.READ_INSIGHTS | typeof SystemCapabilities.MANAGE_AGENTS;
    tenantId?: string;
  }) => Promise<boolean>;
  getRoleByName: CheckAccessParams['getRoleByName'];
  getAgentPermissionBits: AllMethods['getAgentPermissionBits'];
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
  editorFor?: string;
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
    { adminDefault = true, editorFor }: InsightsAccessOptions = {},
  ): Promise<InsightsAccess> => {
    const tenantFilter = user.tenantId
      ? { tenantId: user.tenantId }
      : { tenantId: { $exists: false } };
    const enabled = deps.isInsightsEnabled();

    const getPrincipals = () =>
      deps.getUserPrincipals({
        userId: user.id,
        role: user.role,
        idOnTheSource: user.idOnTheSource,
      });
    const result = async (
      agents: AgentRecord[],
      scopes: InsightsScope[],
      loaded?: Principal[],
    ): Promise<InsightsAccess> => {
      const access = { enabled: true, scopes, agents: sortChoices(agents) };
      const target = editorFor && agents.find(({ id }) => id === editorFor);
      if (!target) return access;

      // The workspace reads both the basic record and its expanded editor. The panel
      // only allows the manage-agents bypass for administrators.
      const principals = loaded ?? (await getPrincipals());
      const [use, bits, manage] = await Promise.all([
        checkAccess({
          user,
          permissionType: PermissionTypes.AGENTS,
          permissions: [Permissions.USE],
          getRoleByName: deps.getRoleByName,
        }),
        deps.getAgentPermissionBits(
          principals.map(({ principalType, principalId }) => ({
            principalType,
            principalId: principalId?.toString(),
          })),
          target._id.toString(),
        ),
        user.role === SystemRoles.ADMIN &&
          deps.hasCapabilityForPrincipals({
            principals,
            capability: SystemCapabilities.MANAGE_AGENTS,
            tenantId: user.tenantId,
          }),
      ]);
      const canOpenAgent =
        use && (manage || hasPermissions(bits, PermissionBits.VIEW | PermissionBits.EDIT));
      return { ...access, canOpenAgent };
    };

    if (hasAdminInsights(user.role, adminDefault, enabled)) {
      const agents = await deps.getAgents(tenantFilter, '_id id name tenantId avatar');
      return result(agents, ['all', 'agents']);
    }
    if (!enabled) {
      return disabled;
    }

    const agentsPromise = deps.getAgents(tenantFilter, '_id id name tenantId avatar');
    const principals = await getPrincipals();
    const [agents, hasGlobalAccess] = await Promise.all([
      agentsPromise,
      deps.hasCapabilityForPrincipals({
        principals,
        capability: SystemCapabilities.READ_INSIGHTS,
        tenantId: user.tenantId,
      }),
    ]);
    if (hasGlobalAccess) {
      return result(agents, ['all', 'agents'], principals);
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
    return accessible.length > 0 ? result(accessible, ['agents'], principals) : none;
  };
}
