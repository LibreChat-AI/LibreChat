import { hashArtifactContent, parseArtifactAttributes, selectArtifact } from './select';

const html = (attributes: string, body: string, close = true) =>
  `:::artifact{${attributes}}\n\`\`\`html\n${body}\n\`\`\`\n${close ? ':::' : ''}`;

describe('parseArtifactAttributes', () => {
  it('reads quoted and bare values and decodes entities', () => {
    expect(
      parseArtifactAttributes(
        ':::artifact{identifier="a-b" type=\'text/html\' title="Q&amp;A &quot;v2&quot;" x=bare}',
      ),
    ).toEqual({ identifier: 'a-b', type: 'text/html', title: 'Q&A "v2"', x: 'bare' });
  });

  it('returns nothing without braces', () => {
    expect(parseArtifactAttributes(':::artifact')).toEqual({});
  });
});

describe('selectArtifact', () => {
  const selector = { identifier: 'chart', type: 'text/html', title: 'Chart' };

  it('returns the content inside the code fence of the matching artifact', () => {
    const text = `Here it is.\n\n${html('identifier="chart" type="text/html" title="Chart"', '<p>1</p>')}\n\nDone.`;
    expect(selectArtifact({ text }, selector)).toEqual({
      identifier: 'chart',
      title: 'Chart',
      rawType: 'text/html',
      type: 'text/html',
      content: '<p>1</p>',
      complete: true,
    });
  });

  it('reads text content parts and takes the last artifact with the same key', () => {
    const content = [
      { type: 'text', text: html('identifier="chart" type="text/html" title="Chart"', 'old') },
      { type: 'tool_call' },
      { type: 'text', text: html('identifier="chart" type="text/html" title="Chart"', 'new') },
    ];
    expect(selectArtifact({ content }, selector)?.content).toBe('new');
  });

  it('matches a short type spelling against the panel’s normalized type', () => {
    const text = html('identifier="chart" type="html" title="Chart"', '<p>1</p>');
    expect(selectArtifact({ text }, selector)?.type).toBe('text/html');
  });

  it('uses the panel defaults for missing attributes', () => {
    const text = html('type="text/html"', '<p>1</p>');
    expect(
      selectArtifact(
        { text },
        { identifier: 'lc-no-identifier', type: 'text/html', title: 'untitled' },
      )?.content,
    ).toBe('<p>1</p>');
  });

  it('finds nothing when a key differs', () => {
    const text = html('identifier="chart" type="text/html" title="Chart"', '<p>1</p>');
    expect(selectArtifact({ text }, { ...selector, title: 'Other' })).toBeNull();
    expect(selectArtifact({ text }, { ...selector, identifier: 'other' })).toBeNull();
    expect(selectArtifact({ text }, { ...selector, type: 'image/svg+xml' })).toBeNull();
  });

  it('reports an artifact the reply cut off and a type the library does not take', () => {
    const open = html('identifier="chart" type="text/html" title="Chart"', '<p>1', false);
    expect(selectArtifact({ text: open }, selector)?.complete).toBe(false);

    const code =
      ':::artifact{identifier="c" type="application/vnd.code" title="a.py"}\nprint(1)\n:::';
    const found = selectArtifact(
      { text: code },
      { identifier: 'c', type: 'application/vnd.code', title: 'a.py' },
    );
    expect(found).toMatchObject({ type: null, rawType: 'application/vnd.code' });
  });
});

describe('hashArtifactContent', () => {
  it('is a stable sha-256 hex digest', () => {
    expect(hashArtifactContent('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});
