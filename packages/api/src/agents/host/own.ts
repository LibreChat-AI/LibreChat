import { z } from 'zod';
import { AccessRoleIds, PrincipalType, ResourceType } from 'librechat-data-provider';
import type { AllMethods } from '@librechat/data-schemas';
import type { Router } from 'express';
import type { RunAnswers, RunAsker } from './question';
import type { RunOwnQuestion } from './context';
import { RunRefusal, runQuestion } from './question';
import { getRunSecrets } from './context';

/** Where the web process gives something a run made its owner. */
export const RUN_OWN_PATH = '/api/agents/host/own';

/** What a run makes for its user. */
type Made = ResourceType.AGENT | ResourceType.SKILL | ResourceType.ARTIFACT;
type OwnerRole = [ResourceType, AccessRoleIds];

/** Grant input accepted by `PermissionService.grantPermission`. */
export interface OwnerGrant {
  principalType: PrincipalType;
  principalId: string;
  resourceType: ResourceType;
  resourceId: string;
  accessRoleId: AccessRoleIds;
  grantedBy: string;
}
export type GrantPermission = (grant: OwnerGrant) => Promise<unknown>;

/** The roles that the author of each holds on it. */
const OWNER_ROLES: Record<Made, OwnerRole[]> = {
  [ResourceType.AGENT]: [
    [ResourceType.AGENT, AccessRoleIds.AGENT_OWNER],
    [ResourceType.REMOTE_AGENT, AccessRoleIds.REMOTE_AGENT_OWNER],
  ],
  [ResourceType.SKILL]: [[ResourceType.SKILL, AccessRoleIds.SKILL_OWNER]],
  [ResourceType.ARTIFACT]: [[ResourceType.ARTIFACT, AccessRoleIds.ARTIFACT_OWNER]],
};

const ownRequest = runQuestion.extend({
  type: z.enum([
    ResourceType.AGENT,
    ResourceType.SKILL,
    ResourceType.ARTIFACT,
    ResourceType.EVENT_CONNECTION,
  ]),
  id: z.string().regex(/^[0-9a-f]{24}$/i),
});

/** The run process's side, for one run. */
export const createRunOwn =
  (ask: RunAsker) =>
  async (question: RunOwnQuestion): Promise<void> =>
    void (await ask(RUN_OWN_PATH, question));

const grantRole = (
  grantPermission: GrantPermission,
  [resourceType, accessRoleId]: OwnerRole,
  resourceId: string,
  userId: string,
) =>
  grantPermission({
    principalType: PrincipalType.USER,
    principalId: userId,
    resourceType,
    resourceId,
    accessRoleId,
    grantedBy: userId,
  });

/** Makes someone the owner of what they have just made. A run has the web process do it. */
export async function grantOwner(
  grantPermission: GrantPermission,
  { type, id, userId }: { type: Made; id: string; userId: string },
): Promise<void> {
  const own = getRunSecrets()?.own;
  if (own) return own({ type, id });
  await Promise.all(OWNER_ROLES[type].map((role) => grantRole(grantPermission, role, id, userId)));
}

export interface RunOwnDependencies {
  db: Pick<
    AllMethods,
    'getAgent' | 'getSkillById' | 'getArtifactByObjectId' | 'findEntriesByResource'
  >;
  grantPermission: GrantPermission;
  /** Gives a connection that nobody owns the owner its own record names. */
  adopt: (connection: { resourceId: string }) => Promise<void>;
}

/**
 * The web side. The run names a thing and nothing else: its author is read here and has to be the
 * run's user, and nobody may have been given access to it yet.
 */
export function addRunOwnCall(
  router: Router,
  answer: RunAnswers,
  { db, grantPermission, adopt }: RunOwnDependencies,
): void {
  const authorOf: Record<Made, (id: string) => Promise<{ author?: unknown } | null>> = {
    [ResourceType.AGENT]: (id) => db.getAgent({ _id: id }),
    [ResourceType.SKILL]: (id) => db.getSkillById(id),
    [ResourceType.ARTIFACT]: (id) => db.getArtifactByObjectId(id),
  };
  router.post(
    '/own',
    answer(ownRequest, async ({ run }, { type, id }) => {
      if (type === ResourceType.EVENT_CONNECTION) {
        await adopt({ resourceId: id });
        return {};
      }
      const made = await authorOf[type](id);
      if (!made?.author || String(made.author) !== run.userId) {
        throw new RunRefusal('owner_not_allowed', run.runId);
      }
      await Promise.all(
        OWNER_ROLES[type].map(async (role) => {
          const entries = await db.findEntriesByResource(role[0], id);
          if (entries.length === 0) await grantRole(grantPermission, role, id, run.userId);
        }),
      );
      return {};
    }),
  );
}
