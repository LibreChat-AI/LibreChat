import { buildPreview, PREVIEW_LENGTH } from '../preview';

const theme = { theme: 'dark', variables: { '--color-text-primary': '#eee' } } as const;
const build = (html: string) => {
  const source = buildPreview(html, theme);
  return source === null ? null : new DOMParser().parseFromString(source, 'text/html');
};

it('removes what could run, load or send something', () => {
  const page = build(`<!doctype html><html><head>
    <base href="https://example.com/"><meta http-equiv="refresh" content="0;url=https://example.com">
    <link rel="stylesheet" href="https://example.com/a.css"><script>one()</script></head>
    <body onload="two()"><p onclick="three()">text</p><a href="javascript:four()">link</a>
    <form action="https://example.com"><input></form><iframe src="https://example.com"></iframe>
    <object data="a"></object><embed src="a"><svg onload="five()"><script>six()</script></svg>
    <script>seven()`);
  const metas = Array.from(page?.querySelectorAll('meta') ?? []);
  expect(metas.map((meta) => meta.httpEquiv)).toEqual(['Content-Security-Policy']);
  expect(page?.querySelectorAll('script, base, link, form, iframe, object, embed')).toHaveLength(0);
  expect(page?.documentElement.outerHTML).not.toMatch(/\bon\w+=|javascript:|(one|six|seven)\(/);
  expect(page?.body.textContent).toContain('text');
});

it('puts its policy before anything that the page brings', () => {
  const page = build('<style>p { color: red }</style><p>text</p>');
  const policy = page?.head.firstElementChild;
  expect(policy?.getAttribute('http-equiv')).toBe('Content-Security-Policy');
  expect(policy?.getAttribute('content')).toBe(
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:",
  );
  expect(page?.documentElement.textContent).toContain('color: red');
});

it('gives the page the theme that it will have', () => {
  const root = build('<html style="margin: 0"><p>text</p>')?.documentElement;
  expect(root?.dataset.theme).toBe('dark');
  expect(root?.style.getPropertyValue('--color-text-primary')).toBe('#eee');
  expect(root?.style.margin).toBe('0px');
});

it.each([
  '',
  '<!doctype html><html><he',
  '<html><head><title>Garden</title><style>p { col',
  '<html><head></head><body>  <style>p {}</style>',
  '<body><script>document.body.append("later")',
])('waits for something to show: %j', (html) => {
  expect(build(html)).toBeNull();
});

it('draws no more than its limit', () => {
  const page = build(`<p>${'a'.repeat(PREVIEW_LENGTH)}</p><p>beyond</p>`);
  expect(page?.body.textContent).toHaveLength(PREVIEW_LENGTH - 3);
});
