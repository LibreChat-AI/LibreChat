import type { FilterPiiCategory, FilterPiiReadyPattern } from 'librechat-data-provider';

/** A stretch of the text, as start and end offsets. */
export type TextSpan = readonly [start: number, end: number];

/**
 * A ready-made pattern: a shape with bounded repetition, so that the time grows with the length of
 * the text, and a check of what it found, such as a check digit.
 */
interface PatternDefinition {
  readonly id: FilterPiiReadyPattern;
  readonly label: string;
  readonly category: FilterPiiCategory;
  /** What it finds, in order, and `null` between two windows of a long text: a place to pause. */
  search(text: string): Iterable<TextSpan | null>;
}

export interface ReadyPattern extends PatternDefinition {
  /** Every match, without the places to pause. */
  find(text: string): Iterable<TextSpan>;
}

/** So many positions at which a match may start are tried before a search offers to pause. */
export const SEARCH_WINDOW = 65_536;
/** The most characters that a `(?<!...)` of a pattern reads. */
const READ_BEFORE = 2;
/** At least the longest match and its `(?!...)`, for every pattern that names no other length. */
const READ_AHEAD = 128;

interface TextMatch {
  readonly index: number;
  readonly found: string;
}

/**
 * The matches of a global regex, one window of the text after the other. A window reads on for
 * `ahead` characters, so an attempt at any position sees what it would see in the whole text, and
 * the next window starts where the regex would go on. The matches are therefore the same.
 */
function* searchWindows(
  source: RegExp,
  text: string,
  ahead: number = READ_AHEAD,
  from = 0,
): Generator<TextMatch | null, void> {
  const regex = new RegExp(source);
  let position = from;
  while (position < text.length) {
    const limit = position + SEARCH_WINDOW;
    const offset = Math.max(0, position - READ_BEFORE);
    const part = text.slice(offset, limit + ahead);
    regex.lastIndex = position - offset;
    for (let match = regex.exec(part); match != null; match = regex.exec(part)) {
      const index = offset + match.index;
      if (index >= limit) break;
      position = offset + regex.lastIndex;
      yield { index, found: match[0] };
    }
    position = Math.max(position, limit);
    if (position < text.length) yield null;
  }
}

function* searchFirst(
  source: RegExp,
  text: string,
  from: number,
): Generator<null, TextMatch | null> {
  for (const match of searchWindows(source, text, READ_AHEAD, from)) {
    if (match != null) return match;
    yield null;
  }
  return null;
}

function digitsOf(text: string): string {
  return text.replace(/\D/g, '');
}

function shape(
  source: RegExp,
  accept: (found: string) => boolean = () => true,
  ahead?: number,
): PatternDefinition['search'] {
  return function* search(text) {
    for (const match of searchWindows(source, text, ahead)) {
      if (match == null) yield null;
      else if (accept(match.found)) yield [match.index, match.index + match.found.length];
    }
  };
}

const MAX_LOCAL_PART = 64;
const MAX_DOMAIN = 255;
const MAX_LABEL = 63;
const MAX_DOMAIN_DOTS = 8;
const MIN_TLD = 2;
const MAX_TLD = 24;
const anyLetter = /\p{L}/u;
const anyNumber = /\p{N}/u;
const combiningMark = /\p{M}/u;
const commonScript = /\p{sc=Common}/u;
/** Scripts written without word spaces (or with attached particles). */
const spacelessScript =
  /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}\p{sc=Bopomofo}\p{sc=Yi}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}\p{sc=Tibetan}\p{sc=Javanese}\p{sc=Balinese}\p{sc=Sundanese}\p{sc=Tai_Le}\p{sc=New_Tai_Lue}\p{sc=Tai_Tham}\p{sc=Tai_Viet}]/u;
const spacelessExtension =
  /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}\p{scx=Yi}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmer}\p{scx=Myanmar}\p{scx=Tibetan}\p{scx=Javanese}\p{scx=Balinese}\p{scx=Sundanese}\p{scx=Tai_Le}\p{scx=New_Tai_Lue}\p{scx=Tai_Tham}\p{scx=Tai_Viet}]/u;
const latinOrCyrillicExtension = /[\p{scx=Latin}\p{scx=Cyrillic}]/u;

/** Lazy BMP char-kind cache: 0 unseen, 1 none, 2 spaced letter, 3 spaceless letter/number, 4 spaced number, 5 spaceless mark. */
const bmpCharKind = new Uint8Array(0x10000);

interface SpacelessTldEntry {
  readonly nfc: string;
  readonly parts: readonly (readonly [composed: string, decomposed: string])[] | null;
}

/** IANA top-level domains in scripts written without spaces, indexed by NFC and NFD first code unit. */
const spacelessTldsByFirst = new Map<string, SpacelessTldEntry[]>();
for (const tld of (
  '中国 中國 香港 台湾 台灣 臺灣 澳门 澳門 新加坡 公司 网络 網路 集团 机构 政府 政务 公益 组织机构 ' +
  '网址 网店 商城 在线 中文网 移动 佛山 广东 我爱你 八卦 世界 企业 信息 娱乐 新闻 时尚 游戏 招聘 ' +
  '健康 慈善 手机 餐厅 购物 商店 网站 商标 电器 食品 书籍 書籍 珠宝 汽车 家电 家電 微博 联通 谷歌 亚马逊 ' +
  '诺基亚 飞利浦 淡马锡 香格里拉 大众汽车 电讯盈科 電訊盈科 嘉里大酒店 嘉里 中信 工行 天主教 点看 大拿 ' +
  'みんな セール ファッション ストア ポイント クラウド コム グーグル アマゾン 通販 ' +
  '한국 삼성 닷컴 닷넷 ไทย คอม ລາວ'
).split(' ')) {
  const nfd = tld.normalize('NFD');
  const entry: SpacelessTldEntry = {
    nfc: tld,
    parts: nfd === tld ? null : [...tld].map((ch) => [ch, ch.normalize('NFD')] as const),
  };
  const keys = nfd[0] === tld[0] ? [tld[0]] : [tld[0], nfd[0]];
  for (const key of keys) {
    const group = spacelessTldsByFirst.get(key);
    if (group == null) spacelessTldsByFirst.set(key, [entry]);
    else group.push(entry);
  }
}
for (const group of spacelessTldsByFirst.values()) {
  group.sort((left, right) => right.nfc.length - left.nfc.length);
}

function isLocalPunct(code: number): boolean {
  return code === 46 || code === 95 || code === 37 || code === 43 || code === 39 || code === 45;
}

/** Code-unit length of the code point starting at `pos` (2 for a surrogate pair, else 1). */
function nextStep(text: string, pos: number): 1 | 2 {
  const code = text.charCodeAt(pos);
  if (code >= 0xd800 && code <= 0xdbff && pos + 1 < text.length) {
    const low = text.charCodeAt(pos + 1);
    if (low >= 0xdc00 && low <= 0xdfff) return 2;
  }
  return 1;
}

/** Code-unit length of the code point ending at `end` (2 for a surrogate pair, else 1). */
function prevStep(text: string, end: number): 1 | 2 {
  const code = text.charCodeAt(end - 1);
  if (code >= 0xdc00 && code <= 0xdfff && end >= 2) {
    const high = text.charCodeAt(end - 2);
    if (high >= 0xd800 && high <= 0xdbff) return 2;
  }
  return 1;
}

type CharKind = 0 | 1 | 2 | 3 | 4;

function classifyChar(char: string): CharKind {
  if (anyNumber.test(char)) return spacelessScript.test(char) ? 2 : 3;
  if (anyLetter.test(char)) {
    if (
      spacelessScript.test(char) ||
      (commonScript.test(char) &&
        spacelessExtension.test(char) &&
        !latinOrCyrillicExtension.test(char))
    ) {
      return 2;
    }
    return 1;
  }
  if (
    combiningMark.test(char) &&
    spacelessExtension.test(char) &&
    !latinOrCyrillicExtension.test(char)
  ) {
    return 4;
  }
  return 0;
}

/** 1 spaced letter, 2 spaceless letter/number, 3 spaced number, 4 spaceless mark, 0 other. */
function charKind(code: number): CharKind {
  if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) return 1;
  if (code >= 48 && code <= 57) return 3;
  if (code < 128) return 0;
  if (code < 0x10000) {
    const cached = bmpCharKind[code];
    if (cached !== 0) return (cached - 1) as CharKind;
    const kind = classifyChar(String.fromCharCode(code));
    bmpCharKind[code] = kind + 1;
    return kind;
  }
  return classifyChar(String.fromCodePoint(code));
}

function matchSpacelessTld(text: string, start: number, limit: number): number {
  const group = spacelessTldsByFirst.get(text[start]);
  if (group == null) return 0;
  for (const { nfc, parts } of group) {
    let matchedEnd = -1;
    if (start + nfc.length <= limit && text.startsWith(nfc, start)) {
      matchedEnd = start + nfc.length;
    } else if (parts != null) {
      let pos = start;
      let ok = true;
      for (const [composed, decomposed] of parts) {
        if (pos + composed.length <= limit && text.startsWith(composed, pos)) {
          pos += composed.length;
        } else if (
          decomposed !== composed &&
          pos + decomposed.length <= limit &&
          text.startsWith(decomposed, pos)
        ) {
          pos += decomposed.length;
        } else {
          ok = false;
          break;
        }
      }
      if (ok) matchedEnd = pos;
    }
    if (matchedEnd > start) {
      if (matchedEnd < text.length && charKind(text.codePointAt(matchedEnd)!) === 4) {
        continue;
      }
      return matchedEnd - start;
    }
  }
  return 0;
}

/** End offset of a mixed or spaceless label that ends at a dot before another label, or 0. */
function mixedMiddleLabelEnd(
  text: string,
  start: number,
  limit: number,
  allowSpaced: boolean,
): number {
  let pos = start;
  let lastEnd = start;
  let chars = 0;
  while (pos < limit && chars < MAX_LABEL) {
    const step = nextStep(text, pos);
    const cp = step === 2 ? text.codePointAt(pos)! : text.charCodeAt(pos);
    if (cp === 45) {
      if (pos === start) return 0;
      pos++;
      chars++;
      continue;
    }
    const kind = charKind(cp);
    const ok =
      kind === 2 ||
      (allowSpaced ? kind === 1 || kind === 3 : kind === 3) ||
      (pos > start && kind === 4);
    if (!ok) break;
    pos += step;
    chars++;
    lastEnd = pos;
  }
  if (lastEnd === start || lastEnd >= text.length || text.charCodeAt(lastEnd) !== 46) return 0;
  if (lastEnd + 1 >= text.length) return 0;
  const afterStep = nextStep(text, lastEnd + 1);
  const afterCp = afterStep === 2 ? text.codePointAt(lastEnd + 1)! : text.charCodeAt(lastEnd + 1);
  const afterKind = charKind(afterCp);
  return afterKind === 1 || afterKind === 2 || afterKind === 3 ? lastEnd : 0;
}

/** Reads a dotted domain ending in a TLD of 2 to 24 spaced-script letters or a known IDN TLD. */
function readDomain(text: string, start: number): { end: number; tldStart: number } | null {
  const limit = Math.min(text.length, start + MAX_DOMAIN);
  let pos = start;
  let dots = 0;
  let labelStart = start;
  let labelChars = 0;
  let hasLetter = false;
  let hasDigit = false;
  let hasHyphen = false;

  while (pos < limit) {
    labelStart = pos;
    labelChars = 0;
    hasLetter = false;
    hasDigit = false;
    hasHyphen = false;

    const firstStep = nextStep(text, pos);
    const firstCp = firstStep === 2 ? text.codePointAt(pos)! : text.charCodeAt(pos);
    const firstKind = charKind(firstCp);
    if (firstKind === 0 || firstKind === 4) return null;
    if (firstKind === 2) {
      const midEnd = mixedMiddleLabelEnd(text, pos, limit, dots <= 1);
      if (midEnd > 0) {
        if (dots >= MAX_DOMAIN_DOTS || midEnd + 1 >= limit) return null;
        dots++;
        pos = midEnd + 1;
        continue;
      }
      if (dots === 0) return null;
      const tldLen = matchSpacelessTld(text, pos, limit);
      if (tldLen === 0) return null;
      return { end: pos + tldLen, tldStart: pos };
    }
    if (firstKind === 3) hasDigit = true;
    else hasLetter = true;

    pos += firstStep;
    labelChars = 1;
    let lastEnd = pos;
    let lastChars = 1;
    let sawHyphen = false;
    while (pos < limit && labelChars < MAX_LABEL) {
      const step = nextStep(text, pos);
      const cp = step === 2 ? text.codePointAt(pos)! : text.charCodeAt(pos);
      if (cp === 45) {
        sawHyphen = true;
        pos++;
        labelChars++;
        continue;
      }
      const kind = charKind(cp);
      if (kind !== 1 && kind !== 3) {
        /* A first label (before any dot) may mix spaced and spaceless characters if a dot follows. */
        if (dots === 0 && (kind === 2 || kind === 4)) {
          const midEnd = mixedMiddleLabelEnd(text, labelStart, limit, true);
          if (midEnd > 0 && midEnd + 1 < limit) {
            dots++;
            pos = midEnd + 1;
            lastEnd = -1;
            break;
          }
        }
        break;
      }
      if (kind === 3) hasDigit = true;
      else hasLetter = true;
      if (sawHyphen) hasHyphen = true;
      pos += step;
      labelChars++;
      lastEnd = pos;
      lastChars = labelChars;
    }
    if (lastEnd === -1) continue;
    pos = lastEnd;
    labelChars = lastChars;

    if (pos < text.length && text.charCodeAt(pos) === 46 && pos + 1 < text.length) {
      const nextPos = pos + 1;
      const afterStep = nextStep(text, nextPos);
      const afterCp = afterStep === 2 ? text.codePointAt(nextPos)! : text.charCodeAt(nextPos);
      const afterKind = charKind(afterCp);
      const nextContinues =
        afterKind === 1 ||
        afterKind === 3 ||
        (afterKind === 2 &&
          (mixedMiddleLabelEnd(text, nextPos, limit, dots === 0) > 0 ||
            matchSpacelessTld(text, nextPos, limit) > 0));
      if (nextContinues) {
        if (dots >= MAX_DOMAIN_DOTS || nextPos >= limit) return null;
        dots++;
        pos = nextPos;
        continue;
      }
    }
    break;
  }

  if (
    dots === 0 ||
    !hasLetter ||
    hasDigit ||
    hasHyphen ||
    labelChars < MIN_TLD ||
    labelChars > MAX_TLD
  ) {
    return null;
  }

  if (pos < text.length) {
    const nextStepLen = nextStep(text, pos);
    const nextCp = nextStepLen === 2 ? text.codePointAt(pos)! : text.charCodeAt(pos);
    const nextKind = charKind(nextCp);
    if (nextCp === 95 || nextKind === 1 || nextKind === 3) {
      return null;
    }
    if ((nextCp === 45 || nextCp === 46) && pos + 1 < text.length) {
      const afterStep = nextStep(text, pos + 1);
      const afterCp = afterStep === 2 ? text.codePointAt(pos + 1)! : text.charCodeAt(pos + 1);
      const afterKind = charKind(afterCp);
      if (afterKind === 1 || afterKind === 3) {
        return null;
      }
    }
  }

  return { end: pos, tldStart: labelStart };
}

function trimLocalLeading(text: string, start: number, at: number): number {
  let pos = start;
  while (pos < at) {
    const step = nextStep(text, pos);
    const cp = step === 2 ? text.codePointAt(pos)! : text.charCodeAt(pos);
    if (/[.'%+-]/.test(text[pos]) || charKind(cp) === 4) {
      pos += step;
      continue;
    }
    break;
  }
  return pos;
}

/**
 * When a spaced-script local part stops at a spaceless character inside an explicit address
 * delimiter (`<...>`, `"..."`, or `mailto:`), extends the local part back to that delimiter.
 */
function extendDelimitedLocal(
  text: string,
  at: number,
  start: number,
  localChars: number,
  end: number,
): number {
  if (start === 0) return start;
  const prevStepLen = prevStep(text, start);
  const prevCp = prevStepLen === 2 ? text.codePointAt(start - 2)! : text.charCodeAt(start - 1);
  const prevKind = charKind(prevCp);
  if (prevKind !== 2 && prevKind !== 4) return start;

  let ext = start;
  let chars = localChars;
  while (ext > 0 && chars <= MAX_LOCAL_PART) {
    const step = prevStep(text, ext);
    const cp = step === 2 ? text.codePointAt(ext - 2)! : text.charCodeAt(ext - 1);
    if (charKind(cp) !== 0 || isLocalPunct(cp)) {
      ext -= step;
      chars++;
      continue;
    }
    break;
  }
  if (chars > MAX_LOCAL_PART) return start;
  const opener = ext > 0 ? text[ext - 1] : '';
  const closer = text[end] ?? '';
  const delimited =
    (opener === '<' && closer === '>') ||
    (opener === '"' && closer === '"') ||
    (ext >= 7 && text.slice(ext - 7, ext).toLowerCase() === 'mailto:');
  if (!delimited) return start;
  ext = trimLocalLeading(text, ext, at);
  return ext < at ? ext : start;
}

/**
 * Endings of file names (`icon@2x.png`) and of hosts that receive no mail (`root@db.internal`).
 * One that is also a country or another domain with mail, such as `rs` or `sh`, is not listed.
 */
const notMailDomains = new Set(
  (
    'png jpg jpeg gif svg webp ico avif bmp tiff js mjs cjs jsx ts mts cts tsx css scss sass less ' +
    'min map json yml yaml mdx html htm xml txt csv log lock rb go java kt exe dll gz tar tgz pdf ' +
    'doc docx xls xlsx ppt pptx mp3 mp4 wav woff woff2 ttf vue local localhost internal service'
  ).split(' '),
);

/** Looks around each `@`, which is far cheaper than trying an address at every letter. */
function* findEmails(text: string): Iterable<TextSpan | null> {
  let limit = SEARCH_WINDOW;
  for (let at = text.indexOf('@'); at !== -1; at = text.indexOf('@', at + 1)) {
    if (at >= limit) {
      yield null;
      limit = at + SEARCH_WINDOW;
    }
    let start = at;
    let localChars = 0;
    while (start > 0 && localChars <= MAX_LOCAL_PART) {
      const step = prevStep(text, start);
      const cp = step === 2 ? text.codePointAt(start - 2)! : text.charCodeAt(start - 1);
      const kind = charKind(cp);
      if (kind === 1 || kind === 3 || isLocalPunct(cp)) {
        start -= step;
        localChars++;
        continue;
      }
      break;
    }
    if (start === at) {
      while (start > 0 && localChars <= MAX_LOCAL_PART) {
        const step = prevStep(text, start);
        const cp = step === 2 ? text.codePointAt(start - 2)! : text.charCodeAt(start - 1);
        if (charKind(cp) !== 0 || isLocalPunct(cp)) {
          start -= step;
          localChars++;
          continue;
        }
        break;
      }
    }
    if (localChars > MAX_LOCAL_PART) continue;
    const rawStart = start;
    start = trimLocalLeading(text, start, at);
    if (start === at || text[at - 1] === '.') continue;

    const domain = readDomain(text, at + 1);
    if (domain == null) continue;
    if (notMailDomains.has(text.slice(domain.tldStart, domain.end).toLowerCase())) continue;
    /* `react@18.2.0-rc.beta` is a package version, `@scope/name@tag.next` a package. */
    if (/^v?\d+\.\d/.test(text.slice(at + 1, domain.end))) continue;
    const { end } = domain;
    const delimitedStart = extendDelimitedLocal(text, at, rawStart, localChars, end);
    if (delimitedStart < rawStart) start = delimitedStart;
    const before = start > 0 ? text[start - 1] : '';
    if (before === '@') continue;
    /* `https://user@host.com` and `https://user:password@host.com` */
    if (start > 3) {
      const prefix = text.slice(Math.max(0, start - 256), start);
      if (
        prefix.includes('://') &&
        ((/[:/]/.test(before) && /:\/\/[^\s/@]*$/.test(prefix)) ||
          /:\/\/[^\s/@]*:[^\s/@]*$/.test(prefix))
      ) {
        continue;
      }
    }
    /* `git@github.com:owner/repo` */
    if (text.slice(start, at) === 'git' && /[:/]/.test(text[end] ?? '')) continue;
    yield [start, end];
  }
}

/** Area code and exchange of the North American plan: 2 to 9 first, and neither is N11. */
const northAmerican = /^[2-9](?!11)\d{2}[2-9](?!11)\d{6}$/;
const twoDigitCountries = new Set(
  (
    '20 27 30 31 32 33 34 36 39 40 41 43 44 45 46 47 48 49 51 52 53 54 55 56 57 58 60 61 62 63 ' +
    '64 65 66 81 82 84 86 90 91 92 93 94 95 98'
  ).split(' '),
);
const threeDigitCountry =
  /^(?:21[1-368]|22\d|23\d|24\d|25[0-8]|26\d|29[0179]|35\d|37\d|38[0-35-79]|42[013]|50\d|59\d|67[02-9]|68[0-35-9]|69[0-2]|85[02356]|88[06]|96[0-8]|97[0-79]|99[2-68])/;

function isInternationalPhone(found: string): boolean {
  /* One more may close than open: `(+34) 612 345 678` is found from the plus sign on. */
  const open = (found.match(/\)/g)?.length ?? 0) - (found.match(/\(/g)?.length ?? 0);
  if (open < 0 || open > 1) return false;
  const digits = digitsOf(found);
  if (digits.startsWith('1')) return digits.length === 11 && northAmerican.test(digits.slice(1));
  if (digits.startsWith('7')) return digits.length === 11;
  if (threeDigitCountry.test(digits)) return digits.length >= 10 && digits.length <= 13;
  return twoDigitCountries.has(digits.slice(0, 2)) && digits.length >= 10 && digits.length <= 14;
}

function isNorthAmericanPhone(found: string): boolean {
  const separators = found.replace(/^(?:1[-. ])?(?:\(\d{3}\) ?)?/, '').match(/[-. ]/g);
  return new Set(separators).size === 1 && northAmerican.test(digitsOf(found).slice(-10));
}

/** The regex takes a number that follows after a space along, such as an extension. */
function* findInternationalPhones(text: string): Iterable<TextSpan | null> {
  const candidates =
    /(?<![\w+.@])\+[1-9](?:(?: \/ |\)[ .-]?|[ .-]?\(|[ ./-])?\d){6,14}(?!(?!x\d|ext)\w|[.-]\d)/g;
  for (const match of searchWindows(candidates, text)) {
    if (match == null) {
      yield null;
      continue;
    }
    let { found } = match;
    while (found !== '' && !isInternationalPhone(found)) {
      found = found.slice(0, Math.max(0, found.lastIndexOf(' ')));
    }
    if (found !== '') yield [match.index, match.index + found.length];
  }
}

/** Visa, Mastercard, Discover, JCB and UnionPay with 16 digits, American Express, Diners Club. */
const cardNumber =
  /^(?:4\d{15}|5[1-5]\d{14}|2(?:22[1-9]|2[3-9]\d|[3-6]\d{2}|7[01]\d|720)\d{12}|(?:6011|64[4-9]\d|65\d{2})\d{12}|35(?:2[89]|[3-8]\d)\d{12}|62\d{14}|3[47]\d{13}|3(?:0[0-5]|[689]\d)\d{11})$/;

function hasCheckDigit(digits: string): boolean {
  let sum = 0;
  for (let index = 0; index < digits.length; index++) {
    const digit = Number(digits[digits.length - 1 - index]);
    const doubled = digit * 2;
    if (index % 2 === 0) sum += digit;
    else sum += doubled > 9 ? doubled - 9 : doubled;
  }
  return sum % 10 === 0;
}

function isPaymentCard(found: string): boolean {
  const digits = digitsOf(found);
  return cardNumber.test(digits) && hasCheckDigit(digits);
}

/** Length of an IBAN by country, from the SWIFT registry. */
const ibanLengths = new Map(
  (
    'NO15 BE16 DK18 FI18 FO18 GL18 NL18 SD18 MK19 SI19 AT20 BA20 EE20 KZ20 LT20 LU20 XK20 CH21 ' +
    'HR21 LI21 LV21 BG22 BH22 CR22 DE22 GB22 GE22 IE22 ME22 RS22 VA22 AE23 GI23 IL23 IQ23 OM23 ' +
    'SO23 TL23 AD24 CZ24 ES24 MD24 PK24 RO24 SA24 SE24 SK24 TN24 VG24 LY25 PT25 ST25 IS26 TR26 ' +
    'BI27 DJ27 FR27 GR27 IT27 MC27 MR27 SM27 AL28 AZ28 BY28 CY28 DO28 GT28 HU28 LB28 NI28 PL28 ' +
    'SV28 BR29 EG29 PS29 QA29 UA29 JO30 KW30 MN20 MU30 YE30 MT31 SC31 LC32 RU33 FK18'
  )
    .split(' ')
    .map((entry) => [entry.slice(0, 2), Number(entry.slice(2))]),
);

/** ISO 13616: the first four characters moved to the end, letters as numbers, modulo 97 is 1. */
function isIban(compact: string): boolean {
  let remainder = 0;
  for (const character of compact.slice(4) + compact.slice(0, 4)) {
    const value = parseInt(character, 36);
    remainder = (remainder * (value > 9 ? 100 : 10) + value) % 97;
  }
  return remainder === 1;
}

/** Reads as many characters as the country's IBAN has, with a space allowed after every four. */
function* findIbans(text: string): Iterable<TextSpan | null> {
  for (const match of searchWindows(/(?<![\w/-])[A-Z]{2}\d{2}(?= ?[A-Z\d]{4})/g, text)) {
    if (match == null) {
      yield null;
      continue;
    }
    const { index, found: head } = match;
    const length = ibanLengths.get(head.slice(0, 2));
    if (length == null) continue;
    let compact = head;
    let end = index + head.length;
    while (compact.length < length) {
      const next = compact.length % 4 === 0 && text[end] === ' ' ? end + 1 : end;
      if (!/^[A-Z\d]$/.test(text[next] ?? '')) break;
      compact += text[next];
      end = next + 1;
    }
    if (compact.length === length && !/^\w$/.test(text[end] ?? '') && isIban(compact)) {
      yield [index, end];
    }
  }
}

/** The whole block, or everything after the first line when the last one is missing. */
function* findPrivateKeys(text: string): Iterable<TextSpan | null> {
  const first = /-----BEGIN (?:[A-Z\d]{1,12} ){0,3}PRIVATE KEY(?: BLOCK)?-----/g;
  const last = /-----END (?:[A-Z\d]{1,12} ){0,3}PRIVATE KEY(?: BLOCK)?-----/g;
  for (let position = 0; position < text.length; ) {
    const start = yield* searchFirst(first, text, position);
    if (start == null) return;
    const close = yield* searchFirst(last, text, start.index + start.found.length);
    position = close == null ? text.length : close.index + close.found.length;
    yield [start.index, position];
  }
}

const definitions: readonly PatternDefinition[] = [
  { id: 'email_address', label: 'email address', category: 'email', search: findEmails },
  {
    id: 'phone_international',
    label: 'phone number',
    category: 'phone',
    search: findInternationalPhones,
  },
  {
    id: 'phone_north_america',
    label: 'phone number',
    category: 'phone',
    search: shape(
      /(?<![\w.+/#-])(?:1[-. ])?(?:\([2-9]\d{2}\) ?[2-9]\d{2}[-. ]|[2-9]\d{2}[-.][2-9]\d{2}[-.])\d{4}(?!(?!x\d|ext)\w|[-.]\w)/g,
      isNorthAmericanPhone,
    ),
  },
  /* After four groups of four, a fifth means a longer number, unless it is an expiry date (MMYY). */
  {
    id: 'payment_card',
    label: 'payment card number',
    category: 'payment_card',
    search: shape(
      /(?<![\w/+#]|\w[.-])(?:\d{4}([ -])\d{4}\1\d{4}\1\d{4}(?! (?!(?:0[1-9]|1[0-2])\d\d(?!\d))\d{4}(?!\d))|3\d{3}([ -])\d{6}\2\d{4,5}|\d{14,16})(?!\w|[.-]\w)/g,
      isPaymentCard,
    ),
  },
  { id: 'iban', label: 'IBAN', category: 'bank_account', search: findIbans },
  {
    id: 'us_ssn',
    label: 'US Social Security number',
    category: 'government_id',
    search: shape(/(?<![\w.+/#-])(?!000|666|9)\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?!\w|[-.]\w)/g),
  },
  {
    id: 'private_key',
    label: 'private key',
    category: 'credential',
    search: findPrivateKeys,
  },
  {
    id: 'aws_access_key',
    label: 'AWS access key ID',
    category: 'credential',
    search: shape(/(?<![A-Za-z\d])(?:AKIA|ASIA)[A-Z2-7]{16}(?![A-Za-z\d])/g),
  },
  {
    id: 'github_token',
    label: 'GitHub token',
    category: 'credential',
    /* A token of an app installation can hold a JSON Web Token, with dots. */
    search: shape(
      /(?<!\w)(?:gh[pour]_[A-Za-z\d]{36,255}|ghs_[\w.-]{35,8000}[\w-]|github_pat_\w{60,255})/g,
      undefined,
      8_192,
    ),
  },
  {
    id: 'slack_token',
    label: 'Slack token',
    category: 'credential',
    /* A token that is rotated has `xoxe.` before its own prefix. */
    search: shape(
      /(?<![A-Za-z\d])(?:xoxe\.)?(?:xox[abeoprs]|xapp|xwfp)-[A-Za-z\d-]{10,500}/g,
      undefined,
      512,
    ),
  },
  {
    id: 'json_web_token',
    label: 'JSON Web Token',
    category: 'credential',
    search: shape(
      /(?<![\w.-])eyJ[\w-]{10,2000}\.eyJ[\w-]{10,8000}\.[\w-]{16,1400}/g,
      undefined,
      12_288,
    ),
  },
];

/** Off unless a filter names them. The order decides which one a block names first. */
export const READY_PATTERNS: readonly ReadyPattern[] = definitions.map((definition) => ({
  ...definition,
  *find(text) {
    for (const span of definition.search(text)) if (span != null) yield span;
  },
}));
