import { ContentTypes } from 'librechat-data-provider';
import type { StoredContentPart } from 'librechat-data-provider';
import { parseFileChanges, parsePublished, parseRefusal, publishedArtifacts } from '../exhibit';

const result = (artifactId: string, version: number, title = 'Report') =>
  JSON.stringify({ artifact_id: artifactId, version, kind: 'html', title, entry: 'index.html' });

const call = (name: string, output?: string): StoredContentPart => ({
  type: ContentTypes.TOOL_CALL,
  tool_call: { id: `${name}-call`, name, args: '{}', output, type: 'tool_call' },
});

describe('parsePublished', () => {
  it('reads what was published', () => {
    expect(parsePublished(result('artifact_a-1', 3, 'The "big" report\n2026'))).toEqual({
      artifactId: 'artifact_a-1',
      version: 3,
      kind: 'html',
      title: 'The "big" report\n2026',
    });
  });

  it('reads a result whose end was cut off, also inside the title', () => {
    const whole = result('artifact_a', 12, 'A long title that does not fit');
    const cut = `${whole.slice(0, whole.indexOf(' that'))}\n…\n"title":"another","size":12}]}`;
    expect(parsePublished(cut)).toMatchObject({ artifactId: 'artifact_a', title: 'A long title' });
  });

  it.each([
    ['no output', undefined],
    ['a refusal', '{"saved":false,"error":{"code":"syntax_error"}}'],
    ['an unknown kind', '{"artifact_id":"a","version":1,"kind":"video","title":"x"}'],
    ['a result that only mentions an artifact', `Saved ${result('artifact_a', 1)}`],
  ])('finds nothing in %s', (_case, output) => {
    expect(parsePublished(output)).toBeUndefined();
  });
});

it('reads the code of a refusal', () => {
  const error = { code: 'version_conflict', live_version: 4 };
  expect(parseRefusal(JSON.stringify({ saved: false, live_version: 4, error }))).toBe(error.code);
  expect(parseRefusal(result('artifact_a', 1))).toBeUndefined();
});

describe('publishedArtifacts', () => {
  it('lists each artifact once, at its newest version', () => {
    const found = publishedArtifacts([
      call('create_artifact', result('artifact_a', 1)),
      undefined,
      call('update_artifact', result('artifact_a', 2, 'Renamed')),
      call('create_artifact', result('artifact_b', 1)),
      call('update_artifact', '{"saved":false,"error":{"code":"busy"}}'),
      call('create_artifact'),
    ]);
    expect(found.map(({ artifactId, version, title }) => [artifactId, version, title])).toEqual([
      ['artifact_a', 2, 'Renamed'],
      ['artifact_b', 1, 'Report'],
    ]);
  });

  it('believes only the tools that publish', () => {
    expect(
      publishedArtifacts([
        call('read_artifact', result('artifact_a', 1)),
        call('create_artifact_mcp_server', result('artifact_b', 1)),
      ]),
    ).toEqual([]);
  });
});

describe('parseFileChanges', () => {
  const create = {
    title: 'Report',
    files: [
      { path: 'index.html', content: '<h1>"Hello"</h1>\n' },
      { path: 'style.css', content: 'h1 { color: red }' },
    ],
  };
  const update = {
    files: [{ path: 'new.css', content: 'p {}' }],
    edits: [
      { path: 'index.html', old_text: 'Hello', new_text: 'Goodbye' },
      { path: 'other.html', old_text: 'a', new_text: 'b' },
      { path: 'index.html', old_text: 'red', new_text: '' },
    ],
  };

  it('reads files from an object and from text', () => {
    expect(parseFileChanges(create)).toEqual(create.files);
    expect(parseFileChanges(JSON.stringify(create))).toEqual(create.files);
  });

  it('reads files while they arrive', () => {
    const text = JSON.stringify(create);
    expect(parseFileChanges(text.slice(0, text.indexOf(' color')))).toEqual([
      create.files[0],
      { path: 'style.css', content: 'h1 {' },
    ]);
  });

  it('groups the edits of a file', () => {
    expect(parseFileChanges(update)).toEqual([
      update.files[0],
      {
        path: 'index.html',
        edits: [
          { oldText: 'Hello', newText: 'Goodbye' },
          { oldText: 'red', newText: '' },
        ],
      },
      { path: 'other.html', edits: [{ oldText: 'a', newText: 'b' }] },
    ]);
  });

  it('lists the files that are removed', () => {
    const remove = ['style.css', 'old.js'];
    expect(parseFileChanges({ remove })).toEqual(remove.map((path) => ({ path, isRemoved: true })));
    expect(parseFileChanges({ ...update, remove })).toHaveLength(5);
  });

  it.each([undefined, '', '{', '[]', '{"files":"x","edits":[null,3]}'])('survives %j', (args) => {
    expect(parseFileChanges(args)).toEqual([]);
  });
});
