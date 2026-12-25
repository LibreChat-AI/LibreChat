import type { RecordAuditEntryInput } from '@librechat/data-schemas';
import { isAuditFailClosed, recordSystemAuditEntry } from './audit';

const input = { action: 'role.synced' } as unknown as RecordAuditEntryInput;

describe('recordSystemAuditEntry', () => {
  it('returns without waiting for the audit store', async () => {
    const record = jest.fn(() => new Promise<never>(() => undefined));

    await recordSystemAuditEntry(record, input, '[test]');

    expect(record).toHaveBeenCalledWith(input);
  });

  it('swallows a rejected or throwing write', async () => {
    await expect(
      recordSystemAuditEntry(jest.fn().mockRejectedValue(new Error('down')), input, '[test]'),
    ).resolves.toBeUndefined();
    await expect(
      recordSystemAuditEntry(
        jest.fn(() => {
          throw new Error('sync');
        }),
        input,
        '[test]',
      ),
    ).resolves.toBeUndefined();
  });
});

describe('isAuditFailClosed', () => {
  it.each([
    [undefined, true, false],
    ['', true, false],
    ['true', true, true],
    ['False', true, false],
    ['0', true, false],
    ['false', false, false],
  ] as const)('@scenario:audit-env preserves both route defaults for %p', (value, closed, open) => {
    const env = { AUDIT_LOG_FAIL_CLOSED: value };
    expect(isAuditFailClosed(env)).toBe(closed);
    expect(isAuditFailClosed(env, false)).toBe(open);
  });
});
