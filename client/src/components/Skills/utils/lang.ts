import type { Html, Nodes, Parents, Root, RootContent } from 'mdast';

/** The elements an author may wrap a passage in to say which language it is in. */
const TAG = '(div|span|p)';
/** A language tag such as `fr` or `pt-BR`; anything else is left as the author typed it. */
const LANG = '[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*';
const OPENING = `<${TAG}\\s+lang\\s*=\\s*(["'])(${LANG})\\2\\s*>`;

const OPEN = new RegExp(`^${OPENING}$`);
const CLOSE = new RegExp(`^</${TAG}>$`);
/** An opening tag of those elements that is not a language wrapper. */
const PLAIN = new RegExp(`^<${TAG}(?=[\\s>])[^<>]*(?<!/)>$`);
/** A piece of HTML that starts a wrapper or ends one, whatever else it holds. */
const LEADING = new RegExp(`^(?:${OPENING}|</${TAG}>)`);
const TAGS = /<\/?(?:div|span|p)(?=[\s>])[^<>]*>/g;
/** Fenced code, then code spans: the tags in these are part of what the passage shows. */
const CODE =
  /^[ \t>]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?(`{3,}(?=[^`\n]*$)|~{3,})[\s\S]*?(?:^[ \t>]*\1[`~]*[ \t\r]*$|(?![\s\S]))|(?<!`)(`+)(?!`)(?:(?!\n[ \t\r>]*\n)[\s\S])*?(?<!`)\2(?!`)/gm;
const BLOCKS = new Set([
  'blockquote',
  'code',
  'heading',
  'list',
  'math',
  'paragraph',
  'table',
  'thematicBreak',
]);

/** A wrapper in the tree: no markdown node of its own, so `data` says which element to draw. */
interface LangPart {
  type: 'paragraph';
  data: { hName: string; hProperties: { lang: string } };
  children: RootContent[];
}

/** A wrapped `span` is stored as a paragraph node too, and it is not a block. */
const isBlock = (node: RootContent) =>
  BLOCKS.has(node.type) && (node.data as LangPart['data'] | undefined)?.hName !== 'span';

const part = (tag: string, lang: string, children: RootContent[]): RootContent =>
  ({
    type: 'paragraph',
    data: { hName: tag, hProperties: { lang } },
    children,
  }) satisfies LangPart as unknown as RootContent;

interface Opening {
  tag: string;
  /** Absent for a tag that draws nothing, tracked so that its closing tag is not taken for ours. */
  lang?: string;
  source: Html;
  children: RootContent[];
}

/** Whether the tag between `at` and `after` has its line to itself, quote markers aside. */
const isAlone = (html: string, at: number, after: number) =>
  /^[ \t\r>]*$/.test(html.slice(html.lastIndexOf('\n', at) + 1, at)) &&
  /^[ \t\r]*(?:\n|$)/.test(html.slice(after));

/** CommonMark hands over a tag together with the lines around it, up to the next blank line. This
 *  puts blank lines around each tag of such a piece, so what it wraps is parsed as markdown, with
 *  the definitions of the whole document. A `span` inside a sentence stays where it is. Returns
 *  `null` where there is nothing to separate. */
function separate(tree: Nodes, source: string): string | null {
  const breaks = new Map<number, string>();
  /* Whether each open `span` was set apart, which its closing tag follows. */
  const spans: boolean[] = [];
  /* The same length as the source, so offsets hold. */
  const prose = source.replace(CODE, (code) => code.replace(/</g, ' '));
  const find = (node: Nodes) => {
    if ('children' in node) {
      (node as Parents).children.forEach(find);
      return;
    }
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (node.type !== 'html' || start === undefined || end === undefined) {
      return;
    }
    if (!LEADING.test(node.value.trim())) {
      return;
    }
    const html = prose.slice(start, end);
    /* The quote markers and indentation the piece sits under, repeated on each new line. */
    const prefix = source.slice(source.lastIndexOf('\n', start) + 1, start).replace(/[^>\s]/g, ' ');
    const blank = `\n${prefix.trimEnd()}\n${prefix}`;
    for (const match of html.matchAll(TAGS)) {
      const at = match.index;
      const after = at + match[0].length;
      if (match[0].startsWith('<span')) {
        const alone = isAlone(html, at, after);
        spans.push(alone);
        if (!alone) {
          continue;
        }
      } else if (match[0].startsWith('</span') && !spans.pop()) {
        continue;
      }
      if (at > 0) {
        breaks.set(start + at, blank);
      }
      if (after < html.length) {
        breaks.set(start + after, blank);
      }
    }
  };
  find(tree);
  if (breaks.size === 0) {
    return null;
  }
  let out = '';
  let last = 0;
  for (const [at, blank] of Array.from(breaks).sort(([a], [b]) => a - b)) {
    out += source.slice(last, at) + blank;
    last = at;
  }
  return out + source.slice(last);
}

/** A `p` or `span` around one paragraph holds its words; neither may hold blocks. */
function element(tag: string, lang: string, children: RootContent[]): RootContent {
  const [only] = children;
  if (tag !== 'div' && children.length === 1 && only.type === 'paragraph' && !only.data) {
    return part(tag, lang, only.children);
  }
  return part(children.some(isBlock) ? 'div' : tag, lang, children);
}

function wrap(nodes: RootContent[]): RootContent[] {
  const out: RootContent[] = [];
  const open: Opening[] = [];
  const add = (node: RootContent) => (open[open.length - 1]?.children ?? out).push(node);
  /** Puts an opening that draws nothing back as the text it was, ahead of what followed it. */
  const release = () => {
    const { source, children } = open.pop() as Opening;
    add(source);
    children.forEach(add);
  };

  for (const node of nodes) {
    if (node.type !== 'html') {
      add(node);
      continue;
    }
    const value = node.value.trim();
    const start = OPEN.exec(value);
    const plain = start ? null : PLAIN.exec(value);
    if (start || plain) {
      const tag = (start ?? (plain as RegExpExecArray))[1];
      open.push({ tag, lang: start?.[3], source: node, children: [] });
      continue;
    }
    const end = CLOSE.exec(value);
    const current = open[open.length - 1];
    if (!end || !current || current.tag !== end[1]) {
      add(node);
      continue;
    }
    if (current.lang === undefined) {
      release();
      add(node);
      continue;
    }
    open.pop();
    add(element(current.tag, current.lang, current.children));
  }

  /* A wrapper that is never closed stays the text it was. */
  while (open.length > 0) {
    release();
  }
  return out;
}

function visit(node: Nodes) {
  if (!('children' in node)) {
    return;
  }
  const parent = node as Parents;
  parent.children.forEach(visit);
  parent.children = wrap(parent.children as RootContent[]) as typeof parent.children;
}

/** Draws `<div lang="fr">`, `<p lang="fr">` and `<span lang="fr">` as elements carrying that
 *  language, so a screen reader pronounces the passage with it (WCAG 3.1.2). No other HTML and
 *  no other attribute is drawn: the rest of the source renders as it did. Goes before the other
 *  plugins, so their transforms reach a document it parses again. */
export default function remarkLang(this: { parse: (source: string) => unknown }) {
  return (tree: Root, file: { toString(): string }): Root => {
    const separated = separate(tree, String(file));
    const root = separated === null ? tree : (this.parse(separated) as Root);
    visit(root);
    return root;
  };
}
