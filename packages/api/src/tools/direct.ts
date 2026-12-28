import { Tools } from 'librechat-data-provider';
import type { AppConfig, IUser } from '@librechat/data-schemas';
import type { NextFunction, Request, Response } from 'express';
import { checkProgram } from '~/exhibit/live/approve';

/** The parts of a request to run a tool by hand that decide whether it may. */
interface DirectCall
  extends Request<{ toolId: string }, unknown, { lang?: unknown; code?: unknown }> {
  user?: IUser;
  config?: AppConfig;
}

/**
 * Holds the button that runs a program from an answer to the rules for tools. The person who
 * presses it answers a rule that asks. Needs the strictly loaded configuration of that person.
 */
export async function checkDirectCall(
  req: DirectCall,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const { user, config, params } = req;
  if (params.toolId !== Tools.execute_code) return next();
  if (!user || !config) return next(new Error('The rules for tools are not available'));
  const { lang, code } = req.body ?? {};
  const gone = new AbortController();
  const stop = () => gone.abort();
  res.once('close', stop);
  const { id, role, tenantId, idOnTheSource } = user;
  const caller = {
    user: { id, role: role ?? '', tenantId, idOnTheSource: idOnTheSource ?? null },
    config,
  };
  try {
    if ((await checkProgram(caller, { lang, code }, gone.signal)) !== 'deny') return next();
    res.status(403).json({
      code: 'tool_not_allowed',
      message: 'The rules of this server do not allow this program.',
    });
  } catch (error) {
    next(error);
  } finally {
    res.off('close', stop);
  }
}
