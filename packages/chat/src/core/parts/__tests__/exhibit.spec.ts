import { ContentTypes, TOOL_DISPATCHER_NAME } from 'librechat-data-provider';
import type { StoredContentPart } from 'librechat-data-provider';
import {
  parseDraft,
  parseRefusal,
  parsePublished,
  hasArtifactCall,
  lockedArtifacts,
  parseFileChanges,
  writingArtifacts,
  openableArtifacts,
} from '../exhibit';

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

  it('reads how many problems were found, also when the report itself was cut off', () => {
    const faulty = result('artifact_a', 1).replace('"entry"', '"problems":7,"entry"');
    expect(parsePublished(faulty)?.problems).toBe(7);
    expect(parsePublished(`${faulty.slice(0, faulty.indexOf(',"entry"'))}\n…\n}`)?.problems).toBe(
      7,
    );
    expect(parsePublished(result('artifact_a', 1, '","problems":7'))?.problems).toBeUndefined();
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

describe('openableArtifacts', () => {
  it('lists each artifact once, at its newest version', () => {
    const found = openableArtifacts([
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

  it('knows of what a call has saved before it answered, and believes the answer after that', () => {
    const early = { artifactId: 'artifact_a', version: 2, kind: 'html', title: 'Early' } as const;
    const saved = { 'update_artifact-call': early };
    const before = call('create_artifact', result('artifact_a', 1));
    const found = (output?: string) =>
      openableArtifacts([before, call('update_artifact', output)], saved);
    expect(found()).toEqual([{ ...early, isPending: true }]);
    expect(found('The run was stopped')).toEqual([{ ...early, isPending: false }]);
    expect(found(result('artifact_a', 2))).toEqual([{ ...early, title: 'Report' }]);
    expect(found('{"error":{"code":"unavailable"}}')).toHaveLength(1);
    const refused = found('{"saved":false,"error":{"code":"edits_failed"}}');
    expect(refused).toEqual([expect.objectContaining({ artifactId: 'artifact_a', version: 1 })]);
  });

  it('has what was read as well, below what was published at the same version', () => {
    const read = (version: number) =>
      call(
        'read_artifact',
        result('artifact_a', version).replace(',"kind"', ',"live_version":9$&'),
      );
    const found = (...parts: StoredContentPart[]) =>
      openableArtifacts(parts).map(({ version, isRead }) => [version, isRead]);
    const update = call('update_artifact', result('artifact_a', 4));
    expect(found(read(3))).toEqual([[3, true]]);
    expect(found(read(3), update)).toEqual([[4, undefined]]);
    expect(found(update, read(4))).toEqual([[4, undefined]]);
    expect(found(update, read(1))).toEqual([[4, undefined]]);
    expect(found(update, read(5))).toEqual([[5, true]]);
  });

  it('believes only the artifact tools', () => {
    expect(
      openableArtifacts([
        call('list_artifacts', result('artifact_a', 1)),
        call('create_artifact_mcp_server', result('artifact_b', 1)),
      ]),
    ).toEqual([]);
  });

  it('unwraps dispatched call_tool artifact calls across openable, locked, and writing helpers', () => {
    const dispatchedCreate: StoredContentPart = {
      type: ContentTypes.TOOL_CALL,
      tool_call: {
        id: 'disp-create',
        name: TOOL_DISPATCHER_NAME,
        args: JSON.stringify({ name: 'create_artifact', arguments: {} }),
        dispatched: { name: 'create_artifact', args: {} },
        output: result('artifact_disp', 1, 'Dispatched'),
        type: 'tool_call',
      },
    };
    const dispatchedRead: StoredContentPart = {
      type: ContentTypes.TOOL_CALL,
      tool_call: {
        id: 'disp-read',
        name: TOOL_DISPATCHER_NAME,
        args: JSON.stringify({ name: 'read_artifact', arguments: { artifact_id: 'artifact_r' } }),
        dispatched: { name: 'read_artifact', args: { artifact_id: 'artifact_r' } },
        output: result('artifact_r', 2, 'Read Dispatched'),
        type: 'tool_call',
      },
    };
    const dispatchedLocked: StoredContentPart = {
      type: ContentTypes.TOOL_CALL,
      tool_call: {
        id: 'disp-locked',
        name: TOOL_DISPATCHER_NAME,
        args: JSON.stringify({ name: 'read_artifact', arguments: {} }),
        dispatched: { name: 'read_artifact', args: {} },
        output: JSON.stringify({
          shared: false,
          version: 1,
          kind: 'html',
          title: 'Private Report',
        }),
        type: 'tool_call',
      },
    };
    const streamingUpdate: StoredContentPart = {
      type: ContentTypes.TOOL_CALL,
      tool_call: {
        id: 'disp-writing',
        name: TOOL_DISPATCHER_NAME,
        args: JSON.stringify({
          name: 'update_artifact',
          arguments: { artifact_id: 'artifact_live', base_version: 1 },
        }),
        type: 'tool_call',
      },
    };

    expect(hasArtifactCall([dispatchedCreate])).toBe(true);
    expect(openableArtifacts([dispatchedCreate, dispatchedRead])).toEqual([
      { artifactId: 'artifact_disp', version: 1, kind: 'html', title: 'Dispatched' },
      {
        artifactId: 'artifact_r',
        version: 2,
        kind: 'html',
        title: 'Read Dispatched',
        isRead: true,
      },
    ]);
    expect(lockedArtifacts([dispatchedLocked])).toEqual([
      { version: 1, kind: 'html', title: 'Private Report' },
    ]);
    expect(writingArtifacts([streamingUpdate])).toEqual([
      {
        callId: 'disp-writing',
        args: JSON.stringify({ artifact_id: 'artifact_live', base_version: 1 }),
        artifactId: 'artifact_live',
      },
    ]);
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

describe('writingArtifacts', () => {
  const writer = (
    id: string,
    name: string,
    args: string | object,
    rest = {},
  ): StoredContentPart => ({
    type: ContentTypes.TOOL_CALL,
    tool_call: { id, name, args, type: 'tool_call', ...rest },
  });

  it('says what each call is at, and for an update only which artifact it changes', () => {
    const args = '{"title":"Report","kind":"html","files":[{"pa';
    const change = '{"artifact_id":"artifact_a","base_version":1';
    expect(
      writingArtifacts([
        writer('new', 'create_artifact', args),
        writer('early', 'create_artifact', '{"title":"Report","kind":"ht'),
        writer('change', 'update_artifact', change),
      ]),
    ).toEqual([
      { callId: 'new', args, kind: 'html' },
      { callId: 'early', args: '{"title":"Report","kind":"ht', kind: undefined },
      { callId: 'change', args: change, artifactId: 'artifact_a' },
    ]);
  });

  it('leaves out calls that have answered, were ended, have not begun or are of other tools', () => {
    expect(
      writingArtifacts([
        writer('a', 'create_artifact', '{"kind":"html"', { output: result('artifact_a', 1) }),
        writer('b', 'create_artifact', '{"kind":"html"', { runStepStatus: 'cancelled' }),
        writer('c', 'create_artifact', ''),
        writer('', 'create_artifact', '{"kind":"html"'),
        writer('d', 'read_artifact', '{"artifact_id":"artifact_a"'),
        { type: ContentTypes.TEXT, text: '{"kind":"html"' },
        undefined,
      ]),
    ).toEqual([]);
  });
});

describe('parseDraft', () => {
  const html = { path: 'index.html', content: '<h1>Garden</h1>' };
  const css = { path: 'style.css', content: 'h1 { color: red }' };
  const draft = (args: object) => parseDraft(JSON.stringify(args));

  it('reads an artifact at every length of its arguments', () => {
    const args = JSON.stringify({ title: 'Report', kind: 'html', files: [html] });
    for (let length = 0; length <= args.length; length++) {
      const { content } = parseDraft(args.slice(0, length));
      expect(html.content.startsWith(content)).toBe(true);
    }
    expect(parseDraft(args)).toEqual({ ...html, title: 'Report', kind: 'html' });
    expect(parseDraft(args.slice(0, -9)).content).toBe('<h1>Garden');
  });

  it('shows the page of an artifact, not a style that was written before it', () => {
    expect(draft({ kind: 'html', files: [css] }).content).toBe('');
    expect(draft({ kind: 'html', files: [css, html] })).toMatchObject(html);
    expect(draft({ kind: 'html', files: [{ ...html, path: 'about.html' }, html] })).toMatchObject(
      html,
    );
  });

  it('shows the file of a React artifact that is being written, whatever its entry is', () => {
    const files = [
      { path: 'App.tsx', content: 'one' },
      { path: 'Chart.tsx', content: 'two' },
    ];
    expect(draft({ title: 'Sales', kind: 'react', entry: 'App.tsx', files })).toEqual({
      ...files[1],
      title: 'Sales',
      kind: 'react',
    });
    expect(parseDraft('{"kind":"react","files":[')).toEqual({ kind: 'react', content: '' });
  });

  it('shows the entry that the call names', () => {
    const files = [html, { path: 'start.html', content: 'start' }];
    expect(draft({ kind: 'html', entry: 'start.html', files }).content).toBe('start');
    expect(draft({ kind: 'html', entry: 'later.html', files }).content).toBe('');
  });

  it('shows a document or a diagram whatever its file is called', () => {
    const file = { path: 'notes', content: '# Notes' };
    expect(draft({ kind: 'document', files: [file] })).toMatchObject(file);
  });
});
