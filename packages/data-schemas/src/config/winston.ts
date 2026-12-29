import winston from 'winston';
import 'winston-daily-rotate-file';
import {
  redactFormat,
  redactMessage,
  redactLogString,
  debugTraverse,
  jsonTruncateFormat,
  stripHeavyErrorFields,
} from './parsers';
import { appendLogContext, attachRequestContext } from './requestLogContext';
import { getLogDirectory, logLevels, resolveConsoleLevel } from './utils';
import { DETACHED_LOG, projectLog } from './protectedLogs';

const { NODE_ENV, DEBUG_LOGGING, CONSOLE_JSON, DEBUG_CONSOLE, LOG_TO_FILE } = process.env;

const useConsoleJson = typeof CONSOLE_JSON === 'string' && CONSOLE_JSON.toLowerCase() === 'true';

const useDebugConsole = typeof DEBUG_CONSOLE === 'string' && DEBUG_CONSOLE.toLowerCase() === 'true';

const useDebugLogging = typeof DEBUG_LOGGING === 'string' && DEBUG_LOGGING.toLowerCase() === 'true';

const useFileLogging = typeof LOG_TO_FILE !== 'string' || LOG_TO_FILE.toLowerCase() !== 'false';

const requestContextFormat = winston.format((info) => {
  if (Object.getOwnPropertyDescriptor(info, DETACHED_LOG)?.value === true) return info;
  const withContext = attachRequestContext(info);
  if (typeof withContext.request_path === 'string') {
    withContext.request_path = redactLogString(withContext.request_path);
  }
  return withContext;
});

winston.addColors({
  info: 'green',
  warn: 'italic yellow',
  error: 'red',
  debug: 'blue',
});

const level = (): string => {
  const env = NODE_ENV || 'development';
  return env === 'development' ? 'debug' : 'warn';
};

export const baseLogFormat: winston.Logform.Format = winston.format.combine(
  redactFormat(),
  winston.format.timestamp({ format: () => new Date().toISOString() }),
  winston.format.errors({ stack: true }),
  stripHeavyErrorFields(),
  winston.format.splat(),
  requestContextFormat(),
);

const transports: winston.transport[] = [];

if (useFileLogging) {
  const logDir = getLogDirectory();

  transports.push(
    new winston.transports.DailyRotateFile({
      level: 'error',
      filename: `${logDir}/error-%DATE%.log`,
      datePattern: 'YYYY-MM-DD',
      zippedArchive: true,
      maxSize: '20m',
      maxFiles: '14d',
      format: winston.format.combine(baseLogFormat, winston.format.json()),
    }),
  );

  if (useDebugLogging) {
    transports.push(
      new winston.transports.DailyRotateFile({
        level: 'debug',
        filename: `${logDir}/debug-%DATE%.log`,
        datePattern: 'YYYY-MM-DD',
        zippedArchive: true,
        maxSize: '20m',
        maxFiles: '14d',
        format: winston.format.combine(baseLogFormat, debugTraverse),
      }),
    );
  }
}

const consoleFormat = winston.format.combine(
  redactFormat(),
  requestContextFormat(),
  winston.format.colorize({ all: true }),
  winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
  winston.format.printf((info) => {
    const message = `${info.timestamp} ${info.level}: ${info.message}`;
    const line = appendLogContext(message, info);
    return info.level.includes('error') ? redactMessage(line) : line;
  }),
);

/** `DEBUG_CONSOLE` still picks the debug *format* below; here it only moves the
 * default level, so an explicit `CONSOLE_LOG_LEVEL` stays in charge of verbosity. */
const { level: consoleLogLevel, silent: consoleSilent } = resolveConsoleLevel(
  useDebugConsole ? 'debug' : 'info',
);

// Add console transport
if (useDebugConsole) {
  transports.push(
    new winston.transports.Console({
      level: consoleLogLevel,
      silent: consoleSilent,
      format: useConsoleJson
        ? winston.format.combine(baseLogFormat, jsonTruncateFormat(), winston.format.json())
        : winston.format.combine(baseLogFormat, debugTraverse),
    }),
  );
} else if (useConsoleJson) {
  transports.push(
    new winston.transports.Console({
      level: consoleLogLevel,
      silent: consoleSilent,
      format: winston.format.combine(baseLogFormat, jsonTruncateFormat(), winston.format.json()),
    }),
  );
} else {
  transports.push(
    new winston.transports.Console({
      level: consoleLogLevel,
      silent: consoleSilent,
      format: consoleFormat,
    }),
  );
}

const splat = Symbol.for('splat');
/** Match logform's format tokens. Without one, splat() treats a string as
 * metadata and assigns a field per character. Join before transport redaction. */
const messageFormat = winston.format((info) => {
  const args = info[splat];
  if (!Array.isArray(args) || args.length !== 1) {
    return info;
  }
  const value = args[0];
  if (
    value === undefined ||
    (value !== null && typeof value === 'object') ||
    typeof value === 'function' ||
    typeof info.message !== 'string' ||
    /%[scdjifoO]/.test(info.message.replace(/%%/g, ''))
  ) {
    return info;
  }
  info.message += ` ${String(value)}`;
  delete info[splat];
  return info;
});

// Create logger
const logger: winston.Logger = winston.createLogger({
  level: level(),
  // Transports sanitize and serialize. Winston otherwise JSON-serializes raw
  // errors here, walking the shared HTTP agent graph before those guards run.
  format: messageFormat(),
  levels: logLevels,
  transports,
});

// Check at submission, before Winston can queue a raw record and drain it under another request.
const write = logger.write.bind(logger);
type WriteCallback = (error?: Error | null) => void;
logger.write = (
  record: object,
  encoding?: BufferEncoding | WriteCallback,
  callback?: WriteCallback,
) => {
  const projected = projectLog(record);
  if (projected != null) {
    return typeof encoding === 'string'
      ? write(projected, encoding, callback)
      : write(projected, encoding);
  }
  const done = typeof encoding === 'function' ? encoding : callback;
  if (done != null) {
    queueMicrotask(() => done(null));
  }
  return true;
};

export default logger;
