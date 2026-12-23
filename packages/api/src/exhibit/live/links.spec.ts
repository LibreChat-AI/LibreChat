import { findLinks } from './links';

const find = (content: string): string[] => findLinks([{ path: 'a.js', content }]);

describe('findLinks', () => {
  it('finds addresses in the form that a browser gives them', () => {
    expect(find('<a href="https://Example.com">Shop</a>')).toEqual(['https://example.com/']);
    expect(find(`<a href='http://example.com/a b'>`)).toEqual(['http://example.com/a']);
    expect(find('<a href="mailto:shop@example.com?subject=Hi">')).toEqual([
      'mailto:shop@example.com?subject=Hi',
    ]);
  });

  it('reads an address in HTML and in a script alike', () => {
    const expected = 'https://example.com/?a=1&b=2';
    expect(find(`<a href="https://example.com/?a=1&amp;b=2">`)).toContain(expected);
    expect(find(`open('https://example.com/?a=1&b=2');`)).toContain(expected);
  });

  it('leaves out what comes after an address, and keeps it where it belongs to it', () => {
    expect(find('See https://example.com/a.')).toContain('https://example.com/a');
    expect(find('"https://example.com/Oak_(tree)"')).toContain('https://example.com/Oak_(tree)');
  });

  it('finds nothing that a script would still have to fill in', () => {
    const found = find('const url = `https://example.com/?q=${secret}`;');
    expect(found).not.toContain('https://example.com/?q=');
    expect(found.every((link) => link.includes('$'))).toBe(true);
  });

  it('knows no other kind of address, and skips files that are not text', () => {
    expect(find('javascript:alert(1) data:text/html,x ftp://example.com //example.com')).toEqual(
      [],
    );
    const bytes = Buffer.from('https://example.com/');
    expect(findLinks([{ path: 'a.txt', content: bytes }])).toEqual(['https://example.com/']);
    const content = Buffer.concat([Buffer.from([0xff, 0xfe]), bytes]);
    expect(findLinks([{ path: 'a.bin', content }])).toEqual([]);
  });

  it('stops at an amount that fits into a page', () => {
    const many = Array.from({ length: 600 }, (_, i) => `https://example.com/${i}`).join(' ');
    expect(find(many)).toHaveLength(500);
    const long = Array.from(
      { length: 40 },
      (_, i) => `https://example.com/${i}${'a'.repeat(1_900)}`,
    );
    expect(Buffer.byteLength(find(long.join(' ')).join(''))).toBeLessThanOrEqual(32 * 1024);
    expect(find(`https://example.com/${'a'.repeat(3_000)}`)).toEqual([]);
  });
});
