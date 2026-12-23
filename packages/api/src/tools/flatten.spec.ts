import type { SchemaNode } from './schemaKeywords';
import { flattenRootCombinators } from './flatten';

const text = { type: 'string' };

describe('flattenRootCombinators', () => {
  it.each(['oneOf', 'anyOf'])('requires only what every %s branch requires', (union) => {
    const branches = [
      { properties: { file: text, model: text }, required: ['file', 'model'] },
      { properties: { url: text, model: text }, required: ['url', 'model'] },
    ];

    expect(flattenRootCombinators({ type: 'object', [union]: branches })).toEqual({
      type: 'object',
      properties: { file: text, model: text, url: text },
      required: ['model'],
    });
  });

  it('adds up the required lists of allOf and of the root', () => {
    expect(
      flattenRootCombinators({
        type: 'object',
        description: 'Search',
        properties: { q: text },
        required: ['q'],
        allOf: [
          { properties: { page: { type: 'integer' } }, required: ['page'] },
          { properties: { size: { type: 'integer' } }, required: ['size', 'q'] },
        ],
      }),
    ).toEqual({
      type: 'object',
      description: 'Search',
      properties: { q: text, page: { type: 'integer' }, size: { type: 'integer' } },
      required: ['q', 'page', 'size'],
    });
  });

  it('keeps every definition of an argument the branches define differently', () => {
    expect(
      flattenRootCombinators({
        type: 'object',
        properties: { kind: { type: 'string', description: 'Kind' }, limit: { maximum: 50 } },
        oneOf: [
          { properties: { kind: { const: 'text' }, value: text, limit: { maximum: 10 } } },
          { properties: { kind: { const: 'count' }, value: { type: 'number' }, extra: false } },
          { properties: { kind: { const: 'none' }, value: text, extra: text } },
        ],
      }),
    ).toEqual({
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          description: 'Kind',
          anyOf: [{ const: 'text' }, { const: 'count' }, { const: 'none' }],
        },
        limit: { allOf: [{ maximum: 50 }, { maximum: 10 }] },
        value: { anyOf: [text, { type: 'number' }] },
        extra: text,
      },
    });
  });

  it('requires nothing extra when a branch is a presence rule, open, or not an object', () => {
    const properties = { id: text, name: text };
    const flat = { type: 'object', properties };

    expect(
      flattenRootCombinators({
        ...flat,
        anyOf: [{ required: ['id'] }, { required: ['name'] }],
      }),
    ).toEqual(flat);
    expect(flattenRootCombinators({ ...flat, anyOf: [{ required: ['id'] }, true] })).toEqual(flat);
    expect(
      flattenRootCombinators({ ...flat, oneOf: [{ required: ['id'] }, { type: 'null' }] }),
    ).toEqual({ ...flat, required: ['id'] });
  });

  it('refuses other arguments only when every branch does', () => {
    const closed = { properties: { a: text }, additionalProperties: false };

    expect(
      flattenRootCombinators({
        oneOf: [closed, { properties: { b: text }, additionalProperties: false }],
      }),
    ).toEqual({
      type: 'object',
      properties: { a: text, b: text },
      additionalProperties: false,
    });
    expect(
      flattenRootCombinators({ oneOf: [closed, { properties: { b: text } }] }),
    ).not.toHaveProperty('additionalProperties');
  });

  it('expands references and unions inside a branch', () => {
    const schema: SchemaNode = {
      type: 'object',
      anyOf: [{ $ref: '#/$defs/Byname' }, { properties: { id: text }, required: ['id'] }],
      $defs: {
        Byname: {
          allOf: [
            { properties: { name: text }, required: ['name'] },
            { oneOf: [{ properties: { city: text } }, { properties: { zip: text } }] },
          ],
        },
      },
    };

    expect(flattenRootCombinators(schema)).toEqual({
      type: 'object',
      properties: { name: text, city: text, zip: text, id: text },
    });
  });

  it('drops a root not or enum and offers an argument named __proto__', () => {
    const fields = JSON.parse('{"__proto__":{"type":"string"},"a":{"type":"string"}}');
    const result = flattenRootCombinators<SchemaNode>({
      type: 'object',
      oneOf: [{ properties: fields }, { properties: { b: text } }],
      not: { required: ['a', 'b'] },
      enum: [{ a: 'x' }],
    });

    expect(Object.keys(result)).toEqual(['type', 'properties']);
    expect(Object.keys(result.properties as SchemaNode)).toEqual(['__proto__', 'a', 'b']);
  });

  it('returns a schema without root combinators as the same object', () => {
    const schema = {
      type: 'object',
      properties: { value: { oneOf: [text, { type: 'number' }], not: { const: '' } } },
      required: ['value'],
      $defs: { Unused: text },
    };

    expect(flattenRootCombinators(schema)).toBe(schema);
  });
});
