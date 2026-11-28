import { sanitizeSvg } from './svg';

const wrap = (inner: string, attrs = 'viewBox="0 0 100 100"'): string => `<svg ${attrs}>${inner}</svg>`;

const clean = (input: string): string => {
  const result = sanitizeSvg(input);
  if (!result.ok) {
    throw new Error(`refused: ${result.code}`);
  }
  return result.svg;
};

describe('sanitizeSvg', () => {
  it('keeps a plain illustration and writes the namespace itself', () => {
    const svg = clean(
      wrap(
        '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff"/></linearGradient></defs><rect x="1" y="2" width="50" height="40" fill="url(#g)"/><circle cx="5" cy="5" r="3" fill="#f00"/><text x="1" y="9">Hi &amp; bye</text>',
      ),
    );
    expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svg).toContain('fill="url(#g)"');
    expect(svg).toContain('<text x="1" y="9">Hi &amp; bye</text>');
  });

  it('keeps allowlisted SMIL and CSS animation', () => {
    const svg = clean(
      wrap(
        '<style>@keyframes spin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}.a{animation:spin 2s linear infinite;transform-origin:50px 50px}</style><circle class="a" cx="5" cy="5" r="3"><animate attributeName="r" from="1" to="9" dur="2s" repeatCount="indefinite"/></circle>',
      ),
    );
    expect(svg).toContain('@keyframes spin');
    expect(svg).toContain('animation:spin 2s linear infinite');
    expect(svg).toContain('<animate attributeName="r"');
  });

  const hostile: Array<[string, string, RegExp]> = [
    ['script element', wrap('<script>alert(1)</script><rect width="1" height="1"/>'), /script|alert/i],
    ['foreignObject', wrap('<foreignObject><iframe src="x"/></foreignObject>'), /foreignObject|iframe/i],
    ['event attribute', wrap('<rect width="1" height="1" onclick="alert(1)" onload="x()"/>'), /onclick|onload|alert/i],
    ['href javascript', wrap('<a href="javascript:alert(1)"><rect width="1" height="1"/></a>'), /javascript|<a/i],
    ['use with external href', wrap('<use href="http://evil.test/x.svg#a"/>'), /evil|<use/i],
    ['xlink href on image', wrap('<image xlink:href="https://evil.test/p.png" width="5" height="5"/>'), /evil|<image/i],
    ['external url in fill', wrap('<rect width="1" height="1" fill="url(https://evil.test/a.svg#x)"/>'), /evil/i],
    ['data url in style', wrap('<rect width="1" height="1" style="fill:url(data:image/svg+xml;base64,AAAA)"/>'), /data:/i],
    ['css import', wrap('<style>@import url(https://evil.test/a.css);.a{fill:red}</style>'), /import|evil/i],
    ['css expression', wrap('<rect width="1" height="1" style="width:expression(alert(1))"/>'), /expression/i],
    ['css background url', wrap('<style>.a{background:url(https://evil.test/x)}</style>'), /evil|background/i],
    ['animate href', wrap('<a><animate attributeName="href" to="javascript:alert(1)"/></a>'), /javascript/i],
    ['set to href', wrap('<rect width="1" height="1"><set attributeName="href" to="javascript:alert(1)"/></rect>'), /javascript|href/i],
    ['animate event begin', wrap('<rect width="1" height="1"><animate attributeName="x" to="5" begin="click"/></rect>'), /begin/i],
    ['svg namespaced script', wrap('<svg:script>alert(1)</svg:script>'), /script|alert/i],
    ['uppercase script', wrap('<SCRIPT>alert(1)</SCRIPT>'), /script|alert/i],
    ['numeric entity javascript', wrap('<rect width="1" height="1" fill="&#106;avascript:alert(1)"/>'), /javascript|alert/i],
    ['comment wrapped payload', wrap('<!-- <script>alert(1)</script> --><rect width="1" height="1"/>'), /script|alert/i],
    ['style with script tag text', wrap('<style><![CDATA[x]]></style>'), /CDATA/],
  ];

  it.each(hostile)('neutralises %s', (_name, input, banned) => {
    const result = sanitizeSvg(input);
    if (result.ok) {
      expect(result.svg).not.toMatch(banned);
      expect(result.svg).not.toMatch(/\son\w+=|javascript:|https?:\/\/(?!www\.w3\.org)|<script|foreignObject/i);
    } else {
      expect(['malformed', 'forbidden']).toContain(result.code);
    }
  });

  it.each([
    ['doctype with entity', '<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg viewBox="0 0 1 1">&x;</svg>'],
    ['processing instruction', '<svg viewBox="0 0 1 1"><?php echo 1 ?></svg>'],
    ['unquoted attribute', '<svg viewBox=0><rect width=1/></svg>'],
    ['duplicate attribute', '<svg viewBox="0 0 1 1" viewBox="0 0 2 2"></svg>'],
    ['unbalanced tags', '<svg viewBox="0 0 1 1"><g></svg>'],
    ['not an svg root', '<html><body></body></html>'],
    ['text after root', '<svg viewBox="0 0 1 1"></svg>tail'],
    ['two roots', '<svg viewBox="0 0 1 1"></svg><svg viewBox="0 0 1 1"></svg>'],
    ['html in text', '<svg viewBox="0 0 1 1"><text>&lt;script&gt;&#60;</text></svg>'],
  ])('refuses %s', (_name, input) => {
    expect(sanitizeSvg(input).ok).toBe(false);
  });

  it('refuses empty and non string input', () => {
    expect(sanitizeSvg('')).toEqual({ ok: false, code: 'empty' });
    expect(sanitizeSvg(42)).toEqual({ ok: false, code: 'empty' });
  });

  it('refuses input over the size cap and over the element cap', () => {
    expect(sanitizeSvg(wrap('<g/>'.repeat(10)), { maxBytes: 20 })).toEqual({ ok: false, code: 'too_large' });
    expect(sanitizeSvg(wrap('<g/>'.repeat(600)))).toEqual({ ok: false, code: 'too_large' });
  });

  it('refuses nesting that is too deep', () => {
    expect(sanitizeSvg(wrap('<g>'.repeat(30) + '</g>'.repeat(30)))).toEqual({
      ok: false,
      code: 'too_large',
    });
  });

  it('is idempotent', () => {
    const once = clean(wrap('<rect width="5" height="5" fill="red" onclick="x()"/><script>1</script>'));
    expect(clean(once)).toBe(once);
  });

  it('keeps a long path and a long point list, and still drops other long attributes', () => {
    const d = `M0 0${' L1 1'.repeat(2000)}`;
    const svg = clean(wrap(`<path d="${d}" fill="#000" data-x="1"/><rect width="1" height="1" fill="${'#'.repeat(5000)}"/>`));
    expect(svg).toContain(d);
    expect(svg).not.toContain('#####');
  });
});
