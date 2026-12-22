import { timingSafeEqual } from 'node:crypto';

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

/** Accepts a code for the stored secret once: a match counts only if its step moves forward. */
export async function acceptTOTP(
  deps: { matchTOTPStep: MatchTOTPStep; consumeTOTPStep: ConsumeTOTPStep },
  input: { userId: string; storedSecret?: string; secret: string | null; token: string },
): Promise<boolean> {
  const step = await deps.matchTOTPStep(input.secret, input.token);
  if (step === null || !input.storedSecret) {
    return false;
  }
  return deps.consumeTOTPStep(input.userId, input.storedSecret, step);
}
