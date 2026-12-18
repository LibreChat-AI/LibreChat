import { gfm } from 'micromark-extension-gfm';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { ContentTypes } from 'librechat-data-provider';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { directive } from 'micromark-extension-directive';
import { directiveFromMarkdown } from 'mdast-util-directive';
import {
  splitMarkdownIntoBlocks,
  splitMarkdownIntoBlocksUncached,
} from '../../parts/splitMarkdown';
import { isEditablePart } from '../../parts/editableParts';
import { artifactDirective } from '../artifact';

type DirectiveNode = {
  type: string;
  name?: string;
  attributes?: Record<string, string | null | undefined>;
  value?: string;
  children?: DirectiveNode[];
};

const parse = (content: string): DirectiveNode =>
  fromMarkdown(content, {
    extensions: [gfm(), directive(), artifactDirective()],
    mdastExtensions: [gfmFromMarkdown(), directiveFromMarkdown()],
  }) as DirectiveNode;

describe('artifactDirective', () => {
  it.each([
    [
      'comma-separated double-quoted attributes',
      ':::artifact{identifier="chart", type="image/svg+xml", title="Chart"}\nbody\n:::',
      { identifier: 'chart', type: 'image/svg+xml', title: 'Chart' },
    ],
    [
      'commas without trailing spaces',
      ':::artifact{identifier="chart",type="image/svg+xml",title="Chart"}\nbody\n:::',
      { identifier: 'chart', type: 'image/svg+xml', title: 'Chart' },
    ],
    [
      'commas inside quoted attribute values alongside separator commas',
      ':::artifact{identifier="sales", title="Q1, Q2, Q3", type="text/markdown"}\nbody\n:::',
      { identifier: 'sales', title: 'Q1, Q2, Q3', type: 'text/markdown' },
    ],
    [
      'single-quoted, unquoted, and trailing-comma attributes',
      ':::artifact{identifier=chart, type=\'text/html\', title="Chart",}\nbody\n:::',
      { identifier: 'chart', type: 'text/html', title: 'Chart' },
    ],
    [
      'mixed space and comma separators with space before comma',
      ':::artifact{identifier="chart" type="text/html" , title="Chart"}\nbody\n:::',
      { identifier: 'chart', type: 'text/html', title: 'Chart' },
    ],
  ])('parses %s as an artifact container directive', (_label, source, expected) => {
    const [node] = parse(source).children ?? [];
    expect(node?.type).toBe('containerDirective');
    expect(node?.name).toBe('artifact');
    expect(node?.attributes).toEqual(expected);
  });

  it('parses comma-separated leaf artifact directives', () => {
    const [node] =
      parse('::artifact{identifier="chart", type="image/svg+xml", title="Chart"}').children ?? [];
    expect(node?.type).toBe('leafDirective');
    expect(node?.name).toBe('artifact');
    expect(node?.attributes).toEqual({
      identifier: 'chart',
      type: 'image/svg+xml',
      title: 'Chart',
    });
  });

  it.each([
    [
      'a space before the opening brace',
      ':::artifact {identifier="doc", type="text/markdown", title="Doc"}\nbody\n:::',
    ],
    [
      'attributes split across lines',
      ':::artifact{identifier="doc",\ntype="text/markdown", title="Doc"}\nbody\n:::',
    ],
    [
      'trailing text after the closing brace',
      ':::artifact{identifier="doc", type="text/markdown", title="Doc"} trailing\nbody\n:::',
    ],
    [
      'an escaped quote in a value',
      ':::artifact{identifier="doc", type="text/markdown", title="A \\"B\\""}\nbody\n:::',
    ],
    ['a leading comma', ':::artifact{, identifier="doc"}\nbody\n:::'],
    ['consecutive commas', ':::artifact{identifier="doc",, type="text/markdown"}\nbody\n:::'],
    ['a non-artifact directive', ':::note{a="1", b="2"}\nbody\n:::'],
  ])('leaves %s unparsed as plain text', (_label, source) => {
    const [node] = parse(source).children ?? [];
    expect(node?.type).toBe('paragraph');
  });

  it('leaves comma-separated artifact headers inside fenced code blocks untouched', () => {
    const snippet = [
      ':::artifact{identifier="demo", type="text/markdown", title="Demo"}',
      '# Results',
      ':::',
    ].join('\n');
    const [node] = parse(`\`\`\`markdown\n${snippet}\n\`\`\``).children ?? [];
    expect(node?.type).toBe('code');
    expect(node?.value).toBe(snippet);
  });

  it('matches incremental splitMarkdownIntoBlocks at every streamed prefix and marks the part non-editable', () => {
    const content = [
      'Intro.',
      '',
      ':::artifact{identifier="chart", type="image/svg+xml", title="Chart"}',
      '<svg viewBox="0 0 10 10"></svg>',
      ':::',
      '',
      'Outro.',
    ].join('\n');

    splitMarkdownIntoBlocks('reset');
    for (let i = 1; i <= content.length; i++) {
      const prefix = content.slice(0, i);
      expect(splitMarkdownIntoBlocks(prefix)).toEqual(splitMarkdownIntoBlocksUncached(prefix));
    }

    const blocks = splitMarkdownIntoBlocksUncached(content);
    expect(blocks.reduce((sum, block) => sum + block.artifactCount, 0)).toBe(1);
    expect(isEditablePart({ type: ContentTypes.TEXT, text: content })).toBe(false);
  });
});
