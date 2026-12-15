import type { ArtifactEdit, EditInput, EditResult } from './edits';
import { EDIT_LIMITS, applyEdits } from './edits';

const LIMIT = 2 * 1024 * 1024;

const run = (
  source: string,
  edits: Array<Partial<ArtifactEdit>>,
  extra: Partial<EditInput> = {},
): EditResult =>
  applyEdits({
    sources: new Map([['index.html', source]]),
    edits: edits.map((edit) => ({ path: 'index.html', old_text: '', new_text: '', ...edit })),
    fileSize: LIMIT,
    ...extra,
  });

const saved = (text: string): EditResult => ({ ok: true, files: new Map([['index.html', text]]) });

const failed = (...failures: object[]): object => ({
  ok: false,
  error: { code: 'edits_failed', failed: failures },
});

describe('applyEdits', () => {
  it('replaces one exact match', () => {
    expect(run('a b c', [{ old_text: 'b', new_text: 'B' }])).toEqual(saved('a B c'));
  });

  it('runs edits in order, each on the result of the one before', () => {
    const edits = [
      { old_text: 'one', new_text: 'two' },
      { old_text: 'two', new_text: 'three' },
    ];
    expect(run('one', edits)).toEqual(saved('three'));
  });

  it('treats replacement patterns as plain text', () => {
    expect(run('a b', [{ old_text: 'b', new_text: "$& $1 $' $$" }])).toEqual(
      saved("a $& $1 $' $$"),
    );
  });

  it('does not match text that differs only in whitespace', () => {
    expect(run('a  b', [{ old_text: 'a b', new_text: 'x' }])).toEqual(
      failed({ edit: 0, path: 'index.html', reason: 'not_found' }),
    );
  });

  it('reports every failed edit and returns no file', () => {
    const edits = [
      { old_text: 'gone', new_text: 'x' },
      { old_text: 'a', new_text: 'A' },
      { old_text: 'same', new_text: 'same' },
      { path: 'nope.js', old_text: 'a', new_text: 'b' },
      { path: 'logo.png', old_text: 'a', new_text: 'b' },
    ];
    expect(run('a, then b', edits, { binary: new Set(['logo.png']) })).toEqual(
      failed(
        { edit: 0, path: 'index.html', reason: 'not_found' },
        { edit: 2, path: 'index.html', reason: 'no_change' },
        { edit: 3, path: 'nope.js', reason: 'file_not_found' },
        { edit: 4, path: 'logo.png', reason: 'binary_file' },
      ),
    );
  });

  it('reports empty old_text for all edits before matching any', () => {
    const edits = [{ old_text: 'gone', new_text: 'x' }, { new_text: 'x' }, { new_text: 'y' }];
    expect(run('a', edits)).toEqual(
      failed(
        { edit: 1, path: 'index.html', reason: 'empty_old_text' },
        { edit: 2, path: 'index.html', reason: 'empty_old_text' },
      ),
    );
  });

  it('lists the first five places of an ambiguous match and counts them all', () => {
    expect(run('x1\nx2\nx3\nx4\nx5\nx6\nx7', [{ old_text: 'x', new_text: 'y' }])).toEqual(
      failed({
        edit: 0,
        path: 'index.html',
        reason: 'ambiguous',
        matches: 7,
        locations: [1, 2, 3, 4, 5].map((line) => ({ line, text: `x${line}` })),
      }),
    );
  });

  it('counts overlapping matches as ambiguous', () => {
    expect(run('aaa', [{ old_text: 'aa', new_text: 'b' }])).toEqual(
      failed({
        edit: 0,
        path: 'index.html',
        reason: 'ambiguous',
        matches: 2,
        locations: [
          { line: 1, text: 'aaa' },
          { line: 1, text: 'aaa' },
        ],
      }),
    );
  });

  it('shows the match itself when its line is very long', () => {
    const line = `${'-'.repeat(5000)}needle${'-'.repeat(5000)}needle`;
    const result = run(line, [{ old_text: 'needle', new_text: 'x' }]);
    const start = `${'-'.repeat(40)}needle`;
    expect(result).toEqual(
      failed({
        edit: 0,
        path: 'index.html',
        reason: 'ambiguous',
        matches: 2,
        locations: [
          { line: 1, text: start + '-'.repeat(160 - start.length) },
          { line: 1, text: start },
        ],
      }),
    );
  });

  describe('replace_all', () => {
    it('replaces every match from left to right without overlap', () => {
      expect(run('aaaa a', [{ old_text: 'aa', new_text: 'b', replace_all: true }])).toEqual(
        saved('bb a'),
      );
    });

    it('joins more pieces than one batch holds', () => {
      expect(
        run('ab'.repeat(20_000), [{ old_text: 'a', new_text: 'xy', replace_all: true }]),
      ).toEqual(saved('xyb'.repeat(20_000)));
    });

    it('fails when nothing matches', () => {
      expect(run('a', [{ old_text: 'b', new_text: 'c', replace_all: true }])).toEqual(
        failed({ edit: 0, path: 'index.html', reason: 'not_found' }),
      );
    });

    it('refuses growth past the file limit without building the text', () => {
      const edit = { old_text: 'a', new_text: 'b'.repeat(64 * 1024), replace_all: true };
      expect(run('a'.repeat(LIMIT), [edit])).toEqual(
        failed({
          edit: 0,
          path: 'index.html',
          reason: 'file_too_large',
          size: LIMIT * 64 * 1024,
          limit: LIMIT,
        }),
      );
    });
  });

  describe('line endings', () => {
    it('matches across them and writes a Windows file back as one', () => {
      expect(run('a\r\nb\r\nc\r\n', [{ old_text: 'a\nb', new_text: 'x\ny\nz' }])).toEqual(
        saved('x\r\ny\r\nz\r\nc\r\n'),
      );
    });

    it('keeps a Unix file as it is when the edit has Windows line endings', () => {
      expect(run('a\nb\n', [{ old_text: 'a\r\nb', new_text: 'x\r\ny' }])).toEqual(saved('x\ny\n'));
    });

    it.each(['a\r\nb\nc', '\na\r\nb'])('turns a mixed file into a Unix one: %j', (source) => {
      expect(run(source, [{ old_text: 'a', new_text: 'A' }])).toEqual(
        saved(source.replace(/\r\n/g, '\n').replace('a', 'A')),
      );
    });

    it('counts the bytes of restored line endings', () => {
      const edit = { old_text: 'a', new_text: 'xx\nyy' };
      expect(run('a\r\n', [edit], { fileSize: 8 })).toEqual(saved('xx\r\nyy\r\n'));
      expect(run('a\r\n', [edit], { fileSize: 7 })).toEqual(
        failed({ edit: 0, path: 'index.html', reason: 'file_too_large', size: 8, limit: 7 }),
      );
    });

    it('calls an edit that only changes them no change', () => {
      expect(run('a\r\nb', [{ old_text: 'a\r\nb', new_text: 'a\nb' }])).toEqual(
        failed({ edit: 0, path: 'index.html', reason: 'no_change' }),
      );
    });
  });

  it('leaves out files whose text ends up the same', () => {
    const edits = [
      { old_text: 'a', new_text: 'b' },
      { old_text: 'b', new_text: 'a' },
    ];
    expect(run('a', edits)).toEqual({ ok: true, files: new Map() });
  });

  it('never matches half of a character', () => {
    expect(run('😀', [{ old_text: '\ud83d', new_text: 'x' }])).toEqual(
      failed({ edit: 0, path: 'index.html', reason: 'not_found' }),
    );
  });

  it('limits the number of edits and the text they search for', () => {
    const edits = Array.from({ length: EDIT_LIMITS.edits + 1 }, () => ({
      old_text: 'a',
      new_text: 'b',
    }));
    expect(run('a', edits)).toEqual({ ok: false, error: { code: 'too_many_edits', limit: 64 } });
    const long = 'é'.repeat(EDIT_LIMITS.oldTextBytes / 2 + 1);
    expect(run('a', [{ old_text: long, new_text: 'b' }])).toEqual({
      ok: false,
      error: { code: 'old_text_too_large', limit: 65536 },
    });
  });

  it('takes other limits from the caller', () => {
    const edits = [
      { old_text: 'a', new_text: 'b' },
      { old_text: 'b', new_text: 'c' },
    ];
    expect(run('a', edits, { limits: { edits: 1 } })).toEqual({
      ok: false,
      error: { code: 'too_many_edits', limit: 1 },
    });
    expect(run('a', edits, { limits: { oldTextBytes: 1 } })).toEqual({
      ok: false,
      error: { code: 'old_text_too_large', limit: 1 },
    });
  });

  it('searches repetitive text in linear time', () => {
    const pattern = 'a'.repeat(EDIT_LIMITS.oldTextBytes - 1) + 'b';
    const started = performance.now();
    const result = run('a'.repeat(LIMIT), [{ old_text: pattern, new_text: 'x' }]);
    const elapsed = performance.now() - started;
    expect(result).toEqual(failed({ edit: 0, path: 'index.html', reason: 'not_found' }));
    /** A quadratic search needs about 130 billion steps here, so a slow machine still passes. */
    expect(elapsed).toBeLessThan(1000);
  });
});
