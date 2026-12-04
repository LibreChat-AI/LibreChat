import { Types } from 'mongoose';
import type { FileListSortBy, FileListSortOrder, TrashSortBy } from 'librechat-data-provider';

export type CursorSortField = FileListSortBy | TrashSortBy;

export const FILE_LIST_SORT_FIELDS: readonly FileListSortBy[] = ['updatedAt', 'filename', 'bytes'];
export const TRASH_SORT_FIELDS: readonly TrashSortBy[] = ['trashedAt'];
export const SORT_ORDERS: readonly FileListSortOrder[] = ['asc', 'desc'];

// Worst-case JSON escaping (\uXXXX, 6 bytes/char) for MAX_FILENAME_KEY_LENGTH plus base64url overhead.
const MAX_FILENAME_KEY_LENGTH = 2048;
const MAX_CURSOR_LENGTH = 20_000;
const OBJECT_ID_PATTERN = /^[0-9a-f]{24}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const LEGACY_TIMESTAMP_CURSOR = /^(\d{1,15})\.([0-9a-f]{24})$/;

export class InvalidFileCursorError extends Error {
  readonly code = 'INVALID_FILE_CURSOR';

  constructor(message = 'Invalid file cursor') {
    super(message);
    this.name = 'InvalidFileCursorError';
  }
}

export type DecodedFileCursor<S extends CursorSortField = CursorSortField> = {
  sortBy: S;
  sortOrder: FileListSortOrder;
  value: Date | string | number | null;
  id: string;
};

type RawCursorPayload = {
  v: 1;
  s: CursorSortField;
  o: FileListSortOrder;
  k: string | number | null;
  id: string;
};

export function encodeFileCursor<S extends CursorSortField>(input: {
  sortBy: S;
  sortOrder: FileListSortOrder;
  value: Date | string | number | null | undefined;
  id: string;
}): string {
  let key: string | number | null = null;
  if (input.value instanceof Date) {
    const time = input.value.getTime();
    key = Number.isSafeInteger(time) ? time : null;
  } else if (typeof input.value === 'number') {
    key = Number.isFinite(input.value) ? input.value : null;
  } else if (typeof input.value === 'string') {
    if (input.value.length > MAX_FILENAME_KEY_LENGTH) {
      throw new InvalidFileCursorError('Cursor sort key exceeds maximum length');
    }
    key = input.value;
  }

  const payload: RawCursorPayload = {
    v: 1,
    s: input.sortBy,
    o: input.sortOrder,
    k: key,
    id: input.id,
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodeFileCursor<S extends CursorSortField>(
  raw: string,
  expected: {
    sortBy: S;
    sortOrder: FileListSortOrder;
    allowLegacyTimestamp?: boolean;
  },
): DecodedFileCursor<S> {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_CURSOR_LENGTH) {
    throw new InvalidFileCursorError();
  }

  if (
    expected.allowLegacyTimestamp &&
    expected.sortBy === 'trashedAt' &&
    expected.sortOrder === 'desc'
  ) {
    const legacy = LEGACY_TIMESTAMP_CURSOR.exec(raw);
    if (legacy) {
      const time = Number(legacy[1]);
      const date = new Date(time);
      if (!Number.isSafeInteger(time) || Number.isNaN(date.getTime())) {
        throw new InvalidFileCursorError();
      }
      return {
        sortBy: expected.sortBy,
        sortOrder: expected.sortOrder,
        value: date,
        id: legacy[2],
      };
    }
  }

  if (!BASE64URL_PATTERN.test(raw)) {
    throw new InvalidFileCursorError();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw new InvalidFileCursorError();
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new InvalidFileCursorError();
  }

  const record = parsed as Record<string, unknown>;
  if (
    record.v !== 1 ||
    record.s !== expected.sortBy ||
    record.o !== expected.sortOrder ||
    typeof record.id !== 'string' ||
    !OBJECT_ID_PATTERN.test(record.id)
  ) {
    throw new InvalidFileCursorError();
  }

  const rawKey = record.k;
  let value: Date | string | number | null;
  if (rawKey === null) {
    if (expected.sortBy === 'trashedAt') {
      throw new InvalidFileCursorError();
    }
    value = null;
  } else if (expected.sortBy === 'updatedAt' || expected.sortBy === 'trashedAt') {
    if (typeof rawKey !== 'number' || !Number.isSafeInteger(rawKey)) {
      throw new InvalidFileCursorError();
    }
    const date = new Date(rawKey);
    if (Number.isNaN(date.getTime())) {
      throw new InvalidFileCursorError();
    }
    value = date;
  } else if (expected.sortBy === 'bytes') {
    if (typeof rawKey !== 'number' || !Number.isFinite(rawKey)) {
      throw new InvalidFileCursorError();
    }
    value = rawKey;
  } else if (expected.sortBy === 'filename') {
    if (typeof rawKey !== 'string' || rawKey.length > MAX_FILENAME_KEY_LENGTH) {
      throw new InvalidFileCursorError();
    }
    value = rawKey;
  } else {
    throw new InvalidFileCursorError();
  }

  return {
    sortBy: expected.sortBy,
    sortOrder: expected.sortOrder,
    value,
    id: record.id,
  };
}

export function buildCursorPredicate(
  cursor: DecodedFileCursor,
  options: { nullableField?: boolean; field?: string } = {},
): Record<string, unknown> {
  const oid = new Types.ObjectId(cursor.id);
  const { sortOrder, value } = cursor;
  const field = options.field ?? cursor.sortBy;
  const nullable = options.nullableField ?? cursor.sortBy !== 'trashedAt';

  if (sortOrder === 'desc') {
    if (value === null) {
      return { [field]: null, _id: { $lt: oid } };
    }
    if (!nullable) {
      return {
        [field]: { $lte: value },
        $or: [{ [field]: { $lt: value } }, { _id: { $lt: oid } }],
      };
    }
    return {
      $or: [{ [field]: { $lt: value } }, { [field]: null }, { [field]: value, _id: { $lt: oid } }],
    };
  }

  if (value === null) {
    return {
      $or: [{ [field]: null, _id: { $gt: oid } }, { [field]: { $ne: null } }],
    };
  }

  return {
    [field]: { $gte: value },
    $or: [{ [field]: { $gt: value } }, { _id: { $gt: oid } }],
  };
}
