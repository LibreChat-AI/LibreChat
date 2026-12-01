import { Providers } from '@librechat/agents';
import type { LCTool, LCToolRegistry } from '@librechat/agents';
import { capsToolSchemaStringLength, clampSchemaMaxLength, clampToolSurface } from './clamp';
import { MAX_TOOL_SCHEMA_STRING_LENGTH } from './registry/schema';

type Frozen = Parameters<typeof clampSchemaMaxLength>[0];

function deepFreeze<T>(value: T): T {
  if (value != null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
  }
  return value;
}

const over = 50_000;

function nestedSchema(): Frozen {
  return {
    type: 'object',
    properties: {
      body: { type: 'string', maxLength: over },
      kept: { type: 'string', maxLength: 200 },
      list: { type: 'array', items: { type: 'string', maxLength: over } },
      tuple: { type: 'array', items: [{ type: 'string', maxLength: over }] },
      choice: {
        anyOf: [{ type: 'string', maxLength: over }, { type: 'null' }],
      },
      exclusive: { oneOf: [{ type: 'string', maxLength: over }] },
      merged: { allOf: [{ type: 'string', maxLength: over }] },
      refHolder: { $ref: '#/$defs/Long' },
      extras: {
        type: 'object',
        additionalProperties: { type: 'string', maxLength: over },
      },
      withDefault: {
        type: 'object',
        default: { maxLength: over },
      },
    },
    $defs: { Long: { type: 'string', maxLength: over } },
    definitions: { Legacy: { type: 'string', maxLength: over } },
  };
}

describe('clampSchemaMaxLength', () => {
  it('lowers every nested maxLength above the cap', () => {
    const cap = MAX_TOOL_SCHEMA_STRING_LENGTH;
    const result = clampSchemaMaxLength(deepFreeze(nestedSchema()));
    expect(result).toEqual({
      type: 'object',
      properties: {
        body: { type: 'string', maxLength: cap },
        kept: { type: 'string', maxLength: 200 },
        list: { type: 'array', items: { type: 'string', maxLength: cap } },
        tuple: { type: 'array', items: [{ type: 'string', maxLength: cap }] },
        choice: { anyOf: [{ type: 'string', maxLength: cap }, { type: 'null' }] },
        exclusive: { oneOf: [{ type: 'string', maxLength: cap }] },
        merged: { allOf: [{ type: 'string', maxLength: cap }] },
        refHolder: { $ref: '#/$defs/Long' },
        extras: { type: 'object', additionalProperties: { type: 'string', maxLength: cap } },
        withDefault: { type: 'object', default: { maxLength: over } },
      },
      $defs: { Long: { type: 'string', maxLength: cap } },
      definitions: { Legacy: { type: 'string', maxLength: cap } },
    });
  });

  it('leaves out an oversized maxLength when its minLength is above the cap too', () => {
    const source = deepFreeze({
      type: 'object',
      properties: {
        long: { type: 'string', minLength: 20_000, maxLength: over },
        short: { type: 'string', minLength: 10, maxLength: over },
      },
    });
    expect(clampSchemaMaxLength(source)).toEqual({
      type: 'object',
      properties: {
        long: { type: 'string', minLength: 20_000 },
        short: { type: 'string', minLength: 10, maxLength: MAX_TOOL_SCHEMA_STRING_LENGTH },
      },
    });
    expect((source.properties as Frozen).long).toEqual({
      type: 'string',
      minLength: 20_000,
      maxLength: over,
    });
  });

  it('never writes to the source schema', () => {
    const source = nestedSchema();
    const snapshot = JSON.parse(JSON.stringify(source));
    clampSchemaMaxLength(deepFreeze(source));
    expect(source).toEqual(snapshot);
  });

  it('returns a schema at or below the cap as the same object', () => {
    const atCap = deepFreeze({
      type: 'object',
      properties: {
        exact: { type: 'string', maxLength: MAX_TOOL_SCHEMA_STRING_LENGTH },
        small: { type: 'string', maxLength: 64 },
      },
    });
    expect(clampSchemaMaxLength(atCap)).toBe(atCap);
  });

  it('keeps unchanged siblings by reference and copies only the changed path', () => {
    const source = deepFreeze(nestedSchema());
    const result = clampSchemaMaxLength(source);
    const sourceProps = source.properties as Frozen;
    const resultProps = result.properties as Frozen;
    expect(result).not.toBe(source);
    expect(resultProps.kept).toBe(sourceProps.kept);
    expect(resultProps.withDefault).toBe(sourceProps.withDefault);
  });

  it('maps a node shared within one schema to one copy and survives a cycle', () => {
    const shared: Frozen = { type: 'string', maxLength: over };
    const cyclic: Frozen = { type: 'object', properties: { a: shared, b: shared } };
    (cyclic.properties as Frozen).self = cyclic;
    const result = clampSchemaMaxLength(cyclic);
    const props = result.properties as Frozen;
    expect(props.a).toEqual({ type: 'string', maxLength: MAX_TOOL_SCHEMA_STRING_LENGTH });
    expect(props.a).toBe(props.b);
    expect(shared.maxLength).toBe(over);
  });
});

describe('clampToolSurface', () => {
  const longTool = (): LCTool => ({
    name: 'long_tool',
    description: 'Long input',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string', maxLength: over } },
    },
  });

  it('clamps definitions and registry, sharing one copy for a shared definition', () => {
    const long = deepFreeze(longTool());
    const short: LCTool = deepFreeze({
      name: 'short_tool',
      parameters: { type: 'object', properties: { id: { type: 'string', maxLength: 32 } } },
    });
    const registry: LCToolRegistry = new Map([
      [long.name, long],
      [short.name, short],
    ]);
    const definitions = [long, short];

    const result = clampToolSurface({ toolDefinitions: definitions, toolRegistry: registry });

    expect(result.toolDefinitions).not.toBe(definitions);
    expect(result.toolRegistry).not.toBe(registry);
    expect(result.toolDefinitions[0]).toBe(result.toolRegistry?.get(long.name));
    expect(result.toolDefinitions[0].parameters?.properties?.text.maxLength).toBe(
      MAX_TOOL_SCHEMA_STRING_LENGTH,
    );
    expect(result.toolDefinitions[1]).toBe(short);
    expect(registry.get(long.name)).toBe(long);
    expect(long.parameters?.properties?.text.maxLength).toBe(over);
  });

  it('returns an unchanged surface as the same objects', () => {
    const short: LCTool = { name: 'short_tool', parameters: { type: 'object', properties: {} } };
    const definitions = [short, { name: 'no_params' }];
    const registry: LCToolRegistry = new Map([[short.name, short]]);
    const result = clampToolSurface({ toolDefinitions: definitions, toolRegistry: registry });
    expect(result.toolDefinitions).toBe(definitions);
    expect(result.toolRegistry).toBe(registry);
    expect(clampToolSurface({ toolDefinitions: [], toolRegistry: undefined }).toolRegistry).toBe(
      undefined,
    );
  });
});

describe('capsToolSchemaStringLength', () => {
  it.each([
    'openai.gpt-oss-20b-1:0',
    'xai.grok-4-7',
    'qwen.qwen3-next-80b-a3b',
    'apac.deepseek.v3.2-v1:0',
    'us-gov.mistral.mistral-large-3-v1:0',
    'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123',
    'eu.unknown',
    '',
    undefined,
  ])('caps Bedrock model %p', (model) => {
    expect(capsToolSchemaStringLength(Providers.BEDROCK, model)).toBe(true);
  });

  it.each([
    'anthropic.claude-haiku-4-5-20251001-v1:0',
    'US.Anthropic.claude-sonnet-4-5-20250929-v1:0',
    'global.anthropic.claude-opus-4-5-20251101-v1:0',
    'apac.anthropic.claude-sonnet-4-5-20250929-v1:0',
    'amazon.nova-2-lite-v1:0',
    'eu.amazon.nova-pro-v1:0',
  ])('leaves Bedrock model %p uncapped', (model) => {
    expect(capsToolSchemaStringLength(Providers.BEDROCK, model)).toBe(false);
  });

  it.each([Providers.ANTHROPIC, Providers.OPENAI, Providers.GOOGLE, 'custom-endpoint'])(
    'leaves provider %p uncapped for any model',
    (provider) => {
      expect(capsToolSchemaStringLength(provider, 'openai.gpt-oss-120b-1:0')).toBe(false);
      expect(capsToolSchemaStringLength(provider, undefined)).toBe(false);
    },
  );
});
