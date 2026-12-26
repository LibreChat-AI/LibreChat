import { codeBrowserSetupSchema } from 'librechat-data-provider';
import { runAsSystem, tenantStorage } from '@librechat/data-schemas';
import type { AppConfig, BrowserSetupSession, BrowserSetupUser } from '@librechat/data-schemas';
import type { GetAppConfigOptions } from '~/app/service';
import { resolveCodeWorkerEnrollmentLimit } from '../enrollment';
import { isTwoFactorEnrollmentRequired } from '~/auth/twoFactor';
import { getAppConfigOptionsFromUser } from '~/app/service';
import { getCodeApiTenantIdForUser } from '~/auth/codeapi';
import { findPairedControlPlane } from '../revocation';
import { warnOnce } from '~/endpoints/address';
import { normalizeInstance } from './instance';
import { isEnabled } from '~/utils/common';

export type SetupUser = BrowserSetupUser;
type Sessions = NonNullable<NonNullable<AppConfig['endpoints']>['agents']>['statefulCodeSessions'];
export type SetupPlane = NonNullable<NonNullable<Sessions>['environments']>[number];
type SetupSettings = NonNullable<
  NonNullable<NonNullable<Sessions>['principalWorkers']>['browserSetup']
>;
export type SetupConfig = SetupSettings & { instance: string };
export type ExistingSetupPolicy = {
  config: Pick<SetupConfig, 'instance' | 'retentionMs'>;
  planes: SetupPlane[];
  maxOwned: number;
  user?: SetupUser;
  tenantId?: string;
  codeTenantId?: string;
};
export type SetupPolicy = ExistingSetupPolicy & { config: SetupConfig };

export class SetupPolicyError extends Error {
  constructor(
    public readonly code: 'SETUP_UNAVAILABLE' | 'ACCOUNT_UNAVAILABLE' | 'POLICY_WITHDRAWN',
  ) {
    super(code);
  }
}
export interface SetupPolicyDependencies {
  /** The deployment's own public address, for a file that names none. Never a request header. */
  publicURL?: string;
  getAppConfig: (options: GetAppConfigOptions) => Promise<AppConfig>;
  getUser: (id: string) => Promise<SetupUser | null>;
  userIsBanned: (id: string) => Promise<boolean>;
  principalAuthEnabled: () => boolean;
  principalAuthReady: () => Promise<void> | void;
}
function sessions(config: AppConfig): Sessions {
  return config.endpoints?.agents?.statefulCodeSessions;
}
function planes(config: AppConfig, existing = false): SetupPlane[] {
  return (
    sessions(config)?.environments?.filter(
      (plane) =>
        plane.type === 'attached' &&
        plane.owner === 'deployment' &&
        plane.pairing?.tokenEnv != null &&
        (existing || plane.pairing.allowPrincipalWorkers === true),
    ) ?? []
  );
}

const DEFAULTS: SetupSettings = codeBrowserSetupSchema.parse({});

/** Whether the file lets people connect computers at all, whichever way they do it. */
function allowsComputers(config: AppConfig): boolean {
  return (
    planes(config).length > 0 &&
    resolveCodeWorkerEnrollmentLimit(sessions(config)?.principalWorkers) > 0
  );
}

function reportMissingAddress(publicURL: string | undefined): void {
  const cause = publicURL?.trim() ? 'is not an https:// address' : 'is not set';
  warnOnce(
    `[codeEnvironments] People cannot approve their computers in the browser: DOMAIN_CLIENT ${cause}. Set it to the address people open LibreChat at. To keep this off, set endpoints.agents.statefulCodeSessions.principalWorkers.browserSetup.enabled to false in librechat.yaml.`,
  );
}

/** Settings of browser setup. Without a block it is on, but only where people may connect computers. */
export function readSetupConfig(
  config: AppConfig,
  publicURL: string | undefined,
  requireEnabled = true,
): SetupConfig {
  const settings = sessions(config)?.principalWorkers?.browserSetup;
  const off = settings?.enabled === false;
  /** A finished setup can still be repeated after computers are switched off, as with a block. */
  const usable = requireEnabled ? !off : settings != null || planes(config, true).length > 0;
  if (!usable || (requireEnabled && settings == null && !allowsComputers(config))) {
    throw new SetupPolicyError('SETUP_UNAVAILABLE');
  }
  const instance = settings?.instance ?? normalizeInstance(publicURL ?? '');
  if (instance == null && !off && allowsComputers(config)) reportMissingAddress(publicURL);
  if (instance == null || normalizeInstance(instance) !== instance) {
    throw new SetupPolicyError('SETUP_UNAVAILABLE');
  }
  return { ...DEFAULTS, ...settings, instance };
}

export interface SetupOffer {
  config: SetupConfig;
  /** The control planes this person could connect one to. */
  planes: SetupPlane[];
}

/** What to offer this person in Settings, or undefined when they cannot approve a computer here. */
export function resolveSetupOffer(
  base: AppConfig,
  effective: AppConfig,
  publicURL: string | undefined,
): SetupOffer | undefined {
  if (sessions(effective)?.principalWorkers?.browserSetup?.enabled === false) return undefined;
  const allowed = new Set(planes(effective).map((plane) => plane.id));
  const offered = planes(base).filter((plane) => allowed.has(plane.id));
  if (offered.length === 0) return undefined;
  try {
    return { config: readSetupConfig(base, publicURL), planes: offered };
  } catch {
    /** The setup routes refuse the same configuration, so there is nothing to offer. */
    return undefined;
  }
}

/** Identity and authorization are reloaded independently of browser middleware. */
export function createSetupPolicy(deps: SetupPolicyDependencies): {
  deployment: (options?: { existing?: boolean; refresh?: boolean }) => Promise<SetupPolicy>;
  user: (id: string, expectedTenantId?: string) => Promise<SetupPolicy>;
  frozen: (
    session: BrowserSetupSession,
    options?: { completed?: boolean },
  ) => Promise<ExistingSetupPolicy>;
  hasPlane: (session: BrowserSetupSession) => Promise<boolean>;
} {
  async function deployment(
    options: { existing?: boolean; refresh?: boolean } = {},
  ): Promise<SetupPolicy> {
    if (!deps.principalAuthEnabled()) throw new SetupPolicyError('SETUP_UNAVAILABLE');
    const [base] = await Promise.all([
      deps.getAppConfig({
        baseOnly: true,
        failClosed: true,
        refresh: options.refresh ?? true,
      }),
      deps.principalAuthReady(),
    ]);
    const config = readSetupConfig(base, deps.publicURL, !options.existing);
    const maxOwned = resolveCodeWorkerEnrollmentLimit(sessions(base)?.principalWorkers);
    const authorized = planes(base, options.existing);
    if (!options.existing && (maxOwned === 0 || authorized.length === 0))
      throw new SetupPolicyError('SETUP_UNAVAILABLE');
    return { config, planes: authorized, maxOwned };
  }
  async function account(id: string, expectedTenantId?: string): Promise<SetupUser> {
    const [user, banned] = await Promise.all([
      runAsSystem(async () => deps.getUser(id)),
      deps.userIsBanned(id),
    ]);
    if (
      user == null ||
      user.id !== id ||
      user.agentTriggerDeletionStartedAt != null ||
      banned ||
      (user.expiresAt != null && user.expiresAt.getTime() <= Date.now()) ||
      isTwoFactorEnrollmentRequired(user) ||
      (user.provider === 'local' &&
        user.emailVerified !== true &&
        !isEnabled(process.env.ALLOW_UNVERIFIED_EMAIL_LOGIN)) ||
      (expectedTenantId != null && (user.tenantId ?? '') !== expectedTenantId)
    ) {
      throw new SetupPolicyError('ACCOUNT_UNAVAILABLE');
    }
    return user;
  }
  function assertTerms(config: AppConfig, user: SetupUser): void {
    if (
      config.interfaceConfig?.termsOfService?.modalAcceptance === true &&
      user.termsAccepted !== true
    ) {
      throw new SetupPolicyError('POLICY_WITHDRAWN');
    }
  }
  async function user(id: string, expectedTenantId?: string): Promise<SetupPolicy> {
    const owner = await account(id, expectedTenantId);
    return await tenantStorage.run({ tenantId: owner.tenantId, userId: id }, async () => {
      const [base, effective] = await Promise.all([
        deployment(),
        deps.getAppConfig({
          ...getAppConfigOptionsFromUser(owner),
          refresh: true,
          failClosed: true,
          skipRuntimeAugmentation: true,
        }),
      ]);
      assertTerms(effective, owner);
      const settings = sessions(effective)?.principalWorkers;
      const maxOwned = resolveCodeWorkerEnrollmentLimit({ maxPerUser: base.maxOwned }, settings);
      const allowed = new Set(planes(effective).map((plane) => plane.id));
      const authorized = base.planes.filter((plane) => allowed.has(plane.id));
      if (settings?.browserSetup?.enabled === false || maxOwned === 0 || authorized.length === 0)
        throw new SetupPolicyError('POLICY_WITHDRAWN');
      return {
        ...base,
        user: owner,
        maxOwned,
        planes: authorized,
        tenantId: owner.tenantId ?? '',
        codeTenantId: getCodeApiTenantIdForUser(owner),
      };
    });
  }
  async function existing(session: BrowserSetupSession): Promise<ExistingSetupPolicy> {
    const owner = await account(session.ownerId!, session.tenantId);
    if (!deps.principalAuthEnabled()) throw new SetupPolicyError('POLICY_WITHDRAWN');
    return await tenantStorage.run({ tenantId: owner.tenantId, userId: owner.id }, async () => {
      const [base, effective] = await Promise.all([
        deps.getAppConfig({ baseOnly: true, refresh: true, failClosed: true }),
        deps.getAppConfig({
          ...getAppConfigOptionsFromUser(owner),
          refresh: true,
          failClosed: true,
          skipRuntimeAugmentation: true,
        }),
        deps.principalAuthReady(),
      ]);
      assertTerms(effective, owner);
      const allowed = new Set(planes(effective, true).map((plane) => plane.id));
      const authorized = planes(base, true).filter((plane) => allowed.has(plane.id));
      const settings = sessions(base)?.principalWorkers?.browserSetup;
      // Enrollment toggles and capacity govern new trust, not an existing redeemed identity.
      return {
        config: {
          instance: settings?.instance ?? session.approval!.instance,
          retentionMs: settings?.retentionMs ?? 86_400_000,
        },
        planes: authorized,
        maxOwned: 0,
        user: owner,
        tenantId: owner.tenantId ?? '',
        codeTenantId: getCodeApiTenantIdForUser(owner),
      };
    });
  }
  async function frozen(
    session: BrowserSetupSession,
    options: { completed?: boolean } = {},
  ): Promise<ExistingSetupPolicy> {
    if (session.ownerId == null || session.approval == null)
      throw new SetupPolicyError('POLICY_WITHDRAWN');
    const resolved = options.completed
      ? await existing(session)
      : await user(session.ownerId, session.tenantId);
    const plane = resolved.planes.find(({ id }) => id === session.planeId);
    if (
      plane == null ||
      plane.baseURL.replace(/\/+$/, '') !== session.baseURL ||
      plane.pairing?.tokenEnv !== session.tokenEnv ||
      resolved.codeTenantId !== session.approval.binding.tenantId ||
      resolved.config.instance !== session.approval.instance
    )
      throw new SetupPolicyError('POLICY_WITHDRAWN');
    return resolved;
  }
  /** Whether librechat.yaml still has the control plane of an approved setup at its address. */
  async function hasPlane({ baseURL, planeId }: BrowserSetupSession): Promise<boolean> {
    if (baseURL == null || planeId == null) return false;
    const base = await deps.getAppConfig({ baseOnly: true, refresh: true, failClosed: true });
    return findPairedControlPlane(base, { baseURL, controlPlaneId: planeId }) != null;
  }
  return { deployment, user, frozen, hasPlane };
}
export type SetupPolicyReader = ReturnType<typeof createSetupPolicy>;
