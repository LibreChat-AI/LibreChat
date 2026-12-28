import {
  isArtifactLocked,
  lockArtifactResult,
  parseLockedOutcome,
  parseArtifactResult,
  artifactShownBy,
  isArtifactIncluded,
  includeArtifactResult,
} from './exhibits';

const note = expect.stringContaining('This call worked when it ran');

const saved = (extra: object = {}) =>
  JSON.stringify({
    artifact_id: 'artifact_a-1',
    version: 3,
    ...extra,
    kind: 'html',
    title: 'The "big" report',
    shared_with: 'users',
    files: [{ path: 'index.html', content: '<h1>SECRET</h1>' }],
  });

describe('lockArtifactResult', () => {
  it('keeps the version, the kind and the title, and nothing else', () => {
    const expected = { shared: false, version: 3, kind: 'html', title: 'The "big" report', note };
    expect(JSON.parse(lockArtifactResult(saved()))).toEqual(expected);
    expect(JSON.parse(lockArtifactResult(saved({ live_version: 7 })))).toEqual(expected);
  });

  it('can be read again, also when it is locked twice', () => {
    const locked = lockArtifactResult(saved());
    expect(isArtifactLocked(locked)).toBe(true);
    expect(parseArtifactResult(locked)).toEqual({
      version: 3,
      kind: 'html',
      title: 'The "big" report',
    });
    expect(lockArtifactResult(locked)).toBe(locked);
  });

  it('names what the page may read, and keeps it out of a shared chat', () => {
    const output =
      '{"artifact_id":"artifact_a","version":2,"kind":"html","title":"T","live":[["ware\\"house","run"],["crm","find]"]],"entry":"index.html"}';
    expect(parseArtifactResult(output)).toMatchObject({
      live: [
        ['ware"house', 'run'],
        ['crm', 'find]'],
      ],
    });
    const counted = output.replace('"live"', '"problems":3,"live"');
    expect(parseArtifactResult(counted)).toMatchObject({ problems: 3, live: expect.any(Array) });
    /** What was cut off is not guessed, and the rest can still be read. */
    const cut = parseArtifactResult(output.slice(0, output.indexOf('"find')));
    expect(cut).toEqual({ artifactId: 'artifact_a', version: 2, kind: 'html', title: 'T' });
    expect(lockArtifactResult(output)).not.toContain('run');
    const shown = artifactShownBy('create_artifact', output);
    expect(shown && includeArtifactResult(shown)).not.toContain('run');
  });

  it('says nothing about a result that it does not know', () => {
    const list = JSON.stringify({ artifacts: [JSON.parse(saved())] });
    const inspected = '{"artifact_id":"artifact_SECRET","version":2,"shared_with":"SECRET"}';
    for (const output of [list, inspected]) {
      expect(JSON.parse(lockArtifactResult(output))).toEqual({ shared: false, note });
    }
  });

  it.each([
    ['failed', { saved: false, live_version: 2, error: { code: 'edits_failed', file: 'SECRET' } }],
    ['failed', { error: { code: 'not_found', message: 'SECRET' } }],
    ['unknown', { error: { code: 'unavailable', message: 'SECRET' } }],
    ['unknown', 'Error: SECRET'],
    ['stopped', ''],
    ['stopped', undefined],
  ])('says how a call ended (%s), and not why: %j', (outcome, output) => {
    const locked = lockArtifactResult(typeof output === 'object' ? JSON.stringify(output) : output);
    expect(parseLockedOutcome(locked)).toBe(outcome);
    expect(locked).not.toContain('SECRET');
    expect(locked).not.toContain('This call worked');
    expect(Object.keys(JSON.parse(locked))).toEqual(['shared', 'outcome', 'note']);
    expect(lockArtifactResult(locked)).toBe(locked);
  });

  it('is not mistaken for what a tool answers to its owner', () => {
    expect(isArtifactLocked(saved())).toBe(false);
    expect(isArtifactLocked(undefined)).toBe(false);
    expect(parseArtifactResult(lockArtifactResult(''))).toBeUndefined();
  });
});

describe('includeArtifactResult', () => {
  const result = {
    artifact_id: 'artifact_1',
    version: 3,
    kind: 'html',
    title: 'A "quoted" title',
    problems: 2,
    files: [{ path: 'index.html', content: 'SECRET' }],
  };
  const output = JSON.stringify(result);

  it('names the version to open and nothing else', () => {
    const shown = artifactShownBy('create_artifact', output);
    const included = shown ? includeArtifactResult(shown) : '';
    expect(JSON.parse(included)).toEqual({
      shared: true,
      artifact_id: 'artifact_1',
      version: 3,
      kind: 'html',
      title: 'A "quoted" title',
    });
    expect(isArtifactIncluded(included)).toBe(true);
    expect(isArtifactLocked(included)).toBe(false);
    expect(parseArtifactResult(included)).toEqual({
      artifactId: 'artifact_1',
      version: 3,
      kind: 'html',
      title: 'A "quoted" title',
    });
  });

  it.each(['create_artifact', 'update_artifact', 'read_artifact'])('%s shows a version', (name) => {
    expect(artifactShownBy(name, output)).toMatchObject({ artifactId: 'artifact_1', version: 3 });
  });

  it.each([
    ['list_artifacts', output],
    ['inspect_artifact', output],
    ['create_artifact_mcp_server', output],
    ['update_artifact', '{"saved":false,"error":{"code":"edits_failed"}}'],
    ['create_artifact', lockArtifactResult(output)],
    ['create_artifact', undefined],
  ])('%s shows none in %s', (name, answer) => {
    expect(artifactShownBy(name, answer)).toBeUndefined();
  });

  it('is not the result of a call that was not shared', () => {
    expect(isArtifactIncluded(output)).toBe(false);
    expect(isArtifactIncluded(lockArtifactResult(output))).toBe(false);
  });
});
