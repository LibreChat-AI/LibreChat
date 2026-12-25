import JSZip from 'jszip';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { Constants, conversationImportsSchema } from 'librechat-data-provider';
import { isConversationImportError } from '~/conversations/import';
import { InvalidExport, openExport, parse } from './archive';
import { ZipBombError } from '~/files/documents/zipSafety';
import { flattenLibreChatMessages } from './json';
import { conversations } from './formats';
import { readJsonExport } from './file';

const limits = conversationImportsSchema.parse({});

interface ParsedLibreChat {
  conversationId: string;
  endpoint?: string;
  title?: string;
  exportAt?: string;
  recursive: boolean;
  messages?: Array<Record<string, unknown>>;
  messagesTree?: Array<Record<string, unknown>>;
}

function buildLinearRecursiveJson(
  count: number,
  options: {
    key?: 'messages' | 'messagesTree';
    legacy?: boolean;
    pretty?: boolean;
    extraField?: (index: number) => string;
  } = {},
): string {
  const key = options.key ?? 'messages';
  const exportAt = options.legacy
    ? '16:33:32 GMT+0200 (Central European Summer Time)'
    : '2026-12-25T13:11:56.813Z';
  const sep = options.pretty ? '\n  ' : '';
  const parts: string[] = [
    `{${sep}"conversationId":"convo-1",${sep}"endpoint":"openAI",${sep}"title":"Long Chat",${sep}"exportAt":"${exportAt}",${sep}"branches":true,${sep}"recursive":true,${sep}"${key}":[`,
  ];
  for (let i = 0; i < count; i++) {
    const id = `msg-${i}`;
    const parentId = i === 0 ? Constants.NO_PARENT : `msg-${i - 1}`;
    const iso = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
    const legacyFields = options.legacy
      ? `"_id":"6615516574dc2ddcdebe${String(i).padStart(4, '0')}","__v":0,`
      : '';
    const extra = options.extraField ? options.extraField(i) : '';
    parts.push(
      `${sep}{${legacyFields}"messageId":"${id}","parentMessageId":"${parentId}","sender":"${i % 2 === 0 ? 'User' : 'GPT'}","text":"Message ${i}","isCreatedByUser":${i % 2 === 0},"createdAt":"${iso}",${extra}"children":[`,
    );
  }
  for (let i = count - 1; i >= 0; i--) {
    const tail = options.legacy ? '' : `,"depth":${i},"siblingIndex":0`;
    parts.push(`]${tail}}`);
  }
  parts.push(']}');
  return parts.join('');
}

function buildBranchedRecursiveJson(
  stemLength: number,
  branchCount: number,
  branchLength: number,
): string {
  const parts: string[] = [
    '{"conversationId":"convo-branch","endpoint":"openAI","title":"Branched Chat","exportAt":"2026-12-25T13:11:56.813Z","branches":true,"recursive":true,"messages":[',
  ];
  for (let i = 0; i < stemLength; i++) {
    const id = `stem-${i}`;
    const parentId = i === 0 ? Constants.NO_PARENT : `stem-${i - 1}`;
    parts.push(
      `{"messageId":"${id}","parentMessageId":"${parentId}","text":"Stem ${i}","createdAt":"${new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString()}","children":[`,
    );
  }
  for (let b = 0; b < branchCount; b++) {
    if (b > 0) {
      parts.push(',');
    }
    for (let j = 0; j < branchLength; j++) {
      const id = `b${b}-${j}`;
      const parentId = j === 0 ? `stem-${stemLength - 1}` : `b${b}-${j - 1}`;
      parts.push(
        `{"messageId":"${id}","parentMessageId":"${parentId}","text":"Branch ${b} step ${j}","createdAt":"${new Date(Date.UTC(2026, 0, 1, 1, b, j)).toISOString()}","children":[`,
      );
    }
    for (let j = 0; j < branchLength; j++) {
      parts.push(']}');
    }
  }
  for (let i = 0; i < stemLength; i++) {
    parts.push(']}');
  }
  parts.push(']}');
  return parts.join('');
}

describe('deep recursive LibreChat JSON parsing and flattening', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'conversation-json-'));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it.each([63, 64, 70, 500, 5000])(
    'parses and flattens %i-message linear recursive exports identically across both paths',
    async (count) => {
      const json = buildLinearRecursiveJson(count);
      const path = join(dir, `long-${count}.json`);
      await writeFile(path, json);

      const viaFile = (await readJsonExport(path)) as ParsedLibreChat;
      expect(viaFile.conversationId).toBe('convo-1');
      const flatMessages = viaFile.recursive
        ? flattenLibreChatMessages(viaFile.messages ?? [])
        : (viaFile.messages ?? []);
      expect(flatMessages).toHaveLength(count);
      expect(flatMessages[0]).toMatchObject({
        messageId: 'msg-0',
        parentMessageId: Constants.NO_PARENT,
        text: 'Message 0',
        depth: 0,
        siblingIndex: 0,
      });
      expect(flatMessages[count - 1]).toMatchObject({
        messageId: `msg-${count - 1}`,
        parentMessageId: `msg-${count - 2}`,
        text: `Message ${count - 1}`,
        depth: count - 1,
        siblingIndex: 0,
      });
      expect(flatMessages.every((m) => !('children' in m))).toBe(true);

      const archive = await openExport({ path, limits, signal: new AbortController().signal });
      try {
        const rows = [];
        for await (const row of conversations(archive)) {
          rows.push(row);
        }
        expect(rows).toHaveLength(1);
        expect(rows[0].format).toBe('LibreChat');
        expect(JSON.stringify(rows[0].data)).toBe(JSON.stringify(viaFile));
      } finally {
        await archive.close();
      }
    },
  );

  it('preserves branches, pre-order DFS order, parent links, and rich message fields', () => {
    const branched = parse(
      Buffer.from(buildBranchedRecursiveJson(80, 3, 40)),
      limits,
    ) as ParsedLibreChat;
    expect(branched.messages).toHaveLength(80 + 3 * 40);
    expect(branched.messages![0].parentMessageId).toBe(Constants.NO_PARENT);
    expect(branched.messages![79].messageId).toBe('stem-79');
    expect(branched.messages![80]).toMatchObject({
      messageId: 'b0-0',
      parentMessageId: 'stem-79',
    });
    expect(branched.messages![120]).toMatchObject({
      messageId: 'b1-0',
      parentMessageId: 'stem-79',
    });
    expect(branched.messages![160]).toMatchObject({
      messageId: 'b2-0',
      parentMessageId: 'stem-79',
    });

    const rich = parse(
      Buffer.from(
        buildLinearRecursiveJson(80, {
          extraField: (i) => {
            if (i === 10) {
              return '"content":[{"type":"think","think":"step \\"1\\" café 日本語 🚀"},{"type":"tool_call","tool_call":{"type":"function","function":{"name":"calc","arguments":"{\\"x\\":1}","output":"2"}}},{"type":"text","text":"answer"}],';
            }
            if (i === 20) {
              return '"files":[{"file_id":"f-1","filename":"report.pdf","type":"application/pdf"}],';
            }
            if (i === 30) {
              return '"feedback":{"rating":"thumbsUp","tag":{"key":"helpful"}},';
            }
            return '';
          },
        }),
      ),
      limits,
    ) as ParsedLibreChat;
    expect(rich.messages).toHaveLength(80);
    expect(rich.messages![10].content).toEqual([
      { type: 'think', think: 'step "1" café 日本語 🚀' },
      {
        type: 'tool_call',
        tool_call: {
          type: 'function',
          function: { name: 'calc', arguments: '{"x":1}', output: '2' },
        },
      },
      { type: 'text', text: 'answer' },
    ]);
    expect(rich.messages![20].files).toEqual([
      { file_id: 'f-1', filename: 'report.pdf', type: 'application/pdf' },
    ]);
    expect(rich.messages![30].feedback).toEqual({
      rating: 'thumbsUp',
      tag: { key: 'helpful' },
    });
  });

  it('supports legacy v0.8.9 exports, messagesTree, pretty JSON, key reordering, and file-only ancestors', () => {
    const legacyTree = parse(
      Buffer.from(
        buildLinearRecursiveJson(80, { key: 'messagesTree', legacy: true, pretty: true }),
      ),
      limits,
    ) as ParsedLibreChat;
    expect(legacyTree.recursive).toBe(false);
    expect(legacyTree.messagesTree).toHaveLength(80);
    expect(legacyTree.messagesTree![79].parentMessageId).toBe('msg-78');

    // Reordered keys: children before messageId/text, conversationId and recursive after messages
    const parts = ['{"messages":['];
    for (let i = 0; i < 80; i++) {
      parts.push('{"children":[');
    }
    for (let i = 79; i >= 0; i--) {
      const body =
        i === 40
          ? `"text":"","files":[{"file_id":"img-40"}],"messageId":"m-${i}"`
          : `"text":"msg ${i}","messageId":"m-${i}"`;
      parts.push(`],${body}}`);
    }
    parts.push('],"recursive":true,"conversationId":"reordered-1"}');
    const reordered = parse(Buffer.from(parts.join('')), limits) as ParsedLibreChat;
    expect(reordered.conversationId).toBe('reordered-1');
    expect(reordered.messages).toHaveLength(80);
    expect(reordered.messages![40]).toMatchObject({
      messageId: 'm-40',
      parentMessageId: 'm-39',
      files: [{ file_id: 'img-40' }],
    });
    expect(reordered.messages![41]).toMatchObject({
      messageId: 'm-41',
      parentMessageId: 'm-40',
    });
  });

  it('parses a 5000-message recursive LibreChat export inside a ZIP archive', async () => {
    const zip = new JSZip().file('long-chat.json', buildLinearRecursiveJson(5000));
    const path = join(dir, 'export.zip');
    await writeFile(path, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
    const archive = await openExport({ path, limits, signal: new AbortController().signal });
    try {
      const rows = [];
      for await (const row of conversations(archive)) {
        rows.push(row);
      }
      expect(rows).toHaveLength(1);
      expect(rows[0].format).toBe('LibreChat');
      expect((rows[0].data as unknown as ParsedLibreChat).messages).toHaveLength(5000);
    } finally {
      await archive.close();
    }
  });

  it('preserves shallow <=63-message parse shape for digest compatibility, handles UTF-8 BOM on deep exports, and re-parents past empty messages', () => {
    // 63 messages stays within default maxDepth (128) and preserves the exact JSON.parse shape
    const raw63 = buildLinearRecursiveJson(63);
    const parsed63 = parse(Buffer.from(raw63), limits) as ParsedLibreChat;
    expect(parsed63.recursive).toBe(true);
    expect(JSON.stringify(parsed63)).toBe(JSON.stringify(JSON.parse(raw63)));

    // Deep export with leading UTF-8 BOM succeeds just like shallow BOM files
    const bom70 = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(buildLinearRecursiveJson(70)),
    ]);
    const parsedBom70 = parse(bom70, limits) as ParsedLibreChat;
    expect(parsedBom70.messages).toHaveLength(70);

    // An empty/null-text message in the middle of a deep chain does not drop its descendants
    const withEmptyMiddle = buildLinearRecursiveJson(70).replace(
      '"text":"Message 10"',
      '"text":null',
    );
    const parsedEmpty = parse(Buffer.from(withEmptyMiddle), limits) as ParsedLibreChat;
    expect(parsedEmpty.messages).toHaveLength(69);
    expect(parsedEmpty.messages![9].messageId).toBe('msg-9');
    expect(parsedEmpty.messages![10]).toMatchObject({
      messageId: 'msg-11',
      parentMessageId: 'msg-9',
    });

    // Same empty-middle re-parenting behavior on the shallow flattener path
    const shallowEmpty = buildLinearRecursiveJson(10).replace('"text":"Message 4"', '"text":""');
    const parsedShallow = parse(Buffer.from(shallowEmpty), limits) as ParsedLibreChat;
    const flatShallow = flattenLibreChatMessages(parsedShallow.messages ?? []);
    expect(flatShallow).toHaveLength(9);
    expect(flatShallow[4]).toMatchObject({
      messageId: 'msg-5',
      parentMessageId: 'msg-3',
    });
  });

  it('enforces custom lower and higher maxDepth identically at root and deep messages', () => {
    // Plain 200-message recursive chat fits within maxDepth: 4 (root=1, messages=2, message=3)
    const plain200 = Buffer.from(buildLinearRecursiveJson(200));
    expect(() => parse(plain200, { ...limits, maxDepth: 2 })).toThrow(ZipBombError);
    expect((parse(plain200, { ...limits, maxDepth: 3 }) as ParsedLibreChat).messages).toHaveLength(
      200,
    );

    // At maxDepth: 6, a field inside message #0 or message #150 may nest 3 levels (3 + 3 = 6),
    // while 4 levels (3 + 4 = 7) is rejected at both positions.
    const custom = { ...limits, maxDepth: 6 };
    const okRoot = Buffer.from(
      buildLinearRecursiveJson(160, { extraField: (i) => (i === 0 ? '"extra":[[[1]]],' : '') }),
    );
    const okDeep = Buffer.from(
      buildLinearRecursiveJson(160, { extraField: (i) => (i === 150 ? '"extra":[[[1]]],' : '') }),
    );
    const badRoot = Buffer.from(
      buildLinearRecursiveJson(160, { extraField: (i) => (i === 0 ? '"extra":[[[[1]]]],' : '') }),
    );
    const badDeep = Buffer.from(
      buildLinearRecursiveJson(160, { extraField: (i) => (i === 150 ? '"extra":[[[[1]]]],' : '') }),
    );
    expect((parse(okRoot, custom) as ParsedLibreChat).messages).toHaveLength(160);
    expect((parse(okDeep, custom) as ParsedLibreChat).messages).toHaveLength(160);
    expect(() => parse(badRoot, custom)).toThrow(ZipBombError);
    expect(() => parse(badDeep, custom)).toThrow(ZipBombError);
  });

  it.each([
    ['deep arrays', '['.repeat(129) + ']'.repeat(129)],
    ['deep objects', '{"a":'.repeat(129) + '1' + '}'.repeat(129)],
    ['deep root children without conversationId', '{"children":['.repeat(70) + ']}'.repeat(70)],
    [
      'deep children inside options',
      '{"conversationId":"c","recursive":true,"options":' +
        '{"children":['.repeat(70) +
        ']}'.repeat(70) +
        ',"messages":[]}',
    ],
    [
      'deep children inside a message feedback field',
      '{"conversationId":"c","recursive":true,"messages":[{"messageId":"m1","text":"hi","feedback":' +
        '{"children":['.repeat(70) +
        ']}'.repeat(70) +
        '}]}',
    ],
    [
      'deep children whose objects are not LibreChat messages',
      '{"conversationId":"c","recursive":true,"messages":[' +
        '{"children":['.repeat(70) +
        ']}'.repeat(70) +
        ']}',
    ],
    [
      'deep children missing messageId',
      '{"conversationId":"c","recursive":true,"messages":[' +
        '{"text":"not a real msg","children":['.repeat(70) +
        ']}'.repeat(70) +
        ']}',
    ],
    [
      'deep nested arrays inside children',
      '{"conversationId":"c","recursive":true,"messages":[{"messageId":"m1","text":"hi","children":' +
        '['.repeat(128) +
        ']'.repeat(128) +
        '}]}',
    ],
    [
      'deep object value for children',
      '{"conversationId":"c","recursive":true,"messages":[{"messageId":"m1","text":"hi","children":' +
        '{"children":'.repeat(128) +
        '1' +
        '}'.repeat(128) +
        '}]}',
    ],
    [
      'deep messages when recursive is false',
      buildLinearRecursiveJson(70).replace('"recursive":true', '"recursive":false'),
    ],
    [
      'deep messages when recursive is overwritten to false after messages',
      buildLinearRecursiveJson(70).slice(0, -1) + ',"recursive":false}',
    ],
    [
      'deep messages when conversationId is overwritten to empty after messages',
      buildLinearRecursiveJson(70).slice(0, -1) + ',"conversationId":""}',
    ],
  ])('refuses hostile file: %s', (_label, payload) => {
    expect(() => parse(Buffer.from(payload), limits)).toThrow(ZipBombError);
  });

  it('still enforces maxNodes on deep recursive exports', () => {
    const payload = Buffer.from(buildLinearRecursiveJson(70));
    expect(() => parse(payload, { ...limits, maxNodes: 200 })).toThrow(ZipBombError);
  });

  it.each([
    ['truncated deep LibreChat export', buildLinearRecursiveJson(80).slice(0, -50)],
    ['trailing comma in deep LibreChat export', buildLinearRecursiveJson(70).replace(']}', ',]}')],
    ['trailing garbage after deep LibreChat export', buildLinearRecursiveJson(70) + ' trailing'],
  ])('rejects malformed deep JSON with InvalidExport: %s', (_label, payload) => {
    expect(() => parse(Buffer.from(payload), limits)).toThrow(InvalidExport);
  });

  it('rejects invalid UTF-8 inside deep JSON with InvalidExport', () => {
    const head = Buffer.from(buildLinearRecursiveJson(70).slice(0, -10));
    const bad = Buffer.concat([head, Buffer.from([0xff, 0xfe])]);
    expect(() => parse(bad, limits)).toThrow(InvalidExport);
  });

  it('does not pollute Object.prototype via __proto__ keys in deep exports', () => {
    const payload = buildLinearRecursiveJson(70).replace(
      '"recursive":true,',
      '"recursive":true,"__proto__":{"polluted":true},',
    );
    const parsed = parse(Buffer.from(payload), limits) as Record<string, unknown>;
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
  });

  it('flattens deep in-memory trees iteratively and rejects cycles or aliased nodes', () => {
    let tail: Record<string, unknown> = {
      messageId: 'm-4999',
      text: 'msg 4999',
      children: [],
    };
    for (let i = 4998; i >= 0; i--) {
      tail = {
        messageId: `m-${i}`,
        text: `msg ${i}`,
        children: [tail],
      };
    }
    const flat = flattenLibreChatMessages([tail]);
    expect(flat).toHaveLength(5000);
    expect(flat[0].parentMessageId).toBe(Constants.NO_PARENT);
    expect(flat[4999].parentMessageId).toBe('m-4998');

    const cyclic: Record<string, unknown> = { messageId: 'a', text: 'a', children: [] };
    (cyclic.children as unknown[]).push(cyclic);
    try {
      flattenLibreChatMessages([cyclic]);
      throw new Error('Expected cyclic tree to throw');
    } catch (error) {
      expect(isConversationImportError(error)).toBe(true);
    }

    const shared = { messageId: 's', text: 's', children: [] };
    expect(() =>
      flattenLibreChatMessages([{ messageId: 'r', text: 'r', children: [shared, shared] }]),
    ).toThrow(/Invalid LibreChat message tree/);
  });
});
