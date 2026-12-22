import { toEditable, toStored, touchedBy } from '../text';

describe('the bytes of an edited file', () => {
  it.each([
    ['without line endings to keep', 'a\nb', false],
    ['with Windows line endings', 'a\r\nb\r\n', false],
    ['with a byte order mark', 'a\nb', true],
    ['with both', 'a\r\nb', true],
  ])('come back as they were %s', (_name, text, bom) => {
    const editable = toEditable(text, bom);
    expect(editable?.text).not.toContain('\r');
    expect(editable && toStored(editable.text, editable)).toBe(bom ? `\uFEFF${text}` : text);
  });

  it('keep the line endings of the file on lines the person added', () => {
    const editable = toEditable('a\r\nb', false);
    expect(editable && toStored(`${editable.text}\nc`, editable)).toBe('a\r\nb\r\nc');
  });

  it.each([
    ['mixed line endings', 'a\r\nb\nc'],
    ['a lone carriage return', 'a\rb'],
  ])('are not offered for editing with %s, which a text field would change', (_name, text) => {
    expect(toEditable(text, false)).toBeNull();
  });
});

describe('the files a newer version changed', () => {
  const base = [
    { path: 'index.html', sha256: 'a' },
    { path: 'app.js', sha256: 'b' },
  ];

  it('are those of the person whose content, or presence, differs', () => {
    const newest = [
      { path: 'index.html', sha256: 'a' },
      { path: 'style.css', sha256: 'c' },
    ];
    expect(touchedBy(base, newest, ['index.html', 'app.js', 'style.css'])).toEqual([
      'app.js',
      'style.css',
    ]);
  });

  it('are none when the newer version changed only other files', () => {
    expect(touchedBy(base, [...base, { path: 'more.js', sha256: 'd' }], ['index.html'])).toEqual(
      [],
    );
  });
});
