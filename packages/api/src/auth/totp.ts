import { timingSafeEqual } from 'node:crypto';
import type { StoredTwoFactorAccount } from './twoFactor';

const STEP_MS = 30 * 1000;

/** The time step an authenticator code belongs to, or `null` when it does not match. */
export type MatchTOTPStep = (secret: string | null, token: string) => Promise<number | null>;

/** Resolves true only for the first use of a step later than the last one accepted. */
export type ConsumeTOTPStep = (
  userId: string,
  totpSecret: string,
  step: number,
) => Promise<boolean>;

/** Constant-time comparison; codes have a fixed, public length, so a mismatch returns early. */
function equalCodes(expected: string, candidate: unknown): boolean {
  if (typeof candidate !== 'string') {
    return false;
  }
  const expectedBuffer = Buffer.from(expected, 'utf8');
  const candidateBuffer = Buffer.from(candidate, 'utf8');
  return (
    expectedBuffer.length === candidateBuffer.length &&
    timingSafeEqual(expectedBuffer, candidateBuffer)
  );
}

/** Matches a code within one time step of the current time, without marking it as used. */
export function createTOTPStepMatcher(
  generate: (secret: string | null, time: number) => Promise<string>,
): MatchTOTPStep {
  return async (secret, token) => {
    const now = Date.now();
    for (let offset = -1; offset <= 1; offset++) {
      const time = now + offset * STEP_MS;
      if (equalCodes(await generate(secret, time), token)) {
        return Math.floor(time / STEP_MS);
      }
    }
    return null;
  };
}

interface TOTPStepDependencies {
  matchTOTPStep: MatchTOTPStep;
  consumeTOTPStep: ConsumeTOTPStep;
}

/** Accepts a code for the stored secret once: a match counts only if its step moves forward. */
export async function acceptTOTP(
  deps: TOTPStepDependencies,
  input: { userId: string; storedSecret?: string; secret: string | null; token: string },
): Promise<boolean> {
  const step = await deps.matchTOTPStep(input.secret, input.token);
  if (step === null || !input.storedSecret) {
    return false;
  }
  return deps.consumeTOTPStep(input.userId, input.storedSecret, step);
}

interface TwoFactorVerifierDependencies extends TOTPStepDependencies {
  getTOTPSecret: (storedSecret?: string | null) => Promise<string | null>;
  verifyBackupCode: (params: {
    user: StoredTwoFactorAccount;
    backupCode: string;
    persist?: boolean;
  }) => Promise<boolean>;
}

interface TwoFactorVerification {
  user: StoredTwoFactorAccount;
  token?: string;
  backupCode?: string;
  /** Whether a matching backup code is marked as used; an authenticator code always is. */
  persistBackupUse?: boolean;
}

export type TwoFactorVerificationResult =
  | { verified: true }
  | { verified: false; status: number; message?: string };

/** Verifies a request from a user with two-factor on, by authenticator code or backup code. */
export function createTwoFactorVerifier(
  deps: TwoFactorVerifierDependencies,
): (input: TwoFactorVerification) => Promise<TwoFactorVerificationResult> {
  return async ({ user, token, backupCode, persistBackupUse = true }) => {
    let verified: boolean;
    if (token) {
      const secret = await deps.getTOTPSecret(user.totpSecret);
      if (!secret) {
        return { verified: false, status: 400, message: '2FA secret is missing or corrupted' };
      }
      verified = await acceptTOTP(deps, {
        userId: String(user._id),
        storedSecret: user.totpSecret,
        secret,
        token,
      });
    } else if (backupCode) {
      verified = await deps.verifyBackupCode({ user, backupCode, persist: persistBackupUse });
    } else {
      return { verified: false, status: 400 };
    }
    return verified
      ? { verified: true }
      : { verified: false, status: 401, message: 'Invalid token or backup code' };
  };
}
