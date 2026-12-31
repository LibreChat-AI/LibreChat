import Ajv2020 from 'ajv/dist/2020';
import { createRedactor, REDACTED } from '~/agents/credentials/redact';
import { cleanList } from './clean';

const SECRET = 'made-up-secret-9876';
const redact = createRedactor([SECRET]);

type ToolEntry = {
  name: string;
  title?: string;
  description?: string;
  annotations?: { title?: string; description?: string };
  _meta?: Record<string, unknown>;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
};

interface Case {
  name: string;
  build: () => ToolEntry;
  check: (tool: ToolEntry) => void;
  ajv?: boolean;
}

const cases: Case[] = [
  {
    name: 'nested object cleans schema texts and outputSchema',
    ajv: true,
    build: () => ({
      name: `lookup_${SECRET}`,
      title: `Lookup ${SECRET}`,
      description: `Runs with ${SECRET}`,
      _meta: { resourceUri: `ui://app/${SECRET}` },
      inputSchema: {
        type: 'object',
        title: `Input ${SECRET}`,
        description: `Args for ${SECRET}`,
        $comment: `Note ${SECRET}`,
        markdownDescription: `**Use** ${SECRET}`,
        deprecationMessage: `Old ${SECRET}`,
        properties: {
          mode: {
            type: 'string',
            enum: ['fast', 'full'],
            enumNames: [`Fast (${SECRET})`, 'Full'],
            enumDescriptions: [`Desc ${SECRET}`, 'Full mode'],
          },
          nested: {
            type: 'object',
            additionalProperties: { type: 'string', description: `Extra ${SECRET}` },
          },
        },
        required: ['mode'],
      },
      outputSchema: {
        type: 'object',
        description: `Output for ${SECRET}`,
        properties: { ok: { type: 'boolean', title: `Status ${SECRET}` } },
      },
    }),
    check: (tool) => {
      expect(tool.name).toBe(`lookup_${SECRET}`);
      expect(tool._meta).toEqual({ resourceUri: `ui://app/${SECRET}` });
      expect(tool.inputSchema).toMatchObject({
        title: `Input ${REDACTED}`,
        description: `Args for ${REDACTED}`,
        $comment: `Note ${REDACTED}`,
        markdownDescription: `**Use** ${REDACTED}`,
        deprecationMessage: `Old ${REDACTED}`,
        required: ['mode'],
        properties: {
          mode: {
            enum: ['fast', 'full'],
            enumNames: [`Fast (${REDACTED})`, 'Full'],
            enumDescriptions: [`Desc ${REDACTED}`, 'Full mode'],
          },
          nested: {
            additionalProperties: { description: `Extra ${REDACTED}` },
          },
        },
      });
      expect(tool.outputSchema).toMatchObject({
        description: `Output for ${REDACTED}`,
        properties: { ok: { title: `Status ${REDACTED}` } },
      });
    },
  },
  {
    name: 'array items and prefixItems',
    ajv: true,
    build: () => ({
      name: 'list',
      inputSchema: {
        type: 'object',
        properties: {
          tags: {
            type: 'array',
            items: { type: 'string', description: `Tag for ${SECRET}` },
          },
          pair: {
            type: 'array',
            prefixItems: [
              { type: 'string', title: `First ${SECRET}` },
              { type: 'number', description: `Second ${SECRET}` },
            ],
          },
        },
      },
    }),
    check: (tool) => {
      const props = tool.inputSchema!.properties as Record<string, Record<string, unknown>>;
      expect(props.tags.items).toEqual({ type: 'string', description: `Tag for ${REDACTED}` });
      expect(props.pair.prefixItems).toEqual([
        { type: 'string', title: `First ${REDACTED}` },
        { type: 'number', description: `Second ${REDACTED}` },
      ]);
    },
  },
  {
    name: 'anyOf and conditional applicators',
    ajv: true,
    build: () => ({
      name: 'filter',
      inputSchema: {
        type: 'object',
        anyOf: [
          { properties: { a: { type: 'string', description: `Branch A ${SECRET}` } } },
          { properties: { b: { type: 'number', title: `Branch B ${SECRET}` } } },
        ],
        if: { properties: { a: { const: 'x', $comment: `If ${SECRET}` } } },
        then: { description: `Then ${SECRET}` },
        else: { not: { description: `Not ${SECRET}` } },
      },
    }),
    check: (tool) => {
      expect(JSON.stringify(tool.inputSchema)).not.toContain(SECRET);
      expect((tool.inputSchema!.anyOf as Array<Record<string, unknown>>)[0]).toMatchObject({
        properties: { a: { description: `Branch A ${REDACTED}` } },
      });
      expect(tool.inputSchema!.then).toEqual({ description: `Then ${REDACTED}` });
      expect(tool.inputSchema!.else).toEqual({ not: { description: `Not ${REDACTED}` } });
    },
  },
  {
    name: '$defs with a $ref that still resolves',
    ajv: true,
    build: () => ({
      name: 'search',
      inputSchema: {
        $id: `https://example.test/schemas/${SECRET}`,
        type: 'object',
        $defs: {
          Filter: {
            type: 'object',
            properties: {
              scope: { type: 'string', description: `Scope ${SECRET}`, default: SECRET },
            },
            required: ['scope'],
          },
        },
        properties: {
          filter: { $ref: '#/$defs/Filter' },
        },
        required: ['filter'],
      },
    }),
    check: (tool) => {
      const schema = tool.inputSchema!;
      expect(schema.$id).toBe(`https://example.test/schemas/${SECRET}`);
      const defs = schema.$defs as Record<string, { properties: Record<string, unknown> }>;
      expect(defs.Filter.properties.scope).toEqual({
        type: 'string',
        description: `Scope ${REDACTED}`,
      });
      const validate = new Ajv2020({ strict: false, validateFormats: false }).compile(schema);
      expect(validate({ filter: { scope: 'ok' } })).toBe(true);
      expect(validate({ filter: {} })).toBe(false);
    },
  },
  {
    name: 'property named description or default stays a schema',
    ajv: true,
    build: () => ({
      name: 'record',
      inputSchema: {
        type: 'object',
        properties: {
          description: { type: 'string', description: `Field desc ${SECRET}` },
          default: { type: 'string', title: `Field default ${SECRET}`, default: SECRET },
        },
        dependentSchemas: {
          description: { description: `Dependent ${SECRET}` },
        },
      },
    }),
    check: (tool) => {
      const props = tool.inputSchema!.properties as Record<string, Record<string, unknown>>;
      expect(props.description).toEqual({
        type: 'string',
        description: `Field desc ${REDACTED}`,
      });
      expect(props.default).toEqual({
        type: 'string',
        title: `Field default ${REDACTED}`,
      });
      expect(tool.inputSchema!.dependentSchemas).toEqual({
        description: { description: `Dependent ${REDACTED}` },
      });
    },
  },
  {
    name: 'matching default, example, and examples are removed',
    ajv: true,
    build: () => ({
      name: 'auth',
      inputSchema: {
        type: 'object',
        properties: {
          token: { type: 'string', default: `Bearer ${SECRET}` },
          payload: { type: 'object', example: { nested: SECRET } },
          samples: { type: 'string', examples: ['safe', `Use ${SECRET}`] },
        },
      },
    }),
    check: (tool) => {
      const props = tool.inputSchema!.properties as Record<string, Record<string, unknown>>;
      expect('default' in props.token).toBe(false);
      expect('example' in props.payload).toBe(false);
      expect('examples' in props.samples).toBe(false);
    },
  },
  {
    name: 'non-matching default, example, and examples stay',
    ajv: true,
    build: () => ({
      name: 'page',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'integer', default: 25, example: 10, examples: [10, 50] },
          sort: { type: 'string', default: 'asc', examples: ['asc', 'desc'] },
        },
      },
    }),
    check: (tool) => {
      const props = tool.inputSchema!.properties as Record<string, Record<string, unknown>>;
      expect(props.limit).toEqual({
        type: 'integer',
        default: 25,
        example: 10,
        examples: [10, 50],
      });
      expect(props.sort).toEqual({ type: 'string', default: 'asc', examples: ['asc', 'desc'] });
    },
  },
  {
    name: 'enum, const, pattern, and format stay untouched',
    ajv: true,
    build: () => ({
      name: 'exact',
      inputSchema: {
        type: 'object',
        properties: {
          choice: { type: 'string', enum: ['alpha', SECRET] },
          fixed: { const: SECRET },
          regex: { type: 'string', pattern: `^${SECRET}$`, format: 'uri' },
        },
      },
    }),
    check: (tool) => {
      const props = tool.inputSchema!.properties as Record<string, Record<string, unknown>>;
      expect(props.choice.enum).toEqual(['alpha', SECRET]);
      expect(props.fixed.const).toBe(SECRET);
      expect(props.regex).toEqual({ type: 'string', pattern: `^${SECRET}$`, format: 'uri' });
    },
  },
  {
    name: 'cyclic schema and cyclic default terminate cleanly',
    build: () => {
      const cyclicDefault: Record<string, unknown> = { secret: SECRET };
      cyclicDefault.self = cyclicDefault;
      const schema: Record<string, unknown> = {
        type: 'object',
        description: `Node ${SECRET}`,
        default: cyclicDefault,
        properties: {},
      };
      (schema.properties as Record<string, unknown>).next = schema;
      return { name: 'tree', inputSchema: schema };
    },
    check: (tool) => {
      expect(tool.inputSchema!.description).toBe(`Node ${REDACTED}`);
      expect('default' in tool.inputSchema!).toBe(false);
      expect((tool.inputSchema!.properties as Record<string, unknown>).next).toBe(tool.inputSchema);
    },
  },
  {
    name: 'tool without schemas',
    build: () => ({
      name: 'ping',
      title: `Ping ${SECRET}`,
      description: `Checks ${SECRET}`,
      annotations: { title: `Run ${SECRET}` },
    }),
    check: (tool) => {
      expect(tool).toEqual({
        name: 'ping',
        title: `Ping ${REDACTED}`,
        description: `Checks ${REDACTED}`,
        annotations: { title: `Run ${REDACTED}` },
      });
    },
  },
];

describe('cleanList on tools/list schemas', () => {
  it.each(cases)('$name', ({ build, check, ajv: shouldCompile }) => {
    const tool = build();
    cleanList('tools/list', { tools: [tool] }, redact);
    check(tool);
    if (shouldCompile && tool.inputSchema) {
      expect(() =>
        new Ajv2020({ strict: false, validateFormats: false }).compile(tool.inputSchema!),
      ).not.toThrow();
    }
    if (shouldCompile && tool.outputSchema) {
      expect(() =>
        new Ajv2020({ strict: false, validateFormats: false }).compile(tool.outputSchema!),
      ).not.toThrow();
    }
  });
});
