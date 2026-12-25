import { z } from 'zod';
import { logger } from '@librechat/data-schemas';
import { ViolationTypes } from 'librechat-data-provider';
import type { IUser, AppConfig } from '@librechat/data-schemas';
import type { Response, Router } from 'express';
import type { RunAnswers, RunAsker } from './question';
import type { RunViolationReport } from './context';
import { getSafeErrorMetadata } from '~/utils/errors';
import { getViolationUser } from '~/middleware/ban';
import { dropSessionCookies } from '~/oauth/csrf';
import { getRunViolationReport } from './context';
import { runQuestion } from './question';

/** Where the web process counts what a run's user did wrong, and bans them if it was too much. */
export const RUN_VIOLATION_PATH = '/api/agents/host/violation';

const detailsSchema = z.record(z.string(), z.unknown());
/** The other two are where bans and the log of all violations are kept. */
const violationType = z
  .enum(ViolationTypes)
  .refine((type) => type !== ViolationTypes.BAN && type !== ViolationTypes.GENERAL);
const violationRequest = runQuestion.extend({
  violation: z.object({
    type: violationType,
    details: detailsSchema,
    score: z.coerce.number().nonnegative(),
  }),
});
const countedSchema = z.object({ details: detailsSchema, signedOut: z.boolean() });

/** The run process's side, for one run. */
export const createRunViolationReport =
  (ask: RunAsker): RunViolationReport =>
  async (violation) =>
    countedSchema.parse(await ask(RUN_VIOLATION_PATH, { violation }));

/**
 * Has the web process count a violation, and tells `details` and the caller's cookies what came
 * of it. False where this process counts it itself. The run is refused in any case, so a failure
 * here is logged.
 */
async function reportRunViolation(
  res: Response,
  type: string,
  details: Record<string, unknown>,
  score: number | string,
): Promise<boolean> {
  const report = getRunViolationReport();
  if (!report) return false;
  try {
    const counted = await report({ type, details, score });
    Object.assign(details, counted.details);
    if (counted.signedOut) dropSessionCookies(res);
  } catch (error) {
    logger.error('[agent host] A violation was not counted', {
      violation: type,
      ...getSafeErrorMetadata(error),
    });
  }
  return true;
}

/** What counting a violation reads of a request, and does to its response. */
interface Offence {
  req: { user: IUser; ip?: string; config: Pick<AppConfig, 'violationLog'> };
  res: { headersSent: boolean; clearCookie: (name: string) => unknown };
}

type LogViolation = (
  req: Parameters<typeof getViolationUser>[0],
  res: Response,
  type: string,
  details: Record<string, unknown>,
  score?: number | string,
) => Promise<void>;

/**
 * Counts a violation where it belongs: a run in a process of its own has the web process count
 * it, and ban the user. Everything else goes to `count`.
 */
export function createViolationLogger(count: LogViolation): LogViolation {
  return async (req, res, type, details, score = 1) => {
    if (getViolationUser(req) && (await reportRunViolation(res, type, details, score))) return;
    await count(req, res, type, details, score);
  };
}

export interface RunViolationDependencies {
  getConfig: (user: IUser) => Promise<Pick<AppConfig, 'violationLog'>>;
  /** Adds what it found to `details`. */
  logViolation: (
    req: Offence['req'],
    res: Offence['res'],
    type: string,
    details: Record<string, unknown>,
    score: number,
  ) => Promise<void>;
}

/** The web side. The violation counts against the run's user, at the address they called from. */
export function addRunViolationCalls(
  router: Router,
  answer: RunAnswers,
  { getConfig, logViolation }: RunViolationDependencies,
): void {
  router.post(
    '/violation',
    answer(violationRequest, async ({ run, user }, { violation }) => {
      let signedOut = false;
      const res = { headersSent: false, clearCookie: () => (signedOut = true) };
      const req = { user, ip: run.ip, config: await getConfig(user) };
      /** How long a ban lasts is this process's to say. */
      const { duration: _duration, ...details } = violation.details;
      await logViolation(req, res, violation.type, details, violation.score);
      return { details, signedOut };
    }),
  );
}
