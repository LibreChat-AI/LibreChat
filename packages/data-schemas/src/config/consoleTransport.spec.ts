import type winston from 'winston';

type ConsoleTransport = winston.transport & { silent?: boolean };

/**
 * The console transport is built once at module load from the environment, so
 * each case re-imports the logger with the env it is describing.
 */
const loadConsoleTransport = async (
  env: Record<string, string | undefined>,
): Promise<ConsoleTransport> => {
  const previous: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    previous[key] = process.env[key];
    if (value === undefined) {
      delete process.env[key];
      continue;
    }
    process.env[key] = value;
  }

  try {
    jest.resetModules();
    const { default: logger } = await import('./winston');
    return logger.transports.find(
      (candidate) => candidate.constructor.name === 'Console',
    ) as ConsoleTransport;
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
        continue;
      }
      process.env[key] = value;
    }
  }
};

describe('console transport level', () => {
  const baseEnv = { LOG_TO_FILE: 'false', CONSOLE_JSON: undefined, DEBUG_CONSOLE: undefined };

  it('defaults to info when nothing is set', async () => {
    const transport = await loadConsoleTransport({ ...baseEnv, CONSOLE_LOG_LEVEL: undefined });
    expect(transport.level).toBe('info');
    expect(transport.silent).toBeFalsy();
  });

  it('honors an explicit level', async () => {
    const transport = await loadConsoleTransport({ ...baseEnv, CONSOLE_LOG_LEVEL: 'error' });
    expect(transport.level).toBe('error');
  });

  it('silences the transport without handing winston an invalid level', async () => {
    const transport = await loadConsoleTransport({ ...baseEnv, CONSOLE_LOG_LEVEL: 'silent' });
    expect(transport.silent).toBe(true);
    expect(transport.level).toBe('info');
  });

  it('still defaults to debug under DEBUG_CONSOLE', async () => {
    const transport = await loadConsoleTransport({
      ...baseEnv,
      DEBUG_CONSOLE: 'true',
      CONSOLE_LOG_LEVEL: undefined,
    });
    expect(transport.level).toBe('debug');
  });

  it('lets an explicit level win over DEBUG_CONSOLE', async () => {
    const transport = await loadConsoleTransport({
      ...baseEnv,
      DEBUG_CONSOLE: 'true',
      CONSOLE_LOG_LEVEL: 'error',
    });
    expect(transport.level).toBe('error');
  });

  it('can be silenced under DEBUG_CONSOLE too', async () => {
    const transport = await loadConsoleTransport({
      ...baseEnv,
      DEBUG_CONSOLE: 'true',
      CONSOLE_LOG_LEVEL: 'silent',
    });
    expect(transport.silent).toBe(true);
  });

  it('falls back to the default rather than muting on an unknown level', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const transport = await loadConsoleTransport({ ...baseEnv, CONSOLE_LOG_LEVEL: 'warning' });
      expect(transport.level).toBe('info');
      expect(transport.silent).toBeFalsy();
    } finally {
      warn.mockRestore();
    }
  });
});

const capture = async (json: string | undefined) => {
  const transport = await loadConsoleTransport({
    LOG_TO_FILE: 'false',
    DEBUG_CONSOLE: undefined,
    CONSOLE_JSON: json,
    CONSOLE_LOG_LEVEL: 'info',
  });
  const { default: logger } = await import('./winston');
  const lines: string[] = [];
  transport.log = (info: winston.Logform.TransformableInfo, next: () => void) => {
    lines.push(String(info[Symbol.for('message')]));
    next();
  };
  return { logger, lines };
};

it.each([undefined, 'true'])('prints a single log detail with CONSOLE_JSON=%s', async (json) => {
  const { logger, lines } = await capture(json);
  logger.error('S3:', 'Bad key sk-MADEUP0000MADEUPVALUE0000');
  logger.info('100%% remaining:', 0);
  expect(lines[0]).toContain('S3: Bad key sk-[REDACTED]');
  expect(lines[0]).not.toContain('"0":');
  expect(lines[0]).not.toContain('MADEUP');
  expect(lines[1]).toContain('100%% remaining: 0');
});

describe('console output of a protected request', () => {
  const secret = 'ada.lovelace@example.org';
  const print = async (
    json: string | undefined,
    write: (logger: winston.Logger, mark: symbol) => void,
  ) => {
    const { logger, lines } = await capture(json);
    const { FINDING_LOG, withProtectedTelemetryScope } = await import('./protectedLogs');
    const { tenantStorage } = await import('./tenantContext');
    tenantStorage.run({ requestId: 'req-1' }, () =>
      withProtectedTelemetryScope({}, () => write(logger, FINDING_LOG)),
    );
    return lines;
  };

  it.each([undefined, 'true'])(
    'shows the known code of an error with CONSOLE_JSON=%s',
    async (json) => {
      const error = Object.assign(new Error(secret), { code: 'ECONNREFUSED', status: 502 });
      const lines = await print(json, (logger) => {
        logger.info(secret);
        logger.error(`Failed for ${secret}`, error);
      });
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('status 502 · error ECONNREFUSED');
      expect(lines[0]).toContain('req-1');
      expect(lines[0]).not.toContain(secret);
    },
  );

  it.each([undefined, 'true'])('shows a filter finding with CONSOLE_JSON=%s', async (json) => {
    const finding = { ruleId: 'bearer_header', source: 'message', occurrences: 1 };
    const lines = await print(json, (logger, mark) => {
      logger.info(`Audit-only finding ${JSON.stringify(finding)}`, {
        ...finding,
        text: secret,
        [mark]: true,
      });
    });
    expect(lines).toHaveLength(1);
    for (const part of ['bearer_header', 'message', 'req-1']) expect(lines[0]).toContain(part);
    expect(lines[0]).not.toContain(secret);
  });
});
