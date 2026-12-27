import { ErrorTypes } from 'librechat-data-provider';
import type { DetachedLogSource } from './protectedLogs';
import {
  DETACHED_LOG,
  FINDING_LOG,
  projectLog,
  withProtectedTelemetryScope,
} from './protectedLogs';
import { tenantStorage } from './tenantContext';

const level = Symbol.for('level');
const splat = Symbol.for('splat');
const SECRET = 'ada.lovelace@example.org';
const WITHHELD = '[protected] Request error (details withheld)';

function project(record: object, operationalLogs?: DetachedLogSource): object | undefined {
  return tenantStorage.run({ requestId: 'req-1' }, () =>
    withProtectedTelemetryScope({ operationalLogs }, () => projectLog(record)),
  );
}

const line = (name: string, record: object = {}) => ({
  level: name,
  [level]: name,
  message: SECRET,
  ...record,
});

describe('projectLog', () => {
  it('leaves a record alone outside a protected scope', () => {
    const record = line('info');
    expect(projectLog(record)).toBe(record);
  });

  it.each(['warn', 'info', 'debug'])('drops an ordinary %s record of a protected chat', (name) => {
    expect(project(line(name))).toBeUndefined();
  });

  describe('content filter finding', () => {
    const fields = {
      action: 'audit',
      detectorId: 'pii-pattern',
      ruleId: 'org-token',
      label: 'organization token',
      source: 'message',
      field: 'text',
      provenance: 'user',
      occurrences: 2,
    };
    const finding = line('info', {
      ...fields,
      message: 'Audit-only finding',
      [FINDING_LOG]: true,
    });

    it.each([undefined, 'dispatch', 'schedule'] as const)(
      'keeps its fields and the request id in the scope %s',
      (source) => {
        expect(project({ ...finding, text: SECRET, [splat]: [{ text: SECRET }] }, source)).toEqual({
          ...fields,
          level: 'info',
          [level]: 'info',
          message: 'Audit-only finding',
          request_id: 'req-1',
          [DETACHED_LOG]: true,
        });
      },
    );

    it('drops a field that is not a name or a count', () => {
      expect(project({ ...finding, label: { text: SECRET } })).not.toHaveProperty('label');
    });

    it('does not take a record for a finding by its fields alone', () => {
      expect(project(line('info', fields))).toBeUndefined();
    });
  });

  describe('chat error', () => {
    const expected = (failure: object, facts = '') => ({
      ...failure,
      level: 'error',
      [level]: 'error',
      message: `${WITHHELD}${facts}`,
      request_id: 'req-1',
      [DETACHED_LOG]: true,
    });

    it.each([
      [{ status: 429 }, ' · status 429'],
      [{ code: 'ECONNREFUSED' }, ' · error ECONNREFUSED'],
      [{ code: 'UND_ERR_SOCKET', status: 502 }, ' · status 502 · error UND_ERR_SOCKET'],
      [{ code: ErrorTypes.NO_USER_KEY }, ' · error no_user_key'],
    ])('keeps %j from the record', (failure, facts) => {
      expect(project(line('error', { ...failure, stack: SECRET }))).toEqual(
        expected(failure, facts),
      );
    });

    it('reads them from the logged error', () => {
      const error = Object.assign(new Error(SECRET), { status: 400, code: 'ECONNRESET' });
      expect(project(line('error', { [splat]: [error] }))).toEqual(
        expected({ code: 'ECONNRESET', status: 400 }, ' · status 400 · error ECONNRESET'),
      );
    });

    it.each([
      [{ code: SECRET }],
      [{ code: 'E-SECRET' }],
      [{ code: 'invalid_value_ada' }],
      [{ status: SECRET }],
      [{ status: 4111 }],
      [{ status: 400.5 }],
    ])('withholds %j', (failure) => {
      expect(project(line('error', failure))).toEqual(expected({}));
    });
  });

  it('writes a fixed line for a worker', () => {
    expect(project(line('error', { status: 400, [splat]: [SECRET] }), 'dispatch')).toEqual({
      level: 'error',
      [level]: 'error',
      message: '[dispatch] Protected worker diagnostic (details withheld)',
      [DETACHED_LOG]: true,
    });
  });
});
