import { parse } from 'acorn';
import { SaxesParser } from 'saxes';
import { Tokenizer, TokenizerMode } from 'parse5';
import type { TokenHandler, Token } from 'parse5';
import type { Options } from 'acorn';
import type { Position } from './position';
import { createLocator } from './position';
import { findJsonFault } from './json';

/** Characters of script that are checked. A bundled library can be larger and is left alone. */
export interface ScriptLimits {
  fileScript: number;
  /** In all files of one call together. */
  totalScript: number;
}

export const SCRIPT_LIMITS: Readonly<ScriptLimits> = {
  fileScript: 512 * 1024,
  totalScript: 1024 * 1024,
};
const MAX_ERRORS = 10;
const MAX_MESSAGE = 200;

export interface DraftFile {
  path: string;
  content: string;
}

export interface SyntaxFault extends Position {
  path: string;
  message: string;
}

/**
 * `too_large`: more script than is checked. `too_deep`: nested beyond what the parser can
 * follow. `doctype`: an SVG that declares its own entities, which the parser does not read.
 * `no_verdict`: the check itself did not finish. `copied`: the file was taken as it is.
 */
export type UncheckedReason = 'too_large' | 'too_deep' | 'doctype' | 'no_verdict' | 'copied';

export interface UncheckedFile {
  path: string;
  reason: UncheckedReason;
}

export interface SyntaxReport {
  errors: SyntaxFault[];
  /** Accepted without a complete check. */
  unchecked: UncheckedFile[];
}

interface Fault {
  offset: number;
  message: string;
}

/** A fault, a reason why the text could not be checked, or nothing to report. */
type Verdict = Fault | UncheckedReason | undefined;

const BOM = /^\uFEFF/;
const EXTENSION = /\.([^./]+)$/;

const CLASSIC_TYPES: ReadonlySet<string> = new Set([
  '',
  'text/javascript',
  'application/javascript',
  'text/ecmascript',
  'application/ecmascript',
  'application/x-javascript',
  'text/x-javascript',
]);
const JSON_TYPES: ReadonlySet<string> = new Set([
  'application/json',
  'application/ld+json',
  'importmap',
  'speculationrules',
]);

const isAcornError = (error: unknown): error is SyntaxError & { pos: number } =>
  error instanceof SyntaxError && 'pos' in error && typeof error.pos === 'number';

function checkScript(source: string, sourceType: Options['sourceType']): Verdict {
  try {
    parse(source, { sourceType, ecmaVersion: 'latest', allowHashBang: true });
    return undefined;
  } catch (error) {
    if (error instanceof RangeError) {
      return 'too_deep';
    }
    if (!isAcornError(error)) {
      throw error;
    }
    return { offset: error.pos, message: error.message.replace(/ \(\d+:\d+\)$/, '') };
  }
}

/** The page that loads a `.js` file decides how it is read, so either reading is good enough. */
function checkScriptFile(source: string): Verdict {
  const asModule = checkScript(source, 'module');
  if (asModule === undefined) {
    return undefined;
  }
  const asClassic = checkScript(source, 'script');
  if (asClassic === undefined) {
    return undefined;
  }
  /** One reading that could not be finished may have been the right one. */
  if (typeof asModule === 'string') {
    return asModule;
  }
  if (typeof asClassic === 'string') {
    return asClassic;
  }
  return asModule.offset > asClassic.offset ? asModule : asClassic;
}

function checkJson(source: string): Verdict {
  try {
    JSON.parse(source);
    return undefined;
  } catch (error) {
    if (error instanceof RangeError) {
      return 'too_deep';
    }
    const offset = findJsonFault(source);
    const found = offset < source.length ? `Unexpected ${JSON.stringify(source[offset])}` : '';
    return { offset, message: `${found || 'Unexpected end'} in JSON` };
  }
}

/** Skips what may hold any `&`. Each part also matches when it is never closed, so no text is read twice. */
const BARE_AMPERSAND =
  /<!--(?:[^]*?-->|[^]*)|<!\[CDATA\[(?:[^]*?\]\]>|[^]*)|<\?(?:[^]*?\?>|[^]*)|&(?![^\s&;<]+;)/g;

/** The parser reads on to the next semicolon before it objects to a bare `&`, often lines later. */
function findBareAmpersand(source: string): number {
  for (const { 0: match, index } of source.matchAll(BARE_AMPERSAND)) {
    if (match === '&') {
      return index;
    }
  }
  return -1;
}

function checkSvg(source: string): Verdict {
  let subset = false;
  let fault: Fault | undefined;
  const parser = new SaxesParser({ xmlns: true });
  parser.on('doctype', (doctype) => {
    subset ||= doctype.includes('[');
  });
  parser.on('error', (error) => {
    fault ??= {
      offset: Math.min(parser.position, source.length),
      message: error.message.replace(/^\d+:\d+: /, ''),
    };
  });
  /** In pieces, so that a broken file is given up early and its position stays close to the fault. */
  for (let i = 0; i < source.length && !fault; i += 1024) {
    parser.write(source.slice(i, i + 1024));
  }
  if (!fault) {
    parser.close();
  }
  if (!fault || subset) {
    return fault && 'doctype';
  }
  const ampersand = findBareAmpersand(source.slice(0, fault.offset));
  return ampersand === -1
    ? fault
    : { offset: ampersand, message: 'A bare "&" has to be written as "&amp;"' };
}

interface Script {
  start: number;
  end: number;
  type: string;
}

const RAW_TEXT: ReadonlySet<string> = new Set([
  'style',
  'xmp',
  'iframe',
  'noembed',
  'noframes',
  'noscript',
]);

const UNCLOSED: Readonly<Record<string, string>> = {
  'eof-in-tag': 'The file ends inside a tag',
  'eof-in-comment': 'A comment is never closed',
};

/**
 * Finds the scripts of a page, and the few faults a browser cannot repair: an element or
 * comment that swallows the rest of the page. Everything else in HTML has a defined meaning.
 *
 * Uses the tokenizer without the tree builder, so memory does not grow with the number of
 * elements. Switching the tokenizer for elements with raw content is the caller's part then.
 * `onElement` is told of every start tag, also inside of `svg` and `math`.
 */
function readPage(
  source: string,
  onElement?: (tag: Token.TagToken) => void,
): { scripts: Script[]; faults: Fault[] } {
  const scripts: Script[] = [];
  const faults: Fault[] = [];
  let open: { name: string; offset: number } | undefined;
  let script: Omit<Script, 'end'> | undefined;
  /**
   * Open `svg` and `math` elements. Markup rules differ inside, and a page may forget to close
   * one, so a script there is skipped as a whole: read as text, not checked, never a fault.
   */
  let foreign = 0;

  const onStartTag = (token: Token.TagToken): void => {
    const { tagName: name, selfClosing, location, attrs } = token;
    onElement?.(token);
    if (foreign > 0 && selfClosing) {
      return;
    }
    if (name === 'svg' || name === 'math') {
      foreign += selfClosing ? 0 : 1;
      tokenizer.inForeignNode = foreign > 0;
      return;
    }
    if (name === 'script') {
      tokenizer.state = TokenizerMode.SCRIPT_DATA;
    } else if (foreign > 0) {
      return;
    } else if (name === 'title' || name === 'textarea') {
      tokenizer.state = TokenizerMode.RCDATA;
    } else if (RAW_TEXT.has(name)) {
      tokenizer.state = TokenizerMode.RAWTEXT;
    } else {
      return;
    }
    open = { name, offset: location?.startOffset ?? 0 };
    if (name !== 'script' || foreign > 0 || attrs.some((attr) => attr.name === 'src')) {
      return;
    }
    const type = attrs.find((attr) => attr.name === 'type')?.value ?? '';
    script = {
      start: location?.endOffset ?? 0,
      type: type.split(';')[0].trim().toLowerCase(),
    };
  };

  const onEndTag = ({ tagName: name, location }: Token.TagToken): void => {
    if (open?.name === name) {
      if (script && location) {
        scripts.push({ ...script, end: location.startOffset });
      }
      open = undefined;
      script = undefined;
      return;
    }
    if ((name === 'svg' || name === 'math') && foreign > 0) {
      foreign--;
      tokenizer.inForeignNode = foreign > 0;
    }
  };

  const ignore = (): void => undefined;
  const handler: TokenHandler = {
    onStartTag,
    onEndTag,
    onEof: ignore,
    onComment: ignore,
    onDoctype: ignore,
    onCharacter: ignore,
    onNullCharacter: ignore,
    onWhitespaceCharacter: ignore,
    onParseError: ({ code, startOffset }) => {
      const message = UNCLOSED[code];
      if (message && !open) {
        faults.push({ offset: startOffset, message });
      }
    },
  };
  const tokenizer = new Tokenizer({ sourceCodeLocationInfo: true }, handler);
  tokenizer.write(source, true);
  if (open && foreign === 0) {
    faults.push({ offset: open.offset, message: `<${open.name}> is never closed` });
  }
  return { scripts, faults };
}

/** Counts script text against what one file and one call may have checked. */
class ScriptBudget {
  private total = 0;

  constructor(private readonly limits: ScriptLimits) {}

  forFile(): (size: number) => boolean {
    let used = 0;
    return (size) => {
      if (used + size > this.limits.fileScript || this.total + size > this.limits.totalScript) {
        return false;
      }
      used += size;
      this.total += size;
      return true;
    };
  }
}

function checkPage(source: string, admit: (size: number) => boolean): Verdict[] {
  const { scripts, faults } = readPage(source);
  const verdicts: Verdict[] = [];
  for (const { start, end, type } of scripts) {
    const json = JSON_TYPES.has(type);
    if (!json && type !== 'module' && !CLASSIC_TYPES.has(type)) {
      continue;
    }
    const code = source.slice(start, end);
    if (json && code.trim() === '') {
      continue;
    }
    if (!json && !admit(code.length)) {
      verdicts.push('too_large');
      continue;
    }
    const verdict = json ? checkJson(code) : checkScript(code, type === 'module' ? type : 'script');
    verdicts.push(
      typeof verdict === 'object' ? { ...verdict, offset: verdict.offset + start } : verdict,
    );
  }
  return [...verdicts, ...faults];
}

function checkFile({ path, content }: DraftFile, budget: ScriptBudget): Verdict[] {
  const admit = budget.forFile();
  switch (EXTENSION.exec(path)?.[1].toLowerCase()) {
    case 'html':
    case 'htm':
      return checkPage(content, admit);
    case 'mjs':
      return [admit(content.length) ? checkScript(content, 'module') : 'too_large'];
    case 'js':
      return [admit(content.length) ? checkScriptFile(content) : 'too_large'];
    case 'json':
      return [checkJson(content)];
    case 'svg':
      return [checkSvg(content)];
    default:
      return [];
  }
}

const BLOCKED = {
  inline: 'A live page runs no script inside HTML. Move it to a .js file and load that with src',
  module: 'A live page loads no modules. Use a classic script: no type="module", no import',
  handler: 'A live page runs no code in attributes. Use addEventListener in a .js file',
};
/** Where an address can hold code instead. */
const ADDRESSES: ReadonlySet<string> = new Set(['href', 'src', 'action', 'formaction']);

function blockedReason({ tagName, attrs }: Token.TagToken): string | undefined {
  const isCode = ({ name, value }: Token.Attribute): boolean =>
    /^on./.test(name) || (ADDRESSES.has(name) && /^\s*javascript:/i.test(value));
  if (attrs.some(isCode)) {
    return BLOCKED.handler;
  }
  if (tagName !== 'script') {
    return undefined;
  }
  const value = attrs.find(({ name }) => name === 'type')?.value ?? '';
  const type = value.split(';')[0].trim().toLowerCase();
  if (type === 'module' || type === 'importmap') {
    return BLOCKED.module;
  }
  const hasFile = attrs.some(({ name }) => name === 'src' || name.endsWith('href'));
  /** A script of a type that browsers do not run is data. */
  return !hasFile && CLASSIC_TYPES.has(type) ? BLOCKED.inline : undefined;
}

/**
 * Finds what the policy of a live page would not run, so that its author learns of it before anyone
 * opens the page. Nothing depends on this list being complete: the policy is the protection.
 */
export function findBlockedScripts(files: readonly DraftFile[]): SyntaxFault[] {
  const errors: SyntaxFault[] = [];
  for (const { path, content } of files) {
    const extension = EXTENSION.exec(path)?.[1].toLowerCase();
    if (extension === 'mjs') {
      errors.push({ path, line: 1, column: 1, message: BLOCKED.module });
    }
    if (extension !== 'html' && extension !== 'htm') {
      continue;
    }
    const source = content.replace(BOM, '').replace(/\r\n/g, '\n');
    const locate = createLocator(source);
    readPage(source, (tag) => {
      const message = blockedReason(tag);
      if (message && errors.length < MAX_ERRORS) {
        errors.push({ path, ...locate(tag.location?.startOffset ?? 0), message });
      }
    });
  }
  return errors.slice(0, MAX_ERRORS);
}

/**
 * Parses scripts, JSON and SVG without running anything. Markdown, CSS and Mermaid are not
 * looked at: the first two cannot fail, and Mermaid needs a browser to be read.
 */
export function checkSyntax(
  files: readonly DraftFile[],
  limits?: Partial<ScriptLimits>,
): SyntaxReport {
  const errors: SyntaxFault[] = [];
  const unchecked: UncheckedFile[] = [];
  const budget = new ScriptBudget({ ...SCRIPT_LIMITS, ...limits });
  for (const { path, content } of files) {
    /** Positions then match what an editor shows, whatever the line endings. */
    const source = content.replace(BOM, '').replace(/\r\n/g, '\n');
    const verdicts = checkFile({ path, content: source }, budget);
    const reason = verdicts.find((verdict) => typeof verdict === 'string');
    if (reason !== undefined) {
      unchecked.push({ path, reason });
    }
    const locate = createLocator(source);
    const faults = verdicts.filter((verdict) => typeof verdict === 'object');
    for (const { offset, message } of faults.sort((a, b) => a.offset - b.offset)) {
      errors.push({ path, ...locate(offset), message: message.slice(0, MAX_MESSAGE) });
      if (errors.length === MAX_ERRORS) {
        return { errors, unchecked };
      }
    }
  }
  return { errors, unchecked };
}
