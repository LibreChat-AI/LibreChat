import { REGISTRATION_NOT_READY_CODE, SystemRoles } from 'librechat-data-provider';
import type { AppConfig, BalanceConfig, NewUserData, UserRecord } from '@librechat/data-schemas';
import type { ZodIssue } from 'zod';
import { getSafeErrorMetadata } from '~/utils/errors';
import { withBootstrapRole } from './bootstrap';

type UserId = UserRecord['_id'];
type Input = { email: string; password: string; name?: string; username?: string };
type Result = { status: number; message: string; code?: string; userCreated?: true };
type Admission =
  | { ok: true; user: Pick<UserRecord, '_id' | 'emailVerified'>; initialAdmin: boolean }
  | { ok: false; result: Result };

type Dependencies = {
  validate: (
    input: unknown,
  ) => { success: true; data: Input } | { success: false; error: { issues: ZodIssue[] } };
  formatIssues: (issues: ZodIssue[]) => string;
  tenant: () => string | null | undefined;
  getPreAuthConfig: () => Promise<AppConfig>;
  getRoleConfig: (role: string) => Promise<AppConfig>;
  isAllowedDomain: (email: string, domains?: string[] | null) => boolean;
  find: (email: string) => Promise<Pick<UserRecord, '_id'> | null>;
  count: () => Promise<number>;
  lock: Parameters<typeof withBootstrapRole>[0]['lock'];
  hash: (secret: string) => Promise<string>;
  disableTTL: () => boolean;
  create: (
    user: Omit<NewUserData, 'avatar'> & { avatar?: string | null },
    balance: BalanceConfig | undefined,
    disableTTL: boolean,
  ) => Promise<Pick<UserRecord, '_id' | 'emailVerified'>>;
  emailEnabled: () => boolean;
  verifyEmail: (user: { _id: UserId; email: string; name?: string }) => Promise<unknown>;
  markVerified: (id: UserId) => Promise<unknown>;
  remove: (id: UserId) => Promise<unknown>;
  logger: Pick<Console, 'error' | 'info' | 'warn'>;
  domainMessage: string;
  verificationMessage: string;
};

/** The deadline for the first account passed while the lock's indexes were still building. */
function isStartingUp(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause : undefined;
  return (cause as { code?: unknown } | undefined)?.code === 'RESOURCE_LOCK_INDEXES_NOT_READY';
}

export function createLocalRegistration(
  deps: Dependencies,
): (input: unknown, additional?: Partial<NewUserData> | null) => Promise<Result> {
  return async (input, additional = {}) => {
    const parsed = deps.validate(input);
    if (!parsed.success) {
      const message = deps.formatIssues(parsed.error.issues);
      deps.logger.info('Route: register - Validation Error', {
        name: 'Validation error:',
        value: message,
      });
      return { status: 404, message };
    }

    const { email, password, name, username } = parsed.data;
    const { provider, ...trusted } = additional ?? {};
    let id: UserId | undefined;
    try {
      const tenant = deps.tenant();
      const base = await deps.getPreAuthConfig();
      if (!deps.isAllowedDomain(email, base?.registration?.allowedDomains)) {
        deps.logger.error('[registerUser] [Registration not allowed]');
        return { status: 403, message: deps.domainMessage };
      }

      // Only unscoped local registration can provision the deployment's initial administrator.
      const [existing, count] = await Promise.all([deps.find(email), tenant ? null : deps.count()]);
      const admission = await withBootstrapRole<Admission>(
        {
          role: trusted.role,
          empty: count === 0,
          count: deps.count,
          lock: deps.lock,
          limits: base?.registration?.bootstrap,
        },
        async (role, fence) => {
          // Resolve role policy before the email-in-use response to preserve its privacy contract.
          const config = await deps.getRoleConfig(role);
          if (!deps.isAllowedDomain(email, config?.registration?.allowedDomains)) {
            deps.logger.error(
              `[registerUser] [Registration not allowed for a new ${role} account]`,
            );
            return { ok: false, result: { status: 403, message: deps.domainMessage } };
          }
          if (existing) {
            deps.logger.info(`[registerUser] Email in use [User ID: ${existing._id}]`);
            await new Promise((resolve) => setTimeout(resolve, 1000));
            return { ok: false, result: { status: 200, message: deps.verificationMessage } };
          }

          const user = {
            provider: provider ?? 'local',
            email,
            username,
            name,
            avatar: null,
            role,
            password: await deps.hash(password),
            ...trusted,
          };
          const disableTTL = deps.disableTTL();
          await fence?.();
          return {
            ok: true,
            user: await deps.create(user, config.balance, disableTTL),
            initialAdmin: fence != null && role === SystemRoles.ADMIN,
          };
        },
      );
      if (!admission.ok) {
        return admission.result;
      }
      const { user } = admission;
      id = user._id;
      if (deps.emailEnabled() && !user.emailVerified) {
        try {
          await deps.verifyEmail({ _id: id, email, name });
        } catch (error) {
          if (!admission.initialAdmin) {
            throw error;
          }
          /** Others may have joined as regular users since this account was created, and only an
           * empty deployment gets an administrator. Signing in offers to send the mail again. */
          deps.logger.error(
            `[registerUser] [User ID: ${id}] Kept the first administrator unverified: the verification email failed`,
            getSafeErrorMetadata(error),
          );
        }
      } else {
        await deps.markVerified(id);
      }

      // Keep email existence indistinguishable on the wire while letting the invite path
      // distinguish the user creation event.
      return { status: 200, message: deps.verificationMessage, userCreated: true };
    } catch (error) {
      deps.logger.error('[registerUser] Error in registering user:', getSafeErrorMetadata(error));
      if (id) {
        try {
          const result = await deps.remove(id);
          deps.logger.warn(
            `[registerUser] [User ID: ${id}] [Temporary User deleted: ${JSON.stringify(result)}]`,
          );
        } catch (cleanup) {
          deps.logger.error(
            `[registerUser] [User ID: ${id}] Failed to delete temporary user`,
            getSafeErrorMetadata(cleanup),
          );
        }
      }
      if (isStartingUp(error)) {
        return {
          status: 503,
          code: REGISTRATION_NOT_READY_CODE,
          message: 'The server is still starting up and needs a moment.',
        };
      }
      return { status: 500, message: 'Something went wrong' };
    }
  };
}
