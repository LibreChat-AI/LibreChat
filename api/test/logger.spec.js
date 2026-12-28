const winston = require('winston');
const { logger: configLogger } = require('~/config');

describe('Legacy API Jest logger mock', () => {
  const originalVerbose = process.env.TEST_VERBOSE_LOGS;

  afterEach(() => {
    if (originalVerbose === undefined) {
      delete process.env.TEST_VERBOSE_LOGS;
    } else {
      process.env.TEST_VERBOSE_LOGS = originalVerbose;
    }
    jest.restoreAllMocks();
  });

  test('stays silent by default while recording mock calls', () => {
    delete process.env.TEST_VERBOSE_LOGS;
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const winstonLogger = winston.createLogger();

    configLogger.error('silent config message');
    winstonLogger.error('silent winston message');

    expect(configLogger.error).toHaveBeenCalledWith('silent config message');
    expect(winstonLogger.error).toHaveBeenCalledWith('silent winston message');
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test('forwards logger output to console when TEST_VERBOSE_LOGS=true', () => {
    process.env.TEST_VERBOSE_LOGS = 'true';
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const winstonLogger = winston.createLogger();

    configLogger.error('verbose config message');
    winstonLogger.error('verbose winston message');
    winstonLogger.write('verbose stream message');

    expect(configLogger.error).toHaveBeenCalledWith('verbose config message');
    expect(winstonLogger.error).toHaveBeenCalledWith('verbose winston message');
    expect(errorSpy).toHaveBeenCalledWith('verbose config message');
    expect(errorSpy).toHaveBeenCalledWith('verbose winston message');
    expect(logSpy).toHaveBeenCalledWith('verbose stream message');
  });
});
