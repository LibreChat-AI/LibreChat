import winston from 'winston';
import { Readable, Writable } from 'node:stream';
import {
  baseLogFormat,
  logger,
  redactMessage,
  withProtectedTelemetryScope,
} from '@librechat/data-schemas';
import { REDACTED, createRedactor, withRedactor } from '~/agents/credentials/redact';
import { cleanToolText, logToolFailure } from './log';

const SECRET = 'made-up/key+"42"=9876543210';

describe('tool log cleaning', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('cleans raw, encoded, base64, JSON-escaped, Buffer, and boundary-spanning secrets before truncation', () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const error = jest.spyOn(logger, 'error').mockImplementation(() => logger);
    const redact = createRedactor([SECRET]);

    withRedactor(redact, () => {
      // Double-JSON-escaped secret and base64 inside an object payload, plus URL beside sibling fields
      logToolFailure({
        tool: 'flux',
        message: 'Error in task',
        status: 200,
        detail: {
          type: 'https://x.io/errors/quota',
          reason: 'E42',
          title: 'Quota exceeded',
          nested: JSON.stringify({ key: SECRET }),
          base64: Buffer.from(SECRET).toString('base64'),
        },
      });

      // Buffer payload in AxiosError response.data + splat-like %s in provider text
      const axiosError = Object.assign(new Error('Request failed with status code 401'), {
        isAxiosError: true,
        response: {
          status: 401,
          data: Buffer.from(`100%s invalid ${encodeURIComponent(SECRET)}`),
        },
        config: { headers: { 'x-key': SECRET } },
      });
      logToolFailure({ tool: 'flux', message: 'Error while getting result', error: axiosError });

      // Azure RestError with details spanning truncation boundary
      const padded = `${'a'.repeat(1995)}${SECRET}${'b'.repeat(50)}`;
      const restError = Object.assign(new Error(`fallback ${SECRET}`), {
        name: 'RestError',
        statusCode: 403,
        details: { message: padded },
      });
      logToolFailure({
        tool: 'azure-ai-search',
        message: 'Azure AI Search request failed',
        error: restError,
      });

      // Stream response falls back to message; circular object does not throw
      const streamError = Object.assign(new Error(`stream failed ${SECRET}`), {
        response: { status: 502, data: new Readable({ read() {} }) },
      });
      logToolFailure({ level: 'warn', tool: 'flux', message: 'Poll failed', error: streamError });

      const cyclic: Record<string, unknown> = { note: `cycle ${SECRET}` };
      cyclic.self = cyclic;
      expect(cleanToolText(cyclic)).toContain(`cycle ${REDACTED}`);
      expect(cleanToolText(cyclic)).toContain('[Circular]');
    });

    const serialized = [...error.mock.calls, ...warn.mock.calls]
      .map((args) => JSON.stringify(args))
      .join('\n');
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain(encodeURIComponent(SECRET));
    expect(serialized).not.toContain(Buffer.from(SECRET).toString('base64'));
    expect(serialized).not.toContain(SECRET.slice(0, 12));

    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({
        tool: 'flux',
        status: 200,
        message: expect.stringContaining(
          `type: https://x.io/[redacted]; reason: E42; title: Quota exceeded; nested.key: ${REDACTED}`,
        ),
      }),
    );
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({
        tool: 'flux',
        status: 401,
        message: `[flux] Error while getting result (status 401): 100%s invalid ${REDACTED}`,
      }),
    );
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({
        tool: 'azure-ai-search',
        status: 403,
        message: expect.stringContaining(
          '[azure-ai-search] Azure AI Search request failed (status 403):',
        ),
      }),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        tool: 'flux',
        status: 502,
        message: `[flux] Poll failed (status 502): stream failed ${REDACTED}`,
      }),
    );
  });

  it('preserves provider error codes, sibling fields, and console visibility through real Winston formats', async () => {
    const jsonLines: string[] = [];
    const consoleLines: string[] = [];
    const jsonSink = new Writable({
      write(chunk, _encoding, callback) {
        jsonLines.push(chunk.toString().trim());
        callback();
      },
    });
    const consoleSink = new Writable({
      write(chunk, _encoding, callback) {
        consoleLines.push(chunk.toString().trim());
        callback();
      },
    });
    const jsonTransport = new winston.transports.Stream({
      level: 'warn',
      stream: jsonSink,
      format: winston.format.combine(baseLogFormat, winston.format.json()),
    });
    const consoleTransport = new winston.transports.Stream({
      level: 'warn',
      stream: consoleSink,
      format: winston.format.printf((info) => {
        const line = `${info.level}: ${info.message}`;
        return info.level.includes('error') ? redactMessage(line) : line;
      }),
    });
    logger.add(jsonTransport);
    logger.add(consoleTransport);
    try {
      const restError = Object.assign(new Error('Forbidden'), {
        name: 'RestError',
        statusCode: 403,
        details: {
          type: 'https://x.io/e',
          error: { code: 'content_policy_violation', message: `100%s rejected ${SECRET}` },
        },
      });
      logToolFailure({
        tool: 'azure-ai-search',
        message: 'Azure AI Search request failed',
        error: restError,
        secrets: [SECRET],
      });
      logToolFailure({
        level: 'warn',
        tool: 'gemini_image_gen',
        message: 'Safety block',
        detail: { reason: 'SAFETY_RATING', category: `HARM_${SECRET}` },
        secrets: [SECRET],
      });
      withProtectedTelemetryScope({}, () => {
        logToolFailure({
          tool: 'flux',
          message: 'Error while getting result',
          error: Object.assign(new Error(`hidden ${SECRET}`), { response: { status: 429 } }),
          secrets: [SECRET],
        });
      });
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      logger.remove(jsonTransport);
      logger.remove(consoleTransport);
    }

    expect(jsonLines).toHaveLength(3);
    const first = JSON.parse(jsonLines[0]) as Record<string, unknown>;
    expect(first.tool).toBe('azure-ai-search');
    expect(first.status).toBe(403);
    expect(first.message).toBe(
      `[azure-ai-search] Azure AI Search request failed (status 403): type: https://x.io/[redacted]; error.code: content_policy_violation; error.message: 100%s rejected ${REDACTED}`,
    );

    // Console format receives cleaned text for both error and warn, and preserves error.code
    expect(consoleLines[0]).toContain('error.code: content_policy_violation');
    expect(consoleLines[0]).toContain(`100%s rejected ${REDACTED}`);
    expect(consoleLines[1]).toContain(`category: HARM_${REDACTED}`);

    // Protected log scope keeps status and withholds detail
    const protectedRecord = JSON.parse(jsonLines[2]) as Record<string, unknown>;
    expect(protectedRecord.status).toBe(429);
    expect(protectedRecord.message).toContain('details withheld');
    expect([...jsonLines, ...consoleLines].join('\n')).not.toContain(SECRET);
  });
});
