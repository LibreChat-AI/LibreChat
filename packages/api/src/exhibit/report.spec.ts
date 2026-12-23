import type { ArtifactReport } from '@librechat/data-schemas';
import { parseReport, withoutWords } from './report';

const report = {
  renderId: 'one',
  status: 'ok',
  errors: [{ message: 'a\u0000' }],
  failedRequests: [],
  violations: [],
};

describe('parseReport', () => {
  it('reads a no, and takes nothing else from it', () => {
    expect(parseReport({ renderId: 'ask', declined: true, status: 'ok' })).toEqual({
      ok: true,
      value: { renderId: 'ask', report: null },
    });
    const error = { ok: false, error: { code: 'invalid_request' } };
    expect(parseReport({ declined: true })).toEqual(error);
    expect(parseReport({ renderId: 'ask', declined: 'yes' })).toEqual(error);
  });

  it('cuts and cleans by itself, whatever was done before', () => {
    expect(parseReport({ ...report, user: 'another' })).toEqual({
      ok: true,
      value: {
        renderId: 'one',
        report: {
          status: 'errors',
          errors: [{ message: 'a' }],
          failedRequests: [],
          violations: [],
        },
      },
    });
  });

  it.each([
    ['nothing', undefined],
    ['no display', { ...report, renderId: undefined }],
    ['a display that is no name', { ...report, renderId: 'a b' }],
    ['a query in place of a name', { ...report, renderId: { $gt: '' } }],
    ['something that is no report', { renderId: 'one' }],
  ])('refuses %s', (_name, body) => {
    expect(parseReport(body)).toEqual({ ok: false, error: { code: 'invalid_request' } });
  });

  it('refuses more than 16 KiB, counted in bytes', () => {
    const body = (message: string) => ({ ...report, errors: [{ message }] });
    expect(parseReport(body('é'.repeat(8 * 1024)))).toEqual({
      ok: false,
      error: { code: 'report_too_large' },
    });
    expect(parseReport(body('a'.repeat(15 * 1024))).ok).toBe(true);
  });
});

describe('withoutWords', () => {
  const secret = 'balance-4711';

  it('leaves nothing of a live page that it could have worded itself', () => {
    const told: ArtifactReport = {
      status: 'errors',
      errors: [
        { message: secret, path: secret, line: 7 },
        { message: secret, path: 'app.js' },
      ],
      failedRequests: [
        { url: secret, reason: secret },
        { url: 'data.json', reason: secret },
      ],
      violations: [
        { directive: secret, url: secret },
        { directive: 'script-src-elem', url: 'inline' },
      ],
      signals: { textLength: 5, elements: 2, emptyCanvases: 0, overflows: false },
    };
    const found = withoutWords(told, [{ path: 'app.js' }, { path: 'data.json' }]);
    expect(JSON.stringify(found)).not.toContain(secret);
    const message = expect.any(String);
    expect(found).toEqual({
      status: 'errors',
      errors: [
        { message, line: 7 },
        { message, path: 'app.js' },
      ],
      failedRequests: [{ url: 'data.json', reason: 'failed' }],
      violations: [
        { directive: 'unknown', url: '' },
        { directive: 'script-src-elem', url: 'inline' },
      ],
      signals: told.signals,
    });
  });
});
