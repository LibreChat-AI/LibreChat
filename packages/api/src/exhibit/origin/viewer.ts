import {
  SystemRoles,
  Permissions,
  PermissionTypes,
  EXHIBITS_CONFIG_KEY,
} from 'librechat-data-provider';
import type { AllMethods, AppConfig, IUser } from '@librechat/data-schemas';
import type { TokenRetirementSignals } from '~/auth/twoFactor';
import type { GetAppConfigOptions } from '~/app/service';
import type { CheckArtifactAccess } from '../access';
import type { Reader } from './token';
import { isTwoFactorEnrollmentRequired } from '~/auth/twoFactor';
import { resolveStrictAppConfig } from '~/app/service';
import { checkAccess } from '~/middleware/access';

/** The deletion mark is left out of a user unless it is asked for. */
const FIELDS =
  'role provider tenantId idOnTheSource twoFactorEnabled twoFactorEnrolledAt credentialsChangedAt +agentTriggerDeletionStartedAt';

/**
 * When the password or the second factor of a person last changed, or 0. Both end the sessions
 * from before (`isTokenRetired`), and so the addresses. An address is the same for an hour, so
 * it carries this and not the time it was made.
 */
export const credentialsOf = ({
  credentialsChangedAt,
  twoFactorEnrolledAt,
}: TokenRetirementSignals): number =>
  Math.max(
    ...[credentialsChangedAt, twoFactorEnrolledAt].map((at) => new Date(at ?? 0).getTime() || 0),
  );

export interface ViewerDeps {
  db: Pick<AllMethods, 'getUserById' | 'getRoleByName'>;
  check: CheckArtifactAccess;
  /** The check that sign-in uses. It knows the account only, not the network address. */
  isBanned: (userId: string) => Promise<boolean>;
  getAppConfig: (options: GetAppConfigOptions) => Promise<AppConfig | undefined>;
}

export interface ViewerAccess {
  /** The person an address was made for, if a session from that time would still be accepted. */
  load: (reader: Reader) => Promise<IUser | null>;
  /** The configuration for this person. A lookup that fails throws. */
  settingsOf: (viewer: IUser) => Promise<AppConfig | undefined>;
  /** The same conditions as for `GET /api/artifacts/:id`. A lookup that fails throws. */
  mayRead: (viewer: IUser, id: string) => Promise<boolean>;
}

/**
 * Asks again whether someone may read an artifact, at the moment its address is used. That
 * request has no session, so the person comes from the address.
 */
export function createViewerAccess({
  db,
  check,
  isBanned,
  getAppConfig,
}: ViewerDeps): ViewerAccess {
  const userOf = (viewer: IUser) => ({
    id: viewer._id.toString(),
    role: viewer.role ?? SystemRoles.USER,
    tenantId: viewer.tenantId,
    idOnTheSource: viewer.idOnTheSource ?? null,
  });
  const settingsOf = (viewer: IUser): Promise<AppConfig | undefined> =>
    resolveStrictAppConfig(getAppConfig, userOf(viewer));

  return {
    settingsOf,
    async load({ userId, credentials, tenantId }) {
      const [viewer, banned] = await Promise.all([
        db.getUserById(userId, FIELDS),
        isBanned(userId),
      ]);
      if (
        banned ||
        !viewer ||
        viewer.agentTriggerDeletionStartedAt != null ||
        credentialsOf(viewer) !== credentials ||
        isTwoFactorEnrollmentRequired(viewer)
      ) {
        return null;
      }
      viewer.role ||= SystemRoles.USER;
      return (viewer.tenantId ?? undefined) === tenantId ? viewer : null;
    },
    async mayRead(viewer, id) {
      const [config, mayUse, access] = await Promise.all([
        settingsOf(viewer),
        checkAccess({
          user: viewer,
          permissionType: PermissionTypes.ARTIFACTS,
          permissions: [Permissions.USE],
          getRoleByName: db.getRoleByName,
        }),
        check(userOf(viewer), id, 'content'),
      ]);
      return config?.[EXHIBITS_CONFIG_KEY]?.enabled === true && mayUse && access.ok;
    },
  };
}

/**
 * Keeps what was found for `maxAge` milliseconds, counted from before it was looked up, so that
 * the many requests of one page share one lookup. "Nothing" and failures are not kept.
 */
export function createRecent<T>({ maxAge, maxCount }: { maxAge: number; maxCount: number }) {
  const entries = new Map<string, { since: number; value: Promise<T | null> }>();
  return (key: string, find: () => Promise<T | null>): Promise<T | null> => {
    const since = Date.now();
    const known = entries.get(key);
    if (known && since - known.since < maxAge) {
      return known.value;
    }
    const entry = { since, value: find() };
    /** Deleted first, so that the order of the map is the age of its entries. */
    entries.delete(key);
    entries.set(key, entry);
    const [oldest] = entries.keys();
    if (entries.size > maxCount) {
      entries.delete(oldest);
    }
    const forget = (): void => {
      if (entries.get(key) === entry) {
        entries.delete(key);
      }
    };
    entry.value.then((value) => value === null && forget(), forget);
    return entry.value;
  };
}
