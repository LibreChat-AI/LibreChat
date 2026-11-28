/**
 * Allowlist sanitizer for scene SVGs (written by a model or the user). It never edits the input:
 * it parses it with a strict tokenizer and writes a new document that holds only allowlisted
 * elements and attributes, so nothing it does not understand reaches the renderer. The worker
 * shows the result as an image file (`<Img>`), never as inline HTML, which is a second barrier.
 *
 * Refused outright (`ok: false`): oversized input, DOCTYPE/ENTITY/CDATA/processing instructions,
 * unquoted or duplicate attributes, unbalanced tags, entities other than the five XML ones.
 * Dropped silently (with their subtree): scripts, `foreignObject`, `use`, `image`, any element
 * outside the list. Dropped attributes: event handlers, `href`/`xlink:href`, anything outside the
 * list, and values holding an external or script URL.
 */

export type SvgRefusal = 'too_large' | 'malformed' | 'forbidden' | 'empty';

export type SvgResult = { ok: true; svg: string } | { ok: false; code: SvgRefusal };

export const SVG_MAX_BYTES = 60 * 1024;
const MAX_ELEMENTS = 500;
const MAX_DEPTH = 20;
const SVG_NS = 'http://www.w3.org/2000/svg';

const ELEMENTS = new Set([
  'svg',
  'g',
  'defs',
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'text',
  'tspan',
  'linearGradient',
  'radialGradient',
  'stop',
  'clipPath',
  'title',
  'desc',
  'style',
  'animate',
  'animateTransform',
  'set',
]);

/** Elements whose text content is kept. */
const TEXT_ELEMENTS = new Set(['text', 'tspan', 'title', 'desc']);
const ANIMATION_ELEMENTS = new Set(['animate', 'animateTransform', 'set']);

const PRESENTATION = [
  'fill',
  'stroke',
  'stroke-width',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-dasharray',
  'stroke-dashoffset',
  'stroke-miterlimit',
  'opacity',
  'fill-opacity',
  'stroke-opacity',
  'fill-rule',
  'clip-rule',
  'clip-path',
  'transform',
  'transform-origin',
  'transform-box',
  'style',
  'class',
  'id',
  'font-size',
  'font-family',
  'font-weight',
  'font-style',
  'text-anchor',
  'dominant-baseline',
  'letter-spacing',
  'stop-color',
  'stop-opacity',
];

const GEOMETRY = [
  'x',
  'y',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'x1',
  'y1',
  'x2',
  'y2',
  'dx',
  'dy',
  'width',
  'height',
  'd',
  'points',
  'offset',
  'fx',
  'fy',
];

const ANIMATION_ATTRS = [
  'attributeName',
  'from',
  'to',
  'by',
  'values',
  'dur',
  'begin',
  'end',
  'repeatCount',
  'repeatDur',
  'fill',
  'type',
  'keyTimes',
  'keySplines',
  'calcMode',
  'additive',
  'accumulate',
  'id',
];

const ATTRIBUTES: Record<string, ReadonlySet<string>> = {
  svg: new Set(['viewBox', 'width', 'height', 'preserveAspectRatio', ...PRESENTATION]),
  linearGradient: new Set([...PRESENTATION, 'x1', 'y1', 'x2', 'y2', 'gradientUnits', 'gradientTransform']),
  radialGradient: new Set([
    ...PRESENTATION,
    'cx',
    'cy',
    'r',
    'fx',
    'fy',
    'gradientUnits',
    'gradientTransform',
  ]),
  animate: new Set(ANIMATION_ATTRS),
  animateTransform: new Set(ANIMATION_ATTRS),
  set: new Set(ANIMATION_ATTRS),
};
const DEFAULT_ATTRIBUTES = new Set([...PRESENTATION, ...GEOMETRY]);

/** What an animation may change: nothing that reaches a URL or a script. */
const ANIMATED_ATTRIBUTES = new Set([
  'opacity',
  'fill',
  'stroke',
  'fill-opacity',
  'stroke-opacity',
  'stroke-width',
  'stroke-dasharray',
  'stroke-dashoffset',
  'transform',
  'x',
  'y',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'x1',
  'y1',
  'x2',
  'y2',
  'width',
  'height',
  'd',
  'points',
  'offset',
  'stop-color',
  'stop-opacity',
]);

const CSS_PROPERTIES = new Set([
  'animation',
  'animation-name',
  'animation-duration',
  'animation-delay',
  'animation-iteration-count',
  'animation-timing-function',
  'animation-direction',
  'animation-fill-mode',
  'transform',
  'transform-origin',
  'transform-box',
  'opacity',
  'fill',
  'stroke',
  'stroke-width',
  'stroke-dasharray',
  'stroke-dashoffset',
  'fill-opacity',
  'stroke-opacity',
  'stop-color',
  'stop-opacity',
]);

const CSS_FUNCTIONS = new Set([
  'translate',
  'translatex',
  'translatey',
  'scale',
  'scalex',
  'scaley',
  'rotate',
  'skew',
  'skewx',
  'skewy',
  'cubic-bezier',
  'steps',
  'rgb',
  'rgba',
  'hsl',
  'hsla',
  'url',
]);

const NAME = /^[A-Za-z][A-Za-z0-9-]*$/;
const ATTR_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const TIME = /^\s*[+-]?\d*\.?\d+(s|ms)?\s*$/;

const escapeText = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeAttr = (value: string): string => escapeText(value).replace(/"/g, '&quot;');

/** Decodes the five XML entities; null when any other `&` is present. */
function decode(value: string): string | null {
  let bad = false;
  const out = value.replace(/&([^;&\s]*);?/g, (_m, name: string, offset: number) => {
    if (ENTITIES[name] !== undefined && value[offset + name.length + 1] === ';') {
      return ENTITIES[name];
    }
    bad = true;
    return '';
  });
  return bad ? null : out;
}

/** `url(#id)` is the only URL form allowed; every other `url(` is external or unknown. */
function urlsAreLocal(value: string): boolean {
  const urls = value.match(/url\s*\(/gi) ?? [];
  if (urls.length === 0) {
    return true;
  }
  const local = value.match(/url\(\s*#[A-Za-z0-9_-]+\s*\)/g) ?? [];
  return local.length === urls.length;
}

const HOSTILE = /(javascript|vbscript|data|expression|behavior|-moz-binding|@import|@charset)\s*[:(]|<|\\|\u0000/i;

/** A value that may be written back: no script URL, no external URL, no escapes. */
function safeValue(value: string): boolean {
  return !HOSTILE.test(value) && urlsAreLocal(value) && !/\bimport\b/i.test(value);
}

/** One CSS declaration list (`a: b; c: d`) filtered to the allowlist; null when none survive. */
function cleanDeclarations(text: string): string | null {
  const kept: string[] = [];
  for (const part of text.split(';')) {
    const at = part.indexOf(':');
    if (at < 0) {
      continue;
    }
    const property = part.slice(0, at).trim().toLowerCase();
    const value = part.slice(at + 1).trim();
    if (!CSS_PROPERTIES.has(property) || !value || !safeValue(value)) {
      continue;
    }
    if (!/^[A-Za-z0-9\s.,%#()+-]*$/.test(value) && !/^url\(#[\w-]+\)$/.test(value)) {
      continue;
    }
    const functions = [...value.matchAll(/([A-Za-z-]+)\s*\(/g)].map((m) => m[1].toLowerCase());
    if (!functions.every((name) => CSS_FUNCTIONS.has(name))) {
      continue;
    }
    kept.push(`${property}:${value}`);
  }
  return kept.length ? kept.join(';') : null;
}

const SELECTOR = /^[.#]?[A-Za-z_][\w-]*$/;

/** A `<style>` body of class/id/element rules and `@keyframes`; invalid rules are dropped. */
function cleanCss(text: string): string {
  if (/\/\*|\*\/|<|\\/.test(text)) {
    return '';
  }
  const out: string[] = [];
  let i = 0;
  const readBlock = (from: number): { body: string; end: number } | null => {
    let depth = 0;
    for (let j = from; j < text.length; j++) {
      if (text[j] === '{') {
        depth++;
      } else if (text[j] === '}') {
        depth--;
        if (depth === 0) {
          return { body: text.slice(from + 1, j), end: j + 1 };
        }
      }
    }
    return null;
  };
  while (i < text.length) {
    const open = text.indexOf('{', i);
    if (open < 0) {
      break;
    }
    const head = text.slice(i, open).trim();
    const block = readBlock(open);
    if (!block) {
      break;
    }
    i = block.end;
    const keyframes = /^@keyframes\s+([A-Za-z_][\w-]*)$/.exec(head);
    if (keyframes) {
      const frames: string[] = [];
      let k = 0;
      while (k < block.body.length) {
        const o = block.body.indexOf('{', k);
        const c = block.body.indexOf('}', o);
        if (o < 0 || c < 0) {
          break;
        }
        const label = block.body.slice(k, o).trim();
        const declarations = cleanDeclarations(block.body.slice(o + 1, c));
        if (/^(from|to|\d{1,3}(\.\d+)?%)(\s*,\s*(from|to|\d{1,3}(\.\d+)?%))*$/.test(label) && declarations) {
          frames.push(`${label}{${declarations}}`);
        }
        k = c + 1;
      }
      if (frames.length) {
        out.push(`@keyframes ${keyframes[1]}{${frames.join('')}}`);
      }
      continue;
    }
    const selectors = head.split(',').map((s) => s.trim());
    const declarations = cleanDeclarations(block.body);
    if (declarations && selectors.length > 0 && selectors.every((s) => SELECTOR.test(s) && !s.startsWith('@'))) {
      out.push(`${selectors.join(',')}{${declarations}}`);
    }
  }
  return out.join('');
}

/** One attribute value checked per attribute; null drops the attribute. */
function cleanAttribute(element: string, name: string, raw: string): string | null {
  const value = decode(raw);
  /** Path and point lists of a detailed drawing are long; the document byte cap still bounds them. */
  const limit = name === 'd' || name === 'points' ? 50_000 : 4_000;
  if (value === null || value.length > limit) {
    return null;
  }
  const trimmed = value.trim();
  if (name === 'style') {
    return cleanDeclarations(trimmed);
  }
  if (!safeValue(trimmed)) {
    return null;
  }
  if (name === 'class' || name === 'id') {
    return /^[A-Za-z_][\w -]{0,80}$/.test(trimmed) ? trimmed : null;
  }
  if (ANIMATION_ELEMENTS.has(element)) {
    if (name === 'attributeName') {
      return ANIMATED_ATTRIBUTES.has(trimmed) ? trimmed : null;
    }
    if (name === 'begin' || name === 'end') {
      return TIME.test(trimmed) || trimmed === 'indefinite' ? trimmed : null;
    }
    if (name === 'dur' || name === 'repeatDur') {
      return TIME.test(trimmed) || trimmed === 'indefinite' ? trimmed : null;
    }
    if (name === 'repeatCount') {
      return /^(indefinite|\d{1,4}(\.\d+)?)$/.test(trimmed) ? trimmed : null;
    }
    if (name === 'fill') {
      return trimmed === 'freeze' || trimmed === 'remove' ? trimmed : null;
    }
    if (name === 'type') {
      return ['translate', 'scale', 'rotate', 'skewX', 'skewY'].includes(trimmed) ? trimmed : null;
    }
    if (name === 'calcMode') {
      return ['discrete', 'linear', 'paced', 'spline'].includes(trimmed) ? trimmed : null;
    }
    if (name === 'additive') {
      return trimmed === 'sum' || trimmed === 'replace' ? trimmed : null;
    }
    if (name === 'accumulate') {
      return trimmed === 'sum' || trimmed === 'none' ? trimmed : null;
    }
  }
  if (name === 'viewBox') {
    return /^[-\d.\s,]+$/.test(trimmed) ? trimmed : null;
  }
  return /^[A-Za-z0-9\s.,%#()+:;'"_/-]*$/.test(trimmed) || name === 'font-family' ? trimmed : null;
}

type Token =
  | { kind: 'open'; name: string; attrs: Array<[string, string]>; selfClosing: boolean }
  | { kind: 'close'; name: string }
  | { kind: 'text'; text: string };

/** Splits the document into tags and text; null when it is not well-formed enough to trust. */
function tokenize(source: string): Token[] | null {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    if (source[i] !== '<') {
      const next = source.indexOf('<', i);
      const end = next < 0 ? source.length : next;
      tokens.push({ kind: 'text', text: source.slice(i, end) });
      i = end;
      continue;
    }
    if (source.startsWith('<!--', i)) {
      const end = source.indexOf('-->', i + 4);
      if (end < 0) {
        return null;
      }
      i = end + 3;
      continue;
    }
    if (source[i + 1] === '!' || source[i + 1] === '?') {
      return null;
    }
    if (source[i + 1] === '/') {
      const end = source.indexOf('>', i);
      if (end < 0) {
        return null;
      }
      const name = source.slice(i + 2, end).trim();
      if (!/^[A-Za-z][\w:.-]*$/.test(name)) {
        return null;
      }
      tokens.push({ kind: 'close', name });
      i = end + 1;
      continue;
    }
    let j = i + 1;
    const nameMatch = /^[A-Za-z][\w:.-]*/.exec(source.slice(j, j + 80));
    if (!nameMatch) {
      return null;
    }
    const name = nameMatch[0];
    j += name.length;
    const attrs: Array<[string, string]> = [];
    const seen = new Set<string>();
    let selfClosing = false;
    for (;;) {
      while (j < source.length && /\s/.test(source[j])) {
        j++;
      }
      if (j >= source.length) {
        return null;
      }
      if (source[j] === '>') {
        j++;
        break;
      }
      if (source[j] === '/' && source[j + 1] === '>') {
        selfClosing = true;
        j += 2;
        break;
      }
      const attr = /^[^\s=/>"'<]+/.exec(source.slice(j, j + 120));
      if (!attr || !/^[A-Za-z_][\w:.-]*$/.test(attr[0])) {
        return null;
      }
      j += attr[0].length;
      while (/\s/.test(source[j] ?? '')) {
        j++;
      }
      if (source[j] !== '=') {
        return null;
      }
      j++;
      while (/\s/.test(source[j] ?? '')) {
        j++;
      }
      const quote = source[j];
      if (quote !== '"' && quote !== "'") {
        return null;
      }
      const close = source.indexOf(quote, j + 1);
      if (close < 0) {
        return null;
      }
      const value = source.slice(j + 1, close);
      if (value.includes('<')) {
        return null;
      }
      if (seen.has(attr[0])) {
        return null;
      }
      seen.add(attr[0]);
      attrs.push([attr[0], value]);
      j = close + 1;
    }
    tokens.push({ kind: 'open', name, attrs, selfClosing });
    i = j;
  }
  return tokens;
}

export interface SvgOptions {
  /** Longest input and output, in bytes */
  maxBytes?: number;
}

/** The sanitized SVG, or the reason the input cannot be used. */
export function sanitizeSvg(input: unknown, options: SvgOptions = {}): SvgResult {
  const maxBytes = options.maxBytes ?? SVG_MAX_BYTES;
  if (typeof input !== 'string' || input.trim().length === 0) {
    return { ok: false, code: 'empty' };
  }
  if (Buffer.byteLength(input, 'utf8') > maxBytes) {
    return { ok: false, code: 'too_large' };
  }
  if (input.includes('\u0000')) {
    return { ok: false, code: 'malformed' };
  }
  let source = input.replace(/^\uFEFF/, '').trim();
  source = source.replace(/^<\?xml[^>]*\?>\s*/i, '');
  const tokens = tokenize(source);
  if (!tokens) {
    return { ok: false, code: 'malformed' };
  }

  const out: string[] = [];
  /** Open elements as written: `keep` says whether the element is written. */
  const stack: Array<{ name: string; keep: boolean }> = [];
  let elements = 0;
  let rootSeen = false;
  let rootClosed = false;
  let styleText = '';

  for (const token of tokens) {
    const skipping = stack.some((entry) => !entry.keep);
    if (token.kind === 'text') {
      const parent = stack[stack.length - 1];
      if (skipping || !parent) {
        if (!parent && token.text.trim()) {
          return { ok: false, code: 'malformed' };
        }
        continue;
      }
      if (parent.name === 'style') {
        styleText += token.text;
      } else if (TEXT_ELEMENTS.has(parent.name)) {
        const text = decode(token.text);
        if (text === null) {
          return { ok: false, code: 'forbidden' };
        }
        out.push(escapeText(text));
      }
      continue;
    }
    if (token.kind === 'close') {
      const top = stack.pop();
      if (!top || top.name !== token.name) {
        return { ok: false, code: 'malformed' };
      }
      if (top.name === 'style' && top.keep) {
        const css = cleanCss(styleText);
        styleText = '';
        out.push(css ? `<style>${css}</style>` : '');
      } else if (top.keep) {
        out.push(`</${top.name}>`);
      }
      if (stack.length === 0) {
        rootClosed = true;
      }
      continue;
    }
    if (rootClosed) {
      return { ok: false, code: 'malformed' };
    }
    if (stack.length === 0) {
      if (token.name !== 'svg' || rootSeen) {
        return { ok: false, code: 'malformed' };
      }
      rootSeen = true;
    }
    elements++;
    if (elements > MAX_ELEMENTS || stack.length >= MAX_DEPTH) {
      return { ok: false, code: 'too_large' };
    }
    const keep = !skipping && ELEMENTS.has(token.name) && (token.name !== 'style' || !token.selfClosing);
    if (keep) {
      const allowed = ATTRIBUTES[token.name] ?? DEFAULT_ATTRIBUTES;
      const written: string[] = [];
      for (const [name, raw] of token.attrs) {
        if (!ATTR_NAME.test(name) || !allowed.has(name) || name.toLowerCase().startsWith('on')) {
          continue;
        }
        const value = cleanAttribute(token.name, name, raw);
        if (value !== null) {
          written.push(` ${name}="${escapeAttr(value)}"`);
        }
      }
      if (token.name === 'style') {
        written.length = 0;
      }
      const ns = token.name === 'svg' ? ` xmlns="${SVG_NS}"` : '';
      if (token.name === 'style') {
        out.push('');
      } else {
        out.push(`<${token.name}${ns}${written.join('')}${token.selfClosing ? '/>' : '>'}`);
      }
    }
    if (!token.selfClosing) {
      stack.push({ name: token.name, keep });
    } else if (stack.length === 0) {
      rootClosed = true;
    }
  }
  if (stack.length > 0 || !rootSeen) {
    return { ok: false, code: 'malformed' };
  }
  const svg = out.join('');
  if (!/^<svg[\s>/]/.test(svg)) {
    return { ok: false, code: 'malformed' };
  }
  if (Buffer.byteLength(svg, 'utf8') > maxBytes) {
    return { ok: false, code: 'too_large' };
  }
  return { ok: true, svg };
}
