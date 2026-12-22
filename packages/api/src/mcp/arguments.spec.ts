import { hasEmptyStringArg, omitEmptyOptionalToolArgs } from './arguments';

describe('hasEmptyStringArg', () => {
  it('detects top-level empty-string values only on plain objects', () => {
    expect(hasEmptyStringArg({ q: 'agenda', cursor: '' })).toBe(true);
    expect(hasEmptyStringArg({ q: 'agenda', limit: 0, flag: false, nested: { tag: '' } })).toBe(
      false,
    );
    expect(hasEmptyStringArg(undefined)).toBe(false);
    expect(hasEmptyStringArg(null)).toBe(false);
    expect(hasEmptyStringArg('')).toBe(false);
    expect(hasEmptyStringArg([''])).toBe(false);
  });
});

describe('omitEmptyOptionalToolArgs', () => {
  it('omits top-level empty-string optional args while keeping required, falsy non-string, and nested values', () => {
    const schema = {
      type: 'object',
      properties: {
        q: { type: 'string' },
        scope: { type: 'string' },
        cursor: { type: 'string' },
        limit: { type: 'integer' },
        enabled: { type: 'boolean' },
        note: { type: ['string', 'null'] },
        filters: { type: 'object', properties: { tag: { type: 'string' } } },
      },
      required: ['scope'],
    };

    const args = {
      q: 'agenda',
      scope: '',
      cursor: '',
      limit: 0,
      enabled: false,
      note: null,
      filters: { tag: '' },
    };

    expect(omitEmptyOptionalToolArgs(args, schema)).toEqual({
      q: 'agenda',
      scope: '',
      limit: 0,
      enabled: false,
      note: null,
      filters: { tag: '' },
    });
  });

  it('returns the original object reference when nothing is omitted', () => {
    const schema = {
      type: 'object',
      properties: {
        scope: { type: 'string' },
        cursor: { type: 'string' },
      },
      required: ['scope'],
    };

    const noEmpty = { scope: 'all', cursor: 'next' };
    expect(omitEmptyOptionalToolArgs(noEmpty, schema)).toBe(noEmpty);

    const onlyRequiredEmpty = { scope: '' };
    expect(omitEmptyOptionalToolArgs(onlyRequiredEmpty, schema)).toBe(onlyRequiredEmpty);
  });

  it('preserves arguments required by composed allOf, anyOf, and oneOf schemas', () => {
    const allOfSchema = {
      type: 'object',
      properties: {
        scope: { type: 'string' },
        cursor: { type: 'string' },
      },
      allOf: [{ required: ['scope'] }],
    };
    expect(omitEmptyOptionalToolArgs({ scope: '', cursor: '' }, allOfSchema)).toEqual({
      scope: '',
    });

    const anyOfSchema = {
      type: 'object',
      properties: {
        id: { type: 'string' },
        slug: { type: 'string' },
        cursor: { type: 'string' },
      },
      anyOf: [{ required: ['id'] }, { required: ['slug'] }],
    };
    expect(omitEmptyOptionalToolArgs({ id: '', cursor: '' }, anyOfSchema)).toEqual({ id: '' });

    const oneOfPropertySchema = {
      type: 'object',
      properties: {
        mode: { type: 'string' },
        cursor: { type: 'string' },
      },
      oneOf: [
        { properties: { mode: { minLength: 1 } } },
        { properties: { mode: { maxLength: 0 } } },
      ],
    };
    expect(omitEmptyOptionalToolArgs({ mode: '', cursor: '' }, oneOfPropertySchema)).toEqual({
      mode: '',
    });
  });

  it('preserves arguments referenced by conditional and dependent schemas', () => {
    const conditionalSchema = {
      type: 'object',
      properties: {
        mode: { type: 'string' },
        target: { type: 'string' },
        cursor: { type: 'string' },
      },
      if: { properties: { mode: { minLength: 1 } } },
      then: { required: ['target'] },
    };
    expect(
      omitEmptyOptionalToolArgs({ mode: '', target: '', cursor: '' }, conditionalSchema),
    ).toEqual({
      mode: '',
      target: '',
    });

    const dependentRequiredSchema = {
      type: 'object',
      properties: {
        a: { type: 'string' },
        b: { type: 'string' },
        cursor: { type: 'string' },
      },
      dependentRequired: { a: ['b'] },
    };
    expect(
      omitEmptyOptionalToolArgs({ a: 'set', b: '', cursor: '' }, dependentRequiredSchema),
    ).toEqual({
      a: 'set',
      b: '',
    });

    const dependenciesSchema = {
      type: 'object',
      properties: {
        a: { type: 'string' },
        b: { type: 'string' },
        c: { type: 'string' },
        cursor: { type: 'string' },
      },
      dependencies: {
        a: ['b'],
        c: { required: ['c'] },
      },
    };
    expect(
      omitEmptyOptionalToolArgs({ a: 'set', b: '', c: '', cursor: '' }, dependenciesSchema),
    ).toEqual({
      a: 'set',
      b: '',
      c: '',
    });

    const dependentSchemas = {
      type: 'object',
      properties: {
        a: { type: 'string' },
        b: { type: 'string' },
        cursor: { type: 'string' },
      },
      dependentSchemas: {
        a: { required: ['b'] },
      },
    };
    expect(omitEmptyOptionalToolArgs({ a: 'set', b: '', cursor: '' }, dependentSchemas)).toEqual({
      a: 'set',
      b: '',
    });

    const unevaluatedDependentSchema = {
      type: 'object',
      properties: {
        mode: { type: 'string' },
        cursor: { type: 'string' },
      },
      dependentSchemas: {
        mode: { properties: { value: { type: 'string' } } },
      },
      unevaluatedProperties: false,
    };
    expect(
      omitEmptyOptionalToolArgs({ mode: '', value: 'x', cursor: '' }, unevaluatedDependentSchema),
    ).toEqual({
      mode: '',
      value: 'x',
    });
  });

  it('preserves optional arguments whose schema explicitly allows an empty string', () => {
    const schema = {
      type: 'object',
      properties: {
        exact: { const: '' },
        choice: { type: 'string', enum: ['', 'asc', 'desc'] },
        union: { anyOf: [{ const: '' }, { type: 'string', minLength: 3 }] },
        cursor: { type: 'string' },
      },
    };
    expect(
      omitEmptyOptionalToolArgs({ exact: '', choice: '', union: '', cursor: '' }, schema),
    ).toEqual({
      exact: '',
      choice: '',
      union: '',
    });
  });

  it('resolves local $defs/$ref requirements including sibling keywords and fails closed on unresolved refs', () => {
    const resolvableSchema = {
      type: 'object',
      $defs: {
        ScopeReq: { required: ['scope'] },
      },
      properties: {
        scope: { type: 'string' },
        cursor: { type: 'string' },
      },
      allOf: [{ $ref: '#/$defs/ScopeReq' }],
    };
    expect(omitEmptyOptionalToolArgs({ scope: '', cursor: '' }, resolvableSchema)).toEqual({
      scope: '',
    });

    const nestedSiblingSchema = {
      type: 'object',
      $defs: {
        Base: { required: ['id'] },
      },
      properties: {
        id: { type: 'string' },
        scope: { type: 'string' },
        cursor: { type: 'string' },
      },
      allOf: [{ $ref: '#/$defs/Base', required: ['scope'] }],
    };
    expect(
      omitEmptyOptionalToolArgs({ id: '', scope: '', cursor: '' }, nestedSiblingSchema),
    ).toEqual({
      id: '',
      scope: '',
    });

    const propertyRefSchema = {
      type: 'object',
      $defs: {
        EmptyChoice: { enum: ['', 'asc'] },
      },
      properties: {
        choice: { $ref: '#/$defs/EmptyChoice' },
        external: { $ref: 'https://example.com/field.json' },
        cursor: { type: 'string' },
      },
    };
    expect(
      omitEmptyOptionalToolArgs({ choice: '', external: '', cursor: '' }, propertyRefSchema),
    ).toEqual({
      choice: '',
      external: '',
    });

    const unresolvedSchema = {
      type: 'object',
      properties: {
        scope: { type: 'string' },
        cursor: { type: 'string' },
      },
      allOf: [{ $ref: 'https://example.com/external.json' }],
    };
    const input = { scope: '', cursor: '' };
    expect(omitEmptyOptionalToolArgs(input, unresolvedSchema)).toBe(input);

    expect(
      omitEmptyOptionalToolArgs(input, {
        type: 'object',
        allOf: [{ $ref: '#/$defs/Missing' }],
      }),
    ).toBe(input);

    expect(
      omitEmptyOptionalToolArgs(input, {
        type: 'object',
        $dynamicRef: '#meta',
      }),
    ).toBe(input);

    expect(
      omitEmptyOptionalToolArgs(input, {
        type: 'object',
        $recursiveRef: '#',
      }),
    ).toBe(input);

    const nestedIdSchema = {
      type: 'object',
      $id: 'https://example.com/root.json',
      $defs: {
        Base: { required: ['id'] },
        Scoped: {
          $id: 'https://example.com/scoped.json',
          $defs: {
            Base: { required: ['scope'] },
          },
          $ref: '#/$defs/Base',
        },
      },
      properties: {
        id: { type: 'string' },
        scope: { type: 'string' },
        cursor: { type: 'string' },
      },
      allOf: [{ $ref: '#/$defs/Scoped' }],
    };
    const scopedInput = { id: 'x', scope: '', cursor: '' };
    expect(omitEmptyOptionalToolArgs(scopedInput, nestedIdSchema)).toBe(scopedInput);

    const rootIdOnlySchema = {
      type: 'object',
      $id: 'https://example.com/root.json',
      $defs: {
        Base: { required: ['id'] },
      },
      properties: {
        id: { type: 'string' },
        cursor: { type: 'string' },
      },
      allOf: [{ $ref: '#/$defs/Base' }],
    };
    expect(omitEmptyOptionalToolArgs({ id: '', cursor: '' }, rootIdOnlySchema)).toEqual({
      id: '',
    });
  });

  it('fails closed on object-level const and enum constraints at root or inside compositions', () => {
    const input = { mode: '', cursor: '' };

    expect(
      omitEmptyOptionalToolArgs(input, {
        type: 'object',
        properties: { mode: { type: 'string' }, cursor: { type: 'string' } },
        const: { mode: '', cursor: '' },
      }),
    ).toBe(input);

    expect(
      omitEmptyOptionalToolArgs(input, {
        type: 'object',
        properties: { mode: { type: 'string' }, cursor: { type: 'string' } },
        enum: [{ mode: '', cursor: '' }],
      }),
    ).toBe(input);

    expect(
      omitEmptyOptionalToolArgs(input, {
        type: 'object',
        properties: { mode: { type: 'string' }, cursor: { type: 'string' } },
        allOf: [{ const: { mode: '' } }],
      }),
    ).toBe(input);
  });

  it('fails closed on count- and key-dependent constraints inside oneOf and if branches', () => {
    const input = { cursor: '' };

    expect(
      omitEmptyOptionalToolArgs(input, {
        type: 'object',
        properties: { cursor: { type: 'string' } },
        oneOf: [{}, { maxProperties: 0 }],
      }),
    ).toBe(input);

    expect(
      omitEmptyOptionalToolArgs(input, {
        type: 'object',
        properties: { cursor: { type: 'string' } },
        if: { maxProperties: 0 },
        then: { required: ['other'] },
      }),
    ).toBe(input);

    expect(
      omitEmptyOptionalToolArgs(input, {
        type: 'object',
        oneOf: [{ additionalProperties: false }, { properties: { other: { type: 'string' } } }],
      }),
    ).toBe(input);
  });

  it('preserves empty-string choices in patternProperties and additionalProperties schemas', () => {
    const patternInput = { sort_name: '' };
    expect(
      omitEmptyOptionalToolArgs(patternInput, {
        type: 'object',
        patternProperties: { '^sort_': { enum: ['', 'asc', 'desc'] } },
      }),
    ).toBe(patternInput);

    const additionalInput = { extra: '' };
    expect(
      omitEmptyOptionalToolArgs(additionalInput, {
        type: 'object',
        additionalProperties: { const: '' },
      }),
    ).toBe(additionalInput);

    expect(
      omitEmptyOptionalToolArgs(
        { q: 'agenda', cursor: '' },
        {
          type: 'object',
          properties: { q: { type: 'string' }, cursor: { type: 'string' } },
          additionalProperties: { type: 'string' },
        },
      ),
    ).toEqual({ q: 'agenda' });
  });

  it('fails closed when optionality cannot be established safely', () => {
    const input = { scope: '', cursor: '' };

    expect(omitEmptyOptionalToolArgs(input, null)).toBe(input);
    expect(omitEmptyOptionalToolArgs(input, undefined)).toBe(input);
    expect(
      omitEmptyOptionalToolArgs(input, {
        type: 'object',
        properties: { scope: { type: 'string' }, cursor: { type: 'string' } },
        minProperties: 1,
      }),
    ).toBe(input);
    expect(
      omitEmptyOptionalToolArgs(input, {
        type: 'object',
        properties: { scope: { type: 'string' }, cursor: { type: 'string' } },
        not: { maxProperties: 0 },
      }),
    ).toBe(input);
    expect(
      omitEmptyOptionalToolArgs(input, {
        type: 'object',
        properties: { scope: { type: 'string' }, cursor: { type: 'string' } },
        required: 'scope',
      }),
    ).toBe(input);
    expect(
      omitEmptyOptionalToolArgs(input, {
        type: 'object',
        allOf: [false],
      }),
    ).toBe(input);
  });

  it('preserves arguments when property refs exhaust the shared traversal budget', () => {
    const args = { optional: '' };
    const properties = Object.fromEntries(
      Array.from({ length: 200 }, (_, index) => [`field${index}`, { $ref: '#/$defs/shared' }]),
    );
    const schema = {
      properties,
      $defs: {
        shared: { anyOf: Array.from({ length: 100 }, () => ({ type: 'number' })) },
      },
    };

    expect(omitEmptyOptionalToolArgs(args, schema)).toBe(args);
    expect(
      omitEmptyOptionalToolArgs(args, { ...schema, properties: { field: properties.field0 } }),
    ).toEqual({});
  });

  it.each(['properties', 'allOf'])('bounds deeply nested %s schema traversal', (keyword) => {
    const args = { optional: '' };
    let schema = {};
    for (let level = 0; level < 128; level++) {
      schema = { allOf: [schema] };
    }

    const root = keyword === 'properties' ? { properties: { optional: schema } } : schema;
    expect(omitEmptyOptionalToolArgs(args, root)).toBe(args);
  });

  it('leaves non-object arguments unchanged and handles prototype property names safely', () => {
    const schema = {
      type: 'object',
      properties: {
        toString: { type: 'string' },
        cursor: { type: 'string' },
      },
      required: ['toString'],
    };

    expect(omitEmptyOptionalToolArgs('raw-input', schema)).toBe('raw-input');
    expect(omitEmptyOptionalToolArgs([''], schema)).toEqual(['']);

    const protoArgs = Object.fromEntries([
      ['__proto__', 'kept'],
      ['toString', ''],
      ['cursor', ''],
    ]);
    const result = omitEmptyOptionalToolArgs(protoArgs, schema) as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(result, '__proto__')).toBe(true);
    expect(result['__proto__']).toBe('kept');
    expect(result['toString']).toBe('');
    expect(Object.prototype.hasOwnProperty.call(result, 'cursor')).toBe(false);
  });
});
