import { randomUUID } from 'node:crypto';
import { readArtifactRecordChange } from './records';

const id = randomUUID();
const revision = randomUUID();
const values = { shipment: 'A', shipped: true, count: 2 };
const add = { action: 'add', id, values };
const replace = { action: 'replace', id, revision, values };
const remove = { action: 'remove', id, revision };

describe('readArtifactRecordChange', () => {
  it.each([add, replace, remove])('preserves the proposed $action', (change) => {
    expect(readArtifactRecordChange(change)).toEqual(change);
  });

  it('accepts a full row that still fits a replacement in the frame', () => {
    const fields = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`key_${i}`, i]));
    const full = { ...replace, values: { ...fields, key_0: 'a'.repeat(2048) } };
    expect(readArtifactRecordChange(full)).toEqual(full);
    expect(readArtifactRecordChange({ ...add, values: { ...fields, extra: 1 } })).toBeUndefined();
  });

  it('refuses missing revisions, invalid ids and extra fields on a change', () => {
    for (const change of [
      { ...add, id: 'shipment' },
      { ...add, revision },
      { ...replace, revision: undefined },
      { ...remove, revision: 'first' },
      { ...remove, values },
      { ...replace, action: 'clear' },
    ]) {
      expect(readArtifactRecordChange(change)).toBeUndefined();
    }
  });

  it.each([
    '',
    '1st',
    'a.b',
    '$key',
    'id',
    'revision',
    'constructor',
    'prototype',
    '__proto__',
    'a'.repeat(65),
  ])('refuses a reserved or invalid field name %j', (name) => {
    expect(readArtifactRecordChange({ ...add, values: { ...values, [name]: 1 } })).toBeUndefined();
  });

  it('requires at least one field and only accepts short strings, booleans and finite numbers', () => {
    expect(readArtifactRecordChange({ ...add, values: {} })).toBeUndefined();
    for (const field of [null, undefined, [], {}, NaN, Infinity, 'a'.repeat(2049)]) {
      expect(readArtifactRecordChange({ ...add, values: { field } })).toBeUndefined();
    }
  });
});
