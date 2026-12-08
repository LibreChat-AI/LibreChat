import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import type * as t from '../types';
import { formatToolContent } from '../parsers';

/**
 * Tools that declare an `outputSchema` may return their payload in
 * `structuredContent` (MCP spec revision 2025-06-18). The spec says servers
 * SHOULD also mirror it into a text content block, but that is a SHOULD;
 * a server may legitimately send `structuredContent` with no `content`.
 *
 * The SDK's CallToolResult schema defaults a missing `content` to `[]`, so
 * without a fallback such a result is indistinguishable from an empty one.
 */
const RECOGNIZED_PROVIDERS: t.Provider[] = [
  'google',
  'vertexai',
  'anthropic',
  'openai',
  'azureopenai',
  'openrouter',
  'xai',
  'deepseek',
  'ollama',
  'bedrock',
];

const UNRECOGNIZED_PROVIDERS = ['unknown', 'mistralai'] as unknown as t.Provider[];

const ENABLED_MCP_APPS_POLICY = { enabled: true, legacyHtmlEnabled: true } as const;

const structuredOnlyResult: t.MCPToolCallResponse = {
  content: [],
  structuredContent: {
    items: [{ id: 'item-1', name: 'Example', permissionLevel: 'create' }],
  },
  isError: false,
};

describe('structuredContent fallback', () => {
  it('renders structuredContent when content is empty', () => {
    const [text, artifacts] = formatToolContent(structuredOnlyResult, 'anthropic');
    expect(text).toBe(JSON.stringify(structuredOnlyResult.structuredContent, null, 2));
    expect(text).not.toBe('(No response)');
    expect(artifacts).toBeUndefined();
  });

  it('renders structuredContent when content is missing (undefined)', () => {
    const result: t.MCPToolCallResponse = {
      structuredContent: { bases: [{ id: 'app123', name: 'CRM' }] },
      isError: false,
    };

    const [recognizedText, recognizedArtifacts] = formatToolContent(result, 'openai');
    const [unrecognizedText, unrecognizedArtifacts] = formatToolContent(
      result,
      'unknown' as t.Provider,
    );

    const expected = JSON.stringify(result.structuredContent, null, 2);
    expect(recognizedText).toBe(expected);
    expect(recognizedArtifacts).toBeUndefined();
    expect(unrecognizedText).toBe(expected);
    expect(unrecognizedArtifacts).toBeUndefined();
  });

  it('renders structuredContent after CallToolResultSchema defaults missing content to []', () => {
    const parsed = CallToolResultSchema.parse({
      structuredContent: { bases: [{ id: 'app456', name: 'Inventory' }] },
      isError: false,
    });

    const [text, artifacts] = formatToolContent(parsed as t.MCPToolCallResponse, 'anthropic');
    expect(text).toBe(JSON.stringify({ bases: [{ id: 'app456', name: 'Inventory' }] }, null, 2));
    expect(artifacts).toBeUndefined();
  });

  it.each([...RECOGNIZED_PROVIDERS, ...UNRECOGNIZED_PROVIDERS])(
    'serializes structuredContent consistently for provider "%s"',
    (provider) => {
      const [text, artifacts] = formatToolContent(structuredOnlyResult, provider);
      expect(text).toBe(JSON.stringify(structuredOnlyResult.structuredContent, null, 2));
      expect(artifacts).toBeUndefined();
    },
  );

  it('falls back to structuredContent when content has only empty text blocks', () => {
    const result: t.MCPToolCallResponse = {
      content: [{ type: 'text', text: '' }],
      structuredContent: { status: 'ok', count: 2 },
    };
    const expected = JSON.stringify(result.structuredContent, null, 2);

    expect(formatToolContent(result, 'openai')).toEqual([expected, undefined]);
    expect(formatToolContent(result, 'unknown' as t.Provider)).toEqual([expected, undefined]);
  });

  it('preserves falsy JSON values inside structuredContent', () => {
    const result: t.MCPToolCallResponse = {
      content: [],
      structuredContent: { count: 0, ok: false, label: '', items: [], note: null },
    };

    const [text] = formatToolContent(result, 'openai');
    expect(JSON.parse(text)).toEqual(result.structuredContent);
  });

  it('still returns (No response) when there is genuinely nothing', () => {
    expect(formatToolContent({ content: [] }, 'anthropic')).toEqual(['(No response)', undefined]);
    expect(formatToolContent({ content: [] }, 'unknown' as t.Provider)).toEqual([
      '(No response)',
      undefined,
    ]);
    expect(formatToolContent({}, 'openai')).toEqual(['(No response)', undefined]);
    expect(formatToolContent(undefined, 'openai')).toEqual(['(No response)', undefined]);
    expect(formatToolContent({ content: [{ type: 'text', text: '' }] }, 'openai')).toEqual([
      '(No response)',
      undefined,
    ]);
  });

  it.each([
    ['empty object', {}],
    ['undefined-only properties', { omitted: undefined }],
    ['empty array', []],
    ['non-empty array', [1, 2]],
    ['null', null],
    ['string', 'raw'],
    ['number', 42],
  ])('ignores invalid or empty structuredContent (%s)', (_label, invalid) => {
    const result = {
      content: [],
      structuredContent: invalid,
    } as unknown as t.MCPToolCallResponse;

    expect(formatToolContent(result, 'anthropic')).toEqual(['(No response)', undefined]);
    expect(formatToolContent(result, 'unknown' as t.Provider)).toEqual([
      '(No response)',
      undefined,
    ]);
  });

  it('returns (No response) instead of throwing on unserializable structuredContent', () => {
    const circular: Record<string, unknown> = { ok: true };
    circular.self = circular;
    const result: t.MCPToolCallResponse = {
      content: [],
      structuredContent: circular,
    };

    expect(formatToolContent(result, 'openai')).toEqual(['(No response)', undefined]);
    expect(formatToolContent(result, 'unknown' as t.Provider)).toEqual([
      '(No response)',
      undefined,
    ]);
  });

  it('prefers text content when both are present, leaving existing servers unaffected', () => {
    const result: t.MCPToolCallResponse = {
      content: [{ type: 'text', text: 'hello' }],
      structuredContent: { a: 1 },
    };

    expect(formatToolContent(result, 'anthropic')).toEqual(['hello', undefined]);
    expect(formatToolContent(result, 'unknown' as t.Provider)).toEqual(['hello', undefined]);
  });

  it('prefers resource content when both resource and structuredContent are present', () => {
    const result: t.MCPToolCallResponse = {
      content: [
        {
          type: 'resource',
          resource: { uri: 'file:///report.txt', mimeType: 'text/plain', text: 'summary' },
        },
      ],
      structuredContent: { a: 1 },
    };

    const [recognized] = formatToolContent(result, 'openai');
    const [unrecognized] = formatToolContent(result, 'unknown' as t.Provider);

    expect(recognized).toContain('Resource Text: summary');
    expect(recognized).not.toContain('"a": 1');
    expect(unrecognized).toContain('summary');
    expect(unrecognized).not.toContain('"a": 1');
  });

  it('keeps image artifacts and falls back to structuredContent on recognized providers', () => {
    const result: t.MCPToolCallResponse = {
      content: [{ type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' }],
      structuredContent: { caption: 'chart', points: 10 },
    };

    const [recognizedText, recognizedArtifacts] = formatToolContent(result, 'openai');
    expect(recognizedText).toBe(JSON.stringify(result.structuredContent, null, 2));
    expect(recognizedArtifacts?.content).toEqual([
      { type: 'image_url', image_url: { url: 'data:image/png;base64,aW1hZ2U=' } },
    ]);

    const [unrecognizedText, unrecognizedArtifacts] = formatToolContent(
      result,
      'mistralai' as t.Provider,
    );
    expect(unrecognizedText).not.toContain('aW1hZ2U=');
    expect(unrecognizedText).toBe('Image (image/png): 5 bytes of image data (omitted from text)');
    expect(unrecognizedArtifacts?.content).toEqual([]);
    expect(unrecognizedArtifacts?.imageAttachments).toHaveLength(1);
  });

  it('renders structuredContent for error results with empty content', () => {
    const result: t.MCPToolCallResponse = {
      content: [],
      structuredContent: { code: 'RATE_LIMITED', retryAfterSeconds: 30 },
      isError: true,
    };

    const [text, artifacts] = formatToolContent(result, 'openai');
    expect(text).toBe(JSON.stringify(result.structuredContent, null, 2));
    expect(artifacts).toBeUndefined();
  });

  describe('with synthetic MCP App metadata', () => {
    const appMetadata = {
      serverName: 'srv',
      serverBinding: 'binding',
      toolName: 'list_bases',
      resourceUri: 'ui://app',
      mcpApps: ENABLED_MCP_APPS_POLICY,
    };

    it.each(['openai' as t.Provider, 'mistralai' as t.Provider])(
      'serializes structuredContent alongside the synthetic App artifact for %s',
      (provider) => {
        const result: t.MCPToolCallResponse = {
          content: [],
          structuredContent: { count: 3 },
        };

        const [text, artifacts] = formatToolContent(result, provider, appMetadata);
        expect(text).toBe(JSON.stringify({ count: 3 }, null, 2));
        expect(artifacts?.ui_resources?.data?.[0]).toMatchObject({
          uri: 'ui://app',
          structuredContent: { count: 3 },
        });
      },
    );

    it.each(['openai' as t.Provider, 'mistralai' as t.Provider])(
      'returns empty string alongside the synthetic App artifact when both content and structuredContent are empty for %s',
      (provider) => {
        const [text, artifacts] = formatToolContent({ content: [] }, provider, appMetadata);
        expect(text).toBe('');
        expect(artifacts?.ui_resources?.data).toHaveLength(1);
      },
    );

    it.each(['openai' as t.Provider, 'mistralai' as t.Provider])(
      'falls back to structuredContent or (No response) when MCP Apps are disabled for %s',
      (provider) => {
        const disabledMeta = {
          ...appMetadata,
          mcpApps: { enabled: false, legacyHtmlEnabled: false },
        };

        expect(
          formatToolContent(
            { content: [], structuredContent: { count: 3 } },
            provider,
            disabledMeta,
          ),
        ).toEqual([JSON.stringify({ count: 3 }, null, 2), undefined]);
        expect(formatToolContent({ content: [] }, provider, disabledMeta)).toEqual([
          '(No response)',
          undefined,
        ]);
      },
    );
  });
});
