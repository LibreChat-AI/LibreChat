import { Tools, ContentTypes } from 'librechat-data-provider';
import type { TAttachment, TMessage, UIResource } from 'librechat-data-provider';
import type { UIResourceNode } from '../resources';
import { remarkResources, withoutResourceMarkers, withoutUnfinishedMarker } from '../resources';
import { buildClipboardText, hasCopyableText } from '../../clipboard';
import { buildConversationFilesIndex } from '../../media';

const parse = (...children: UIResourceNode[]) => {
  const tree: UIResourceNode = { type: 'root', children };
  remarkResources()(tree);
  return tree.children;
};
const text = (value: string): UIResourceNode => ({ type: 'text', value });
const single = (resourceId: string): UIResourceNode => ({
  type: 'mcp-ui-resource',
  data: { hName: 'mcp-ui-resource', hProperties: { resourceId } },
});
const several = (...resourceIds: string[]): UIResourceNode => ({
  type: 'mcp-ui-carousel',
  data: { hName: 'mcp-ui-carousel', hProperties: { resourceIds } },
});

describe('remarkResources', () => {
  it('puts one element in the place of each marker and keeps the text around it', () => {
    expect(parse(text('Before \\ui{a} middle \\ui{b,c} after'))).toEqual([
      text('Before '),
      single('a'),
      text(' middle '),
      several('b', 'c'),
      text(' after'),
    ]);
    expect(parse(text('\\ui{a}\\ui{b}'))).toEqual([single('a'), single('b')]);
  });

  it('reads nested text, and the nodes that follow a marker', () => {
    const tree = parse(
      { type: 'paragraph', children: [text('\\ui{a}'), { type: 'break' }, text('\\ui{b}')] },
      { type: 'strong', children: [text('x \\ui{c}')] },
    );
    expect(tree?.[0].children).toEqual([single('a'), { type: 'break' }, single('b')]);
    expect(tree?.[1].children).toEqual([text('x '), single('c')]);
  });

  it.each(['\\ui', '\\ui{}', '\\ui{,a}', '\\ui{a,}', '\\ui{a b}', 'ui{a}', ''])(
    'leaves %j as text',
    (value) => {
      expect(parse(text(value))).toEqual([text(value)]);
    },
  );

  it('leaves code alone', () => {
    const code = { type: 'inlineCode', value: '\\ui{a}' };
    expect(parse(code)).toEqual([{ type: 'inlineCode', value: '\\ui{a}' }]);
  });
});

describe('withoutUnfinishedMarker', () => {
  it.each(['\\u', '\\ui', '\\ui{', '\\ui{ab', '\\ui{ab,', '\\ui{ab,c'])('holds back %j', (tail) => {
    expect(withoutUnfinishedMarker(`See ${tail}`)).toBe('See ');
  });

  it.each(['See \\ui{a}', 'See \\ui{a} and', 'A path C:\\users', 'Plain', '```\n\\ui{a'])(
    'keeps %j',
    (value) => {
      expect(withoutUnfinishedMarker(value)).toBe(value);
    },
  );
});

describe('withoutResourceMarkers', () => {
  it.each([
    ['inside a sentence', 'See \\ui{a} here.', 'See here.'],
    ['before punctuation', 'See \\ui{a,b}.', 'See.'],
    ['at the start of a line', '\\ui{a} is the chart.', 'is the chart.'],
    ['on a line of its own', 'One.\n\n\\ui{a}\n\nTwo.', 'One.\n\nTwo.'],
    ['between a line and a paragraph', 'One.\n\\ui{a}\n\nTwo.', 'One.\n\nTwo.'],
    ['between a paragraph and a line', 'One.\n\n\\ui{a}\nTwo.', 'One.\n\nTwo.'],
    ['several on one line', 'One.\n\n\\ui{a} \\ui{b}\n\nTwo.', 'One.\n\nTwo.'],
    ['first', '\\ui{a}\n\nTwo.', 'Two.'],
    ['last', 'One.\n\n\\ui{a}', 'One.'],
    ['under a list item', '- One\n  \\ui{a}\n- Two', '- One\n- Two'],
    ['alone', '\\ui{a}', ''],
    ['with its backslash escaped', 'See \\\\ui{a} here.', 'See here.'],
  ])('drops a marker %s', (_where, source, copied) => {
    expect(withoutResourceMarkers(source)).toBe(copied);
  });

  it('keeps a marker the reply shows as code', () => {
    const source = 'Write `\\ui{a}`:\n\n```\n\\ui{a}\n```';
    expect(withoutResourceMarkers(`${source}\n\n\\ui{a}`)).toBe(source);
  });

  it('keeps text with no marker as it is, its trailing space included', () => {
    expect(withoutResourceMarkers('One.\n\n ')).toBe('One.\n\n ');
  });
});

const resource = (resourceId: string, name?: string): UIResource => ({
  resourceId,
  uri: `ui://${resourceId}`,
  mimeType: 'application/json',
  name,
});
const returned = (...resources: UIResource[]): TAttachment => ({
  type: Tools.ui_resources,
  toolCallId: 'call',
  messageId: 'reply',
  conversationId: 'convo',
  [Tools.ui_resources]: resources,
});
const message = (messageId: string, attachments?: TAttachment[]): TMessage => ({
  messageId,
  conversationId: 'convo',
  parentMessageId: null,
  isCreatedByUser: false,
  text: '',
  attachments,
});

describe('the resources of a conversation', () => {
  const messages = [
    message('one', [returned(resource('a', 'old'), resource('b'))]),
    message('two'),
    message('three', [returned(resource('a', 'new'))]),
  ];

  it('are found with its files, by id, the later record of one winning', () => {
    const found = new Map<string, UIResource>();
    buildConversationFilesIndex(messages, found);
    expect([...found.keys()]).toEqual(['a', 'b']);
    expect(found.get('a')?.name).toBe('new');
  });

  it('change nothing in the index of its files', () => {
    expect(buildConversationFilesIndex(messages, new Map())).toEqual(
      buildConversationFilesIndex(messages),
    );
  });
});

describe('copying a reply that names resources', () => {
  const part = (value: string) => ({ type: ContentTypes.TEXT as const, text: value });
  const content = [part('Sales rose.\n\n\\ui{a}'), part('\\ui{b}'), part('Ask for more.')];

  it('leaves the markers out where the surface draws them', () => {
    expect(buildClipboardText({ content, resources: true })).toBe('Sales rose.\nAsk for more.');
    expect(hasCopyableText({ content: [part('\\ui{b}')], resources: true })).toBe(false);
  });

  it('copies them as written anywhere else', () => {
    expect(buildClipboardText({ content })).toBe('Sales rose.\n\n\\ui{a}\n\\ui{b}\nAsk for more.');
  });

  it('leaves them out of a reply saved as bare text, and keeps the ones in code', () => {
    const reply = { isCreatedByUser: false, resources: true };
    expect(buildClipboardText({ ...reply, text: 'Sales rose.\n\n\\ui{a}' })).toBe('Sales rose.');
    expect(buildClipboardText({ ...reply, text: 'Write `\\ui{a}`. \\ui{b}' })).toBe(
      'Write `\\ui{a}`.',
    );
    expect(hasCopyableText({ ...reply, text: '\\ui{a}' })).toBe(false);
  });

  it.each([true, undefined])(
    'keeps a marker in a prompt (isCreatedByUser: %s)',
    (isCreatedByUser) => {
      const text = 'What is \\ui{a}?';
      expect(buildClipboardText({ text, isCreatedByUser, resources: true })).toBe(text);
    },
  );

  it('keeps a marker in a prompt that has content parts', () => {
    const typed = [part('What is \\ui{a}?')];
    expect(buildClipboardText({ content: typed, isCreatedByUser: true, resources: true })).toBe(
      'What is \\ui{a}?',
    );
  });
});
