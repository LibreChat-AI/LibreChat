import { logger } from '@librechat/data-schemas';
import { handleUncaughtErrors } from './uncaught';

const EVENTS = ['uncaughtException', 'unhandledRejection'];

function listeners(keepRunning = false) {
  const added: Record<string, (error: unknown) => void> = {};
  const on = jest.spyOn(process, 'on').mockImplementation((event, listener) => {
    added[String(event)] = listener;
    return process;
  });
  handleUncaughtErrors({ keepRunning });
  on.mockRestore();
  return added;
}

describe('handleUncaughtErrors', () => {
  let exit: jest.SpyInstance;

  beforeEach(() => {
    exit = jest.spyOn(process, 'exit').mockImplementation();
    jest.spyOn(logger, 'error').mockImplementation();
    jest.spyOn(logger, 'warn').mockImplementation();
  });

  afterEach(() => jest.restoreAllMocks());

  it('listens for both kinds', () => {
    expect(Object.keys(listeners())).toEqual(EVENTS);
  });

  it('ends the process on an error of unknown origin, unless told to go on', () => {
    listeners(true).uncaughtException(new Error('unknown'));
    expect(exit).not.toHaveBeenCalled();
    listeners().uncaughtException(new Error('unknown'));
    expect(exit).toHaveBeenCalledWith(1);
  });

  it.each(['The operation was aborted', 'fetch failed', 'GoogleGenerativeAI', 'OpenAIError'])(
    'goes on after "%s"',
    (message) => {
      listeners().uncaughtException(new Error(message));
      expect(exit).not.toHaveBeenCalled();
    },
  );

  it('goes on when the error comes from the agents package', () => {
    const error = new Error('broken');
    error.stack = 'at run (/app/node_modules/@librechat/agents/dist/index.js:1:1)';
    listeners().uncaughtException(error);
    expect(exit).not.toHaveBeenCalled();
  });

  it('logs a rejection as it is and goes on', () => {
    const reason = { code: 'ECONNRESET' };
    listeners().unhandledRejection(reason);
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), { reason });
    expect(exit).not.toHaveBeenCalled();
  });
});
