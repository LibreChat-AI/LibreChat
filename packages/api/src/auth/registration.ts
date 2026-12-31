import { duplicateKeyFields } from '@librechat/data-schemas';
import { REGISTRATION_NOT_READY_CODE } from 'librechat-data-provider';
import type { AppConfig, BalanceConfig, NewUserData, UserRecord } from '@librechat/data-schemas';
import type { ZodIssue } from 'zod';
import { getSafeErrorMetadata } from '~/utils/errors';
import { withBootstrapRole } from './bootstrap';

type UserId = UserRecord['_id'];
type Input = { email: string; password: string; name?: string; username?: string };
type Result = {
  status: number;
  message: string;
  code?: string;
  userCreated?: true;
  /** Only where a confirmation mail is sent: whether it went out. The answer does not wait for it. */
  mail?: Promise<boolean>;
};
type Admission =
  | { ok: true; user: Pick<UserRecord, '_id' | 'emailVerified'> }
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

const MIN_ANSWER_MS = 1000;
const REFUSED = 403;

/** Answers no sooner than the minimum time, whatever came out. Only refusals by a rule do not wait. */
async function answer(work: () => Promise<Result>): Promise<Result> {
  const start = performance.now();
  const result = await work();
  const left = start + MIN_ANSWER_MS - performance.now();
  if (result.status !== REFUSED && left > 0) {
    await new Promise((resolve) => setTimeout(resolve, left));
  }
  return result;
}

/**
 * The deadline for the first account passed while others were being created, or while the lock's
 * indexes were still building.
 */
function isStartingUp(error: unknown): boolean {
  const { code, cause } = (error ?? {}) as { code?: unknown; cause?: { code?: unknown } };
  return code === 'USER_BOOTSTRAP_BUSY' || cause?.code === 'RESOURCE_LOCK_INDEXES_NOT_READY';
}

/** Another request stored this address since it was looked up. No other duplicate counts. */
function isEmailTaken(error: unknown): boolean {
  const fields = duplicateKeyFields(error);
  return fields?.length === 2 && fields[0] === 'email' && fields[1] === 'tenantId';
}

export function createLocalRegistration(
  deps: Dependencies,
): (input: unknown, additional?: Partial<NewUserData> | null) => Promise<Result> {
  /** Never rejects. The account stays when it fails: signing in offers to send the mail again. */
  const sendMail = async (user: Parameters<Dependencies['verifyEmail']>[0]): Promise<boolean> => {
    try {
      await deps.verifyEmail(user);
      return true;
    } catch (error) {
      deps.logger.error(
        `[registerUser] [User ID: ${user._id}] The verification email was not sent. Signing in offers to send it again`,
        getSafeErrorMetadata(error),
      );
      return false;
    }
  };

  const register = async (
    { email, password, name, username }: Input,
    additional?: Partial<NewUserData> | null,
  ): Promise<Result> => {
    const { provider, ...trusted } = additional ?? {};
    let id: UserId | undefined;
    try {
      const tenant = deps.tenant();
      const base = await deps.getPreAuthConfig();
      if (!deps.isAllowedDomain(email, base?.registration?.allowedDomains)) {
        deps.logger.error('[registerUser] [Registration not allowed]');
        return { status: REFUSED, message: deps.domainMessage };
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
            return { ok: false, result: { status: REFUSED, message: deps.domainMessage } };
          }
          const inUse = {
            ok: false as const,
            result: { status: 200, message: deps.verificationMessage },
          };
          if (existing) {
            deps.logger.info(`[registerUser] Email in use [User ID: ${existing._id}]`);
            return inUse;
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
          try {
            return {
              ok: true,
              user: await deps.create(user, config.balance, disableTTL),
            };
          } catch (error) {
            if (!isEmailTaken(error)) {
              throw error;
            }
            deps.logger.info('[registerUser] Email in use since a moment ago');
            return inUse;
          }
        },
      );
      if (!admission.ok) {
        return admission.result;
      }
      const { user } = admission;
      id = user._id;
      let mail: Promise<boolean> | undefined;
      if (deps.emailEnabled() && !user.emailVerified) {
        mail = sendMail({ _id: id, email, name });
      } else {
        await deps.markVerified(id);
      }

      // Keep email existence indistinguishable on the wire while letting the invite path
      // distinguish the user creation event.
      return {
        status: 200,
        message: deps.verificationMessage,
        userCreated: true,
        ...(mail && { mail }),
      };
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

  return async (input, additional) => {
    const parsed = deps.validate(input);
    if (!parsed.success) {
      const message = deps.formatIssues(parsed.error.issues);
      deps.logger.info('Route: register - Validation Error', {
        name: 'Validation error:',
        value: message,
      });
      return { status: 404, message };
    }

    return answer(() => register(parsed.data, additional));
  };
}
