import { readArtifactFindings } from './findings';

const clean = { status: 'ok', errors: [], failedRequests: [], violations: [] };
const read = (body: object) => {
  const found = readArtifactFindings({ ...clean, ...body });
  if (!found) {
    throw new Error('Nothing was read');
  }
  return found;
};

describe('readArtifactFindings', () => {
  it('keeps what a page with problems reports', () => {
    const report = {
      status: 'errors',
      errors: [{ message: 'rows is not defined', path: 'app.js', line: 3 }, { message: 'Oh' }],
      failedRequests: [{ url: 'data.json', reason: 'not_in_artifact' }],
      violations: [{ directive: 'connect-src', url: 'https://example.com/a' }],
      signals: { textLength: 5, elements: 2, emptyCanvases: 1, overflows: true, firstContent: 80 },
    };
    expect(read(report)).toEqual(report);
  });

  it('does not say "ok" or "blank" next to a problem, and leaves a timeout one', () => {
    const problems = [
      { errors: [{ message: 'Oh' }] },
      { failedRequests: [{ url: 'a', reason: 'b' }] },
      { violations: [{ directive: 'a', url: '' }] },
    ];
    for (const problem of problems) {
      expect(read({ status: 'ok', ...problem }).status).toBe('errors');
      expect(read({ status: 'blank', ...problem }).status).toBe('errors');
      expect(read({ status: 'timeout', ...problem }).status).toBe('timeout');
    }
    expect(read({ status: 'blank' }).status).toBe('blank');
  });

  it('cuts long lists and long texts, without half a character at the end', () => {
    const { errors } = read({
      errors: Array.from({ length: 50 }, (_, i) => ({ message: `${i}` })),
    });
    expect(errors.map(({ message }) => message)).toEqual(
      Array.from({ length: 20 }, (_, i) => `${i}`),
    );
    const [{ message, path }] = read({
      errors: [{ message: `${'a'.repeat(499)}😀b`, path: 'p'.repeat(900) }],
    }).errors;
    expect(message).toBe('a'.repeat(499));
    expect(path).toHaveLength(200);
  });

  it('takes out control characters, line breaks and marks that turn text around', () => {
    const [{ message }] = read({ errors: [{ message: '\u001b[31ma\r\nb\u202ec\u0000' }] }).errors;
    expect(message).toBe('[31ma b c');
  });

  it('takes the signed address out of every text', () => {
    const base = 'https://artifacts.example.com/exhibit/v2.abc.def/files/';
    const report = read({
      errors: [
        { message: `at ${base}app.js:3 and /exhibit/v2.abc.def/files/b.js`, path: `${base}c/d.js` },
      ],
      failedRequests: [{ url: `${base}data.json`, reason: base }],
      violations: [{ directive: base, url: base }],
    });
    expect(JSON.stringify(report)).not.toMatch(/v2|abc|example/);
    expect(report.errors).toEqual([{ message: 'at app.js:3 and b.js', path: 'c/d.js' }]);
    expect(report.failedRequests).toEqual([{ url: 'data.json', reason: 'unknown' }]);
  });

  it('takes out an address that was cut off before it got here', () => {
    const [{ message }] = read({ errors: [{ message: 'no "/exhibit/v2.abc.de" in it' }] }).errors;
    expect(message).toBe('no "" in it');
  });

  it('names an error that says nothing', () => {
    expect(read({ errors: [{ message: ' \n ' }] }).errors).toEqual([{ message: 'Unknown error' }]);
  });

  it('keeps nothing that a report does not have', () => {
    const errors = [{ message: 'a', stack: 'secret' }];
    const report = read({ errors, user: 'another', html: '<b>', signals: undefined });
    expect(report).toEqual({ ...clean, status: 'errors', errors: [{ message: 'a' }] });
  });

  it.each([
    ['nothing', undefined],
    ['a list', []],
    ['an unknown status', { ...clean, status: 'great' }],
    ['a text in place of a list', { ...clean, errors: 'a' }],
    ['a query in place of a text', { ...clean, errors: [{ message: { $gt: '' } }] }],
    ['a line that is no number', { ...clean, errors: [{ message: 'a', line: -1 }] }],
  ])('refuses %s', (_name, body) => {
    expect(readArtifactFindings(body)).toBeNull();
  });
});

it('leaves out the last entries of the longest list when the whole is too large to be saved', () => {
  const errors = Array.from({ length: 20 }, (_, line) => ({ message: '错'.repeat(500), line }));
  const violations = [{ directive: 'connect-src', url: 'https://api.example/a' }];
  const read = readArtifactFindings({ status: 'errors', errors, failedRequests: [], violations });
  const size = new TextEncoder().encode(JSON.stringify(read)).length;
  expect(size).toBeLessThanOrEqual(12 * 1024);
  expect(size).toBeGreaterThan(10 * 1024);
  expect(read?.errors).toEqual(errors.slice(0, read?.errors.length));
  expect(read?.violations).toEqual(violations);
  expect(readArtifactFindings(read)).toEqual(read);
});
