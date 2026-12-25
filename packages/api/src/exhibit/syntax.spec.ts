import type { SyntaxReport } from './syntax';
import { SCRIPT_LIMITS, checkSyntax, findBlockedScripts } from './syntax';

const check = (path: string, content: string): SyntaxReport => checkSyntax([{ path, content }]);
const clean: SyntaxReport = { errors: [], unchecked: [] };

describe('checkSyntax', () => {
  describe('scripts', () => {
    it.each([
      ['an import', 'app.js', 'import a from "./a.js"; await a();'],
      ['sloppy code that a module would refuse', 'old.js', 'with (Math) { x = max(1, 2); }'],
      ['recent syntax', 'app.mjs', 'class A { static #x = 1; static { A.#x ??= 2; } }'],
      ['a hashbang', 'run.js', '#!/usr/bin/env node\nrun();'],
      ['a byte order mark', 'app.js', '\uFEFFrun();'],
      ['an empty file', 'app.js', ''],
    ])('accepts %s', (_name, path, content) => {
      expect(check(path, content)).toEqual(clean);
    });

    it('names line and column', () => {
      expect(check('app.js', 'let a = 1;\r\nlet b = ;\r\n')).toEqual({
        errors: [{ path: 'app.js', line: 2, column: 9, message: 'Unexpected token' }],
        unchecked: [],
      });
    });

    it('reads .mjs as a module only', () => {
      expect(check('app.mjs', 'with (Math) {}').errors).toHaveLength(1);
    });

    it('accepts a script over the limit without checking it', () => {
      expect(check('vendor.js', '('.repeat(SCRIPT_LIMITS.fileScript + 1))).toEqual({
        errors: [],
        unchecked: [{ path: 'vendor.js', reason: 'too_large' }],
      });
    });

    it('stops checking when the call as a whole is over the limit', () => {
      const content = `"${'x'.repeat(SCRIPT_LIMITS.fileScript - 2)}"`;
      expect(content.length * 2).toBe(SCRIPT_LIMITS.totalScript);
      const files = ['a.js', 'b.js', 'c.js'].map((path) => ({ path, content }));
      expect(checkSyntax(files)).toEqual({
        errors: [],
        unchecked: [{ path: 'c.js', reason: 'too_large' }],
      });
    });

    it('takes other limits from the caller', () => {
      const files = [{ path: 'a.js', content: 'let a = ;' }];
      expect(checkSyntax(files, { fileScript: 4 }).unchecked).toHaveLength(1);
      expect(checkSyntax(files, { totalScript: 4 }).unchecked).toHaveLength(1);
      expect(checkSyntax(files, { fileScript: 100 }).errors).toHaveLength(1);
    });

    /** A classic script may not import, so that reading fails early and must not decide. */
    it.each(['.js', '.mjs'])(
      'accepts a deeply nested module with the extension %s',
      (extension) => {
        const path = `deep${extension}`;
        const nested = `${'['.repeat(100_000)}${']'.repeat(100_000)}`;
        expect(check(path, `import './x.js';\nconst a = ${nested};`)).toEqual({
          errors: [],
          unchecked: [{ path, reason: 'too_deep' }],
        });
      },
    );

    it('accepts nesting the parser cannot follow', () => {
      expect(check('deep.js', '['.repeat(200_000))).toEqual({
        errors: [],
        unchecked: [{ path: 'deep.js', reason: 'too_deep' }],
      });
    });
  });

  describe('JSON', () => {
    it.each([
      ['{"a": [1, 2,]}', 1, 13, 'Unexpected "]" in JSON'],
      ['{\n  "a": 1\n  "b": 2\n}', 3, 3, 'Unexpected "\\"" in JSON'],
      ["{'a': 1}", 1, 2, 'Unexpected "\'" in JSON'],
      ['{"a": 1', 1, 8, 'Unexpected end in JSON'],
      ['{"a": 01}', 1, 8, 'Unexpected "1" in JSON'],
      ['["a\\x"]', 1, 4, 'Unexpected "\\\\" in JSON'],
      ['[undefined]', 1, 2, 'Unexpected "u" in JSON'],
      ['{"a":1} x', 1, 9, 'Unexpected "x" in JSON'],
      ['', 1, 1, 'Unexpected end in JSON'],
    ])('locates the fault in %j', (content, line, column, message) => {
      expect(check('data.json', content).errors).toEqual([
        { path: 'data.json', line, column, message },
      ]);
    });

    it.each(['{"a": [1, -2.5e+3, true, null, "\\u00e9\\n"], "b": {}}', '[]', '"x"', ' 0 '])(
      'accepts %j',
      (content) => {
        expect(check('data.json', content)).toEqual(clean);
      },
    );
  });

  describe('SVG', () => {
    const svg = (body: string): string =>
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">${body}</svg>`;

    it('accepts a well-formed file', () => {
      const body = '<style><![CDATA[a > b {}]]></style><text>1 &lt; 2 &#169;</text><g/>';
      expect(check('a.svg', `<?xml version="1.0"?>\n${svg(body)}\n`)).toEqual(clean);
    });

    it.each([
      ['an element that is not closed', svg('<g>')],
      ['a bare ampersand', svg('<text>R & D</text>')],
      ['an attribute without quotes', svg('<g id=a/>')],
      ['no element at all', 'hello'],
      ['nothing', ''],
    ])('refuses %s', (_name, content) => {
      expect(check('a.svg', content).errors).toHaveLength(1);
    });

    it.each([
      ['<text>R & D</text>', 3, 9],
      ['<!-- a & b --><![CDATA[&]]><text a="&amp;">x & z;</text>', 3, 46],
      ['<g id=a/>', 3, 8],
    ])('points at the fault in %s', (line3, line, column) => {
      const [error] = check('a.svg', svg(`\n<g/>\n${line3}\n<g/>\n`)).errors;
      expect(error).toMatchObject({ path: 'a.svg', line, column });
    });

    it('does not judge a file that declares its own entities', () => {
      const doctype = '<!DOCTYPE svg [<!ENTITY ns "http://www.w3.org/2000/svg">]>';
      expect(check('a.svg', `${doctype}<svg xmlns="&ns;"/>`)).toEqual({
        errors: [],
        unchecked: [{ path: 'a.svg', reason: 'doctype' }],
      });
    });
  });

  describe('HTML', () => {
    const script = (attrs: string, body: string): string => `<script ${attrs}>${body}</script>`;

    it('gives positions in the file, not in the script', () => {
      const content = '<!doctype html>\r\n<script>\r\nlet a = 1;\r\nlet b = ;\r\n</script>';
      expect(check('index.html', content).errors).toEqual([
        { path: 'index.html', line: 4, column: 9, message: 'Unexpected token' },
      ]);
    });

    it.each([
      ['a module', script('type="module"', 'import "./a.js";')],
      ['empty JSON', script('type="application/json"', ' ')],
      ['a type for another tool', script('type="text/babel"', '<App />')],
      ['a script template', script('type="text/x-template"', '{{ a }}')],
      ['a body that is never run', script('src="a.js"', 'not code')],
    ])('accepts %s', (_name, content) => {
      expect(check('a.html', content)).toEqual(clean);
    });

    it.each([
      ['an import outside a module', script('', 'import "./a.js";')],
      ['a broken import map', script('type="importmap"', '{"imports": }')],
      [
        'a broken script with a long type',
        script('TYPE="Text/JavaScript; charset=x"', 'let a = ;'),
      ],
      ['a broken script after a closed SVG', '<svg><g/></svg><script>let a = ;</script>'],
    ])('refuses %s', (_name, content) => {
      expect(check('a.html', content).errors).toHaveLength(1);
    });

    it.each([
      ['script', '<p>a</p>\n<script>let a = 1;'],
      ['style', '<p>a</p>\n<style>p {}'],
      ['title', '<p>a</p>\n<title>a'],
      ['textarea', '<p>a</p>\n<textarea>a'],
    ])('refuses a <%s> that swallows the rest of the page', (name, content) => {
      expect(check('a.html', content).errors).toEqual([
        { path: 'a.html', line: 2, column: 1, message: `<${name}> is never closed` },
      ]);
    });

    it.each([
      ['A comment is never closed', '<p>a</p><!-- note'],
      ['The file ends inside a tag', '<p>a</p><div class="a'],
    ])('refuses a page when: %s', (message, content) => {
      expect(check('a.html', content).errors).toEqual([expect.objectContaining({ message })]);
    });

    /** Browsers show every one of these, so refusing them would be wrong. */
    it.each([
      ['a fragment', '<h1>Hi</h1>'],
      ['plain text', 'just text'],
      ['an empty file', ''],
      ['unclosed blocks', '<ul><li>a<li>b</ul><p>c<p>d<table><tr><td>e'],
      ['wrong nesting', '<b><i>a</b></i></div></section>'],
      ['attributes without quotes', '<a href=x.html class=b>a</a>'],
      ['repeated attributes', '<p id="a" id="b">a</p>'],
      ['bare ampersands and angle brackets', '<p>R&D, 1 < 2, a<3, &nope;</p>'],
      ['halves of broken emoji', '<p>\uDC00\uDC00</p>'],
      ['event attributes', '<button onclick="go(">a</button>'],
      ['a self-closing div', '<div/><br/><img src="a.png"/>'],
      ['a comment with dashes', '<!-- a -- b --><!---->'],
      ['a script tag in a string', '<script>const a = "<script>" + "<\\/script>";</script>'],
      ['an old script comment', '<script><!--\nvar a = 1;\n//--></script>'],
      ['comparisons', '<script>for (let i=0;i<b;i++){ if (a<c && d>e) f(); }</script>'],
      ['tags in a template literal', '<script>x.innerHTML = `<div class="${a}">`;</script>'],
      ['markup in a textarea', '<textarea><div class="</textarea>'],
      ['markup in a title', '<title>a <b> c</title>'],
      ['uppercase tags', '<STYLE>p { color: red }</STYLE><SCRIPT>var a;</SCRIPT>'],
      ['noscript', '<noscript><p>a</noscript><script>var a;</script>'],
      ['a template', '<template><script>var a = 1;</script></template>'],
      ['an inline SVG', '<svg><title>a</title><style>a>b{}</style><path d="M0 0"/></svg>'],
      ['an open title in an SVG', '<svg><title>a</svg><p>b</p>'],
      ['a self-closing script in an SVG', '<svg><script/></svg><p>a</p>'],
      ['an SVG that is not closed', '<svg><g><script>if (a<b && c) {}</script><p>a</p>'],
      ['CDATA in an SVG script', '<svg><script><![CDATA[ if (a<b) {} ]]></script></svg>'],
      ['MathML', '<math><mi>x</mi><mo>&lt;</mo></math><script>var a;</script>'],
    ])('accepts %s', (_name, content) => {
      expect(check('index.html', content)).toEqual(clean);
    });

    it('checks the other scripts of a page with one that is too large', () => {
      const { errors, unchecked } = check(
        'a.html',
        script('', 'x'.repeat(SCRIPT_LIMITS.fileScript + 1)) + script('', 'let a = ;'),
      );
      expect(errors).toHaveLength(1);
      expect(unchecked).toEqual([{ path: 'a.html', reason: 'too_large' }]);
    });
  });

  it.each(['README.md', 'style.css', 'flow.mmd', 'data.csv', 'LICENSE', 'json'])(
    'does not look at %s',
    (path) => {
      expect(check(path, '{{{ <script> ')).toEqual(clean);
    },
  );

  it('reports at most ten errors', () => {
    const files = Array.from({ length: 12 }, (_, i) => ({ path: `${i}.json`, content: '{' }));
    expect(checkSyntax(files).errors).toHaveLength(10);
  });
});

describe('findBlockedScripts', () => {
  const find = (content: string, path = 'index.html') =>
    findBlockedScripts([{ path, content }]).map(({ line, column, message }) => [
      line,
      column,
      message.split(/[.:]/)[0],
    ]);
  const inline = 'A live page runs no script inside HTML';
  const module = 'A live page loads no modules';
  const handler = 'A live page runs no code in attributes';

  it('accepts classic script files and data', () => {
    const page = `<!doctype html><script src="app.js"></script>
<script type="application/json">{"a":1}</script><script type="text/x-template"><b onclick></script>
<p title="javascript: a language">onclick="x()"</p><a href="next.html">Next</a>`;
    expect(find(page)).toEqual([]);
    expect(find('export {}', 'app.js')).toEqual([]);
  });

  it.each([
    ['<p>\n  <script>x()</script>', [2, 3, inline]],
    ['<script type="text/javascript">x()</script>', [1, 1, inline]],
    ['<script type="module" src="app.js"></script>', [1, 1, module]],
    ['<script type="importmap">{}</script>', [1, 1, module]],
    ['<button onClick="x()">', [1, 1, handler]],
    ['<svg><rect onload="x()"/></svg>', [1, 6, handler]],
    ['<a href=" javascript:x()">', [1, 1, handler]],
  ])('names the place in %j', (page, place) => {
    expect(find(page)).toEqual([place]);
  });

  it('refuses a file that can only be a module', () => {
    expect(find('export {}', 'lib/app.mjs')).toEqual([[1, 1, module]]);
  });

  it('reports at most ten places', () => {
    expect(find('<b onclick="x()">'.repeat(30))).toHaveLength(10);
  });
});
