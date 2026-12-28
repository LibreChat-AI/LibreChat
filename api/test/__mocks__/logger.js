/**
 * Mirror `config/jest.setup.logging.cjs`: keep logs silent by default while
 * allowing `TEST_VERBOSE_LOGS=true` to forward calls to the console without
 * breaking Jest mock assertions.
 */
function mockLogMethod(level) {
  return jest.fn((...args) => {
    if (process.env.TEST_VERBOSE_LOGS === 'true') {
      (console[level] ?? console.log)(...args);
    }
  });
}

jest.mock('winston', () => {
  // Real `winston.format(fn)` returns a Format constructor whose instances
  // expose a `.transform(info, opts)` method that winston's pipeline calls.
  // The previous mock `(fn) => fn` collapsed this — `parsers.redactFormat()`
  // (called at @librechat/data-schemas dist module-load) ended up invoking
  // the inner transform fn with no `info` argument, throwing on `info.level`.
  // Returning a thunk that yields `{ transform: fn }` matches real winston's
  // shape just enough that module-load completes cleanly; the inner fn is
  // only ever invoked by winston's pipeline (never at load time).
  const mockFormatFunction = jest.fn((fn) => () => ({ transform: fn }));

  mockFormatFunction.colorize = jest.fn();
  mockFormatFunction.combine = jest.fn();
  mockFormatFunction.label = jest.fn();
  mockFormatFunction.timestamp = jest.fn();
  mockFormatFunction.printf = jest.fn();
  mockFormatFunction.errors = jest.fn();
  mockFormatFunction.splat = jest.fn();
  mockFormatFunction.json = jest.fn();
  return {
    format: mockFormatFunction,
    createLogger: jest.fn(() => ({
      info: mockLogMethod('info'),
      warn: mockLogMethod('warn'),
      debug: mockLogMethod('debug'),
      error: mockLogMethod('error'),
      write: mockLogMethod('log'),
    })),
    transports: {
      Console: jest.fn(),
      DailyRotateFile: jest.fn(),
      File: jest.fn(),
    },
    addColors: jest.fn(),
  };
});

jest.mock('winston-daily-rotate-file', () => {
  return jest.fn().mockImplementation(() => {
    return {
      level: 'error',
      filename: '../logs/error-%DATE%.log',
      datePattern: 'YYYY-MM-DD',
      zippedArchive: true,
      maxSize: '20m',
      maxFiles: '14d',
      format: 'format',
    };
  });
});

jest.mock('~/config', () => {
  return {
    logger: {
      info: mockLogMethod('info'),
      warn: mockLogMethod('warn'),
      debug: mockLogMethod('debug'),
      error: mockLogMethod('error'),
    },
  };
});
