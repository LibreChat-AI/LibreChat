import {
  isArtifactLocked,
  lockArtifactResult,
  parseLockedOutcome,
  parseArtifactResult,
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
