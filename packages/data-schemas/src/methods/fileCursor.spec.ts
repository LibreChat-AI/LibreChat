import { Types } from 'mongoose';
import {
  buildCursorPredicate,
  decodeFileCursor,
  encodeFileCursor,
  InvalidFileCursorError,
} from './fileCursor';

const VALID_ID = '507f1f77bcf86cd799439011';

describe('fileCursor', () => {
  it('round-trips opaque base64url cursors for updatedAt, filename, bytes, and trashedAt', () => {
    const date = new Date('2026-09-15T12:34:56.789Z');

    for (const { sortBy, sortOrder, value } of [
      { sortBy: 'updatedAt', sortOrder: 'desc', value: date },
      { sortBy: 'filename', sortOrder: 'asc', value: 'Quarterly Report (2026).pdf' },
      { sortBy: 'bytes', sortOrder: 'desc', value: 4096 },
      { sortBy: 'trashedAt', sortOrder: 'desc', value: date },
      { sortBy: 'filename', sortOrder: 'asc', value: '文'.repeat(2048) },
      { sortBy: 'filename', sortOrder: 'desc', value: '\u0001'.repeat(2048) },
    ] as const) {
      const cursor = encodeFileCursor({ sortBy, sortOrder, value, id: VALID_ID });
      expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(decodeFileCursor(cursor, { sortBy, sortOrder })).toEqual({
        sortBy,
        sortOrder,
        value,
        id: VALID_ID,
      });
    }
  });

  it('supports null sort values for nullable file fields but rejects null for trashedAt', () => {
    const nullDateCursor = encodeFileCursor({
      sortBy: 'updatedAt',
      sortOrder: 'asc',
      value: null,
      id: VALID_ID,
    });
    expect(decodeFileCursor(nullDateCursor, { sortBy: 'updatedAt', sortOrder: 'asc' })).toEqual({
      sortBy: 'updatedAt',
      sortOrder: 'asc',
      value: null,
      id: VALID_ID,
    });

    const nullTrashCursor = encodeFileCursor({
      sortBy: 'trashedAt',
      sortOrder: 'desc',
      value: null,
      id: VALID_ID,
    });
    expect(() =>
      decodeFileCursor(nullTrashCursor, { sortBy: 'trashedAt', sortOrder: 'desc' }),
    ).toThrow(InvalidFileCursorError);
  });

  it('rejects sort-field or sort-order mismatches', () => {
    const cursor = encodeFileCursor({
      sortBy: 'updatedAt',
      sortOrder: 'desc',
      value: new Date(1000),
      id: VALID_ID,
    });

    expect(() => decodeFileCursor(cursor, { sortBy: 'updatedAt', sortOrder: 'asc' })).toThrow(
      InvalidFileCursorError,
    );
    expect(() => decodeFileCursor(cursor, { sortBy: 'bytes', sortOrder: 'desc' })).toThrow(
      InvalidFileCursorError,
    );
  });

  it('accepts legacy timestamp.objectId cursors only for descending Trash when enabled', () => {
    const legacy = `1700000000000.${VALID_ID}`;
    expect(
      decodeFileCursor(legacy, {
        sortBy: 'trashedAt',
        sortOrder: 'desc',
        allowLegacyTimestamp: true,
      }),
    ).toEqual({
      sortBy: 'trashedAt',
      sortOrder: 'desc',
      value: new Date(1700000000000),
      id: VALID_ID,
    });

    expect(() =>
      decodeFileCursor(legacy, {
        sortBy: 'trashedAt',
        sortOrder: 'asc',
        allowLegacyTimestamp: true,
      }),
    ).toThrow(InvalidFileCursorError);

    expect(() =>
      decodeFileCursor(legacy, {
        sortBy: 'updatedAt',
        sortOrder: 'desc',
        allowLegacyTimestamp: true,
      }),
    ).toThrow(InvalidFileCursorError);
  });

  it.each([
    '',
    'not-valid-json',
    'a'.repeat(20_001),
    'abc+def/ghi=',
    Buffer.from('[]').toString('base64url'),
    Buffer.from(JSON.stringify({ v: 2, s: 'bytes', o: 'desc', k: 10, id: VALID_ID })).toString(
      'base64url',
    ),
    Buffer.from(JSON.stringify({ v: 1, s: 'bytes', o: 'desc', k: '10', id: VALID_ID })).toString(
      'base64url',
    ),
    Buffer.from(JSON.stringify({ v: 1, s: 'bytes', o: 'desc', k: 10, id: 'short' })).toString(
      'base64url',
    ),
  ])('rejects malformed cursor %p', (bad) => {
    expect(() => decodeFileCursor(bad, { sortBy: 'bytes', sortOrder: 'desc' })).toThrow(
      InvalidFileCursorError,
    );
  });

  it('builds stable MongoDB keyset predicates for asc, desc, and null boundaries', () => {
    const oid = new Types.ObjectId(VALID_ID);
    const date = new Date(5000);

    expect(
      buildCursorPredicate({ sortBy: 'updatedAt', sortOrder: 'desc', value: date, id: VALID_ID }),
    ).toEqual({
      $or: [
        { updatedAt: { $lt: date } },
        { updatedAt: null },
        { updatedAt: date, _id: { $lt: oid } },
      ],
    });

    expect(
      buildCursorPredicate({ sortBy: 'updatedAt', sortOrder: 'desc', value: null, id: VALID_ID }),
    ).toEqual({
      updatedAt: null,
      _id: { $lt: oid },
    });

    expect(
      buildCursorPredicate({ sortBy: 'bytes', sortOrder: 'asc', value: null, id: VALID_ID }),
    ).toEqual({
      $or: [{ bytes: null, _id: { $gt: oid } }, { bytes: { $ne: null } }],
    });

    expect(
      buildCursorPredicate({ sortBy: 'bytes', sortOrder: 'asc', value: 42, id: VALID_ID }),
    ).toEqual({
      bytes: { $gte: 42 },
      $or: [{ bytes: { $gt: 42 } }, { _id: { $gt: oid } }],
    });

    expect(
      buildCursorPredicate(
        { sortBy: 'trashedAt', sortOrder: 'desc', value: date, id: VALID_ID },
        { nullableField: false },
      ),
    ).toEqual({
      trashedAt: { $lte: date },
      $or: [{ trashedAt: { $lt: date } }, { _id: { $lt: oid } }],
    });
  });
});
