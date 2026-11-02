import mongoose from 'mongoose';
import type { IndexDefinition, IndexOptions, Schema } from 'mongoose';
import { SUPERSEDED_INDEXES } from '../migrations/tenantIndexes';
import { createModels } from '../models';

/** An index that holds an entry for every document and answers simple-collation reads. */
const holdsEveryDocument = (options: IndexOptions) =>
  !options.sparse &&
  !options.hidden &&
  options.partialFilterExpression == null &&
  options.collation == null;

/** An index that only costs writes once another index serves its reads. */
const isPlain = (options: IndexOptions) =>
  !options.unique && options.expireAfterSeconds == null && holdsEveryDocument(options);

/** The B-tree direction of a key; text, 2dsphere, hashed and wildcard keys serve other reads. */
const direction = (value: unknown): 1 | -1 | undefined => {
  const dir = Number(value);
  return dir === 1 || dir === -1 ? dir : undefined;
};

/** The name MongoDB gives an index declared without one. */
const indexName = (keys: IndexDefinition) =>
  Object.entries(keys)
    .map(([field, dir]) => `${field}_${dir}`)
    .join('_');

/**
 * True when `field`, or any parent of it, is an array, which makes an index on it multikey. A
 * `Mixed` path declares no type, so an array stored under one goes unseen: `aclentries.principalId`
 * and `assistants.avatar` end covering indexes and hold only scalars and objects.
 */
const isArrayPath = (schema: Schema, field: string) =>
  field
    .split('.')
    .some((_, i, parts) => schema.path(parts.slice(0, i + 1).join('.'))?.instance === 'Array');

/**
 * True when `long` serves every read `short` does: `short`'s keys lead `long` in order, all in
 * the same or all in the opposite direction (a scan runs either way), every key of `long` is a
 * B-tree key, and no trailing key is multikey, which would repeat each document once per array
 * element in a scan over the prefix.
 */
function covers(schema: Schema, long: IndexDefinition, short: IndexDefinition): boolean {
  const shortKeys = Object.entries(short);
  const longKeys = Object.entries(long);
  const first = direction(shortKeys[0]?.[1]);
  const lead = direction(longKeys[0]?.[1]);
  if (first === undefined || lead === undefined || shortKeys.length > longKeys.length) {
    return false;
  }
  const sign = first * lead;
  return (
    longKeys.every(([, dir]) => direction(dir) !== undefined) &&
    shortKeys.every(([field, dir], i) => {
      const expected = direction(dir);
      return (
        expected !== undefined &&
        longKeys[i][0] === field &&
        direction(longKeys[i][1]) === expected * sign
      );
    }) &&
    !longKeys.slice(shortKeys.length).some(([field]) => isArrayPath(schema, field))
  );
}

/** A schema's declared indexes with their declaration order. */
const declare = (schema: Schema, collection: string, legacy: string[] = []) => ({
  schema,
  collection,
  legacy,
  entries: schema.indexes().map(([keys, options], at) => ({ keys, options, at })),
});

/** Every model's declared indexes, keyed by collection. */
const declaredIndexes = () =>
  Object.values(createModels(mongoose)).map(({ schema, collection }) =>
    declare(schema, collection.collectionName, SUPERSEDED_INDEXES[collection.collectionName]),
  );

/** The plain indexes another index on the same collection already serves. */
const findRedundant = (declared: ReturnType<typeof declare>[]) =>
  declared.flatMap(({ schema, collection, legacy, entries }) =>
    entries
      .filter(({ keys, options }) => isPlain(options) && !legacy.includes(indexName(keys)))
      .filter(({ keys, at }) =>
        entries.some(
          (other) =>
            other.at !== at &&
            holdsEveryDocument(other.options) &&
            covers(schema, other.keys, keys) &&
            /** Of two identical declarations, only the later one is redundant. */
            (Object.keys(other.keys).length > Object.keys(keys).length || other.at < at),
        ),
      )
      .map(({ keys }) => `${collection}: ${JSON.stringify(keys)}`),
  );

/**
 * A plain index whose keys lead another index that holds every document costs a write on each
 * insert and update for reads the wider index already serves; the wider keys make a scan over
 * the prefix alone touch more pages, which is the trade this test accepts. A field-level index
 * that shares its name with a legacy unique index stays: colliding with that index on startup
 * is what surfaces the tenant-index migration hint.
 */
describe('schema indexes', () => {
  it('flags a prefix a wider index serves, and keeps one it does not', () => {
    const schema = new mongoose.Schema({
      a: Number,
      b: Number,
      c: Number,
      d: Number,
      tags: [String],
    });
    schema.index({ a: 1 });
    schema.index({ a: -1, b: -1 });
    schema.index({ b: 1 });
    schema.index({ b: 1, a: 1 }, { unique: true });
    schema.index({ c: 1 });
    schema.index({ c: 1, tags: 1 });
    schema.index({ d: 1 });
    schema.index({ d: 1, a: 1 }, { partialFilterExpression: { a: { $exists: true } } });
    schema.index({ a: 1, c: 1 }, { sparse: true });
    expect(findRedundant([declare(schema, 'fixtures')])).toEqual([
      'fixtures: {"a":1}',
      'fixtures: {"b":1}',
    ]);
  });

  it('declares no plain index that another index already serves', () => {
    expect(findRedundant(declaredIndexes())).toEqual([]);
  });

  it('keeps the field-level indexes whose name a legacy unique index shares', () => {
    const tripwires = declaredIndexes().flatMap(({ collection, legacy, entries }) =>
      entries
        .filter(({ keys, options }) => isPlain(options) && legacy.includes(indexName(keys)))
        .map(({ keys }) => `${collection}.${indexName(keys)}`),
    );
    expect(tripwires.sort()).toEqual([
      'accessroles.accessRoleId_1',
      'agentcategories.value_1',
      'conversations.conversationId_1',
      'mcpservers.serverName_1',
      'messages.messageId_1',
      'presets.presetId_1',
      'roles.name_1',
      'users.email_1',
    ]);
  });
});
