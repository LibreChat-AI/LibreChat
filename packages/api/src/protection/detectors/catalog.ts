import type { FilterPiiCategory, FilterPiiReadyPattern } from 'librechat-data-provider';

/** A stretch of the text, as start and end offsets. */
export type TextSpan = readonly [start: number, end: number];

/**
 * A ready-made pattern: a shape with bounded repetition, so that the time grows with the length of
 * the text, and a check of what it found, such as a check digit.
 */
export interface ReadyPattern {
  readonly id: FilterPiiReadyPattern;
  readonly label: string;
  readonly category: FilterPiiCategory;
  find(text: string): Iterable<TextSpan>;
}

function digitsOf(text: string): string {
  return text.replace(/\D/g, '');
}

function shape(
  source: RegExp,
  accept: (found: string) => boolean = () => true,
): ReadyPattern['find'] {
  return function* find(text) {
    for (const match of text.matchAll(source)) {
      if (accept(match[0])) {
        yield [match.index, match.index + match[0].length];
      }
    }
  };
}

const MAX_LOCAL_PART = 64;
const MAX_DOMAIN = 255;
const localCharacter = /[\p{L}\p{N}._%+'-]/u;
const domainShape =
  /^(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.){1,8}(\p{L}{2,24})(?![\p{L}\p{N}_]|-[\p{L}\p{N}]|\.[\p{L}\p{N}])/u;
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
function* findEmails(text: string): Iterable<TextSpan> {
  for (let at = text.indexOf('@'); at !== -1; at = text.indexOf('@', at + 1)) {
    let start = at;
    while (start > 0 && at - start <= MAX_LOCAL_PART && localCharacter.test(text[start - 1])) {
      start--;
    }
    if (at - start > MAX_LOCAL_PART) continue;
    while (start < at && /[.'%+-]/.test(text[start])) start++;
    if (start === at || text[at - 1] === '.') continue;

    const domain = domainShape.exec(text.slice(at + 1, at + 1 + MAX_DOMAIN));
    if (domain == null || notMailDomains.has(domain[1].toLowerCase())) continue;
    /* `react@18.2.0-rc.beta` is a package version, `@scope/name@tag.next` a package. */
    if (/^v?\d+\.\d/.test(domain[0])) continue;
    const before = start > 0 ? text[start - 1] : '';
    if (before === '@') continue;
    /* `https://user@host.com` and `https://user:password@host.com` */
    if (/[:/]/.test(before) && /:\/\/[^\s/@]*$/.test(text.slice(Math.max(0, start - 256), start))) {
      continue;
    }
    const end = at + 1 + domain[0].length;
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
function* findInternationalPhones(text: string): Iterable<TextSpan> {
  const candidates =
    /(?<![\w+.@])\+[1-9](?:(?: \/ |\)[ .-]?|[ .-]?\(|[ ./-])?\d){6,14}(?!(?!x\d|ext)\w|[.-]\d)/g;
  for (const { 0: candidate, index } of text.matchAll(candidates)) {
    let found = candidate;
    while (found !== '' && !isInternationalPhone(found)) {
      found = found.slice(0, Math.max(0, found.lastIndexOf(' ')));
    }
    if (found !== '') yield [index, index + found.length];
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
function* findIbans(text: string): Iterable<TextSpan> {
  for (const { 0: head, index } of text.matchAll(/(?<![\w/-])[A-Z]{2}\d{2}(?= ?[A-Z\d]{4})/g)) {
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
function* findPrivateKeys(text: string): Iterable<TextSpan> {
  const first = /-----BEGIN (?:[A-Z\d]{1,12} ){0,3}PRIVATE KEY(?: BLOCK)?-----/g;
  const last = /-----END (?:[A-Z\d]{1,12} ){0,3}PRIVATE KEY(?: BLOCK)?-----/g;
  for (let match = first.exec(text); match != null; match = first.exec(text)) {
    last.lastIndex = first.lastIndex;
    const end = last.exec(text) == null ? text.length : last.lastIndex;
    yield [match.index, end];
    first.lastIndex = end;
  }
}

/** Off unless a filter names them. The order decides which one a block names first. */
export const READY_PATTERNS: readonly ReadyPattern[] = [
  { id: 'email_address', label: 'email address', category: 'email', find: findEmails },
  {
    id: 'phone_international',
    label: 'phone number',
    category: 'phone',
    find: findInternationalPhones,
  },
  {
    id: 'phone_north_america',
    label: 'phone number',
    category: 'phone',
    find: shape(
      /(?<![\w.+/#-])(?:1[-. ])?(?:\([2-9]\d{2}\) ?[2-9]\d{2}[-. ]|[2-9]\d{2}[-.][2-9]\d{2}[-.])\d{4}(?!(?!x\d|ext)\w|[-.]\w)/g,
      isNorthAmericanPhone,
    ),
  },
  /* After four groups of four, a fifth means a longer number, unless it is an expiry date (MMYY). */
  {
    id: 'payment_card',
    label: 'payment card number',
    category: 'payment_card',
    find: shape(
      /(?<![\w/+#]|\w[.-])(?:\d{4}([ -])\d{4}\1\d{4}\1\d{4}(?! (?!(?:0[1-9]|1[0-2])\d\d(?!\d))\d{4}(?!\d))|3\d{3}([ -])\d{6}\2\d{4,5}|\d{14,16})(?!\w|[.-]\w)/g,
      isPaymentCard,
    ),
  },
  { id: 'iban', label: 'IBAN', category: 'bank_account', find: findIbans },
  {
    id: 'us_ssn',
    label: 'US Social Security number',
    category: 'government_id',
    find: shape(/(?<![\w.+/#-])(?!000|666|9)\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?!\w|[-.]\w)/g),
  },
  {
    id: 'private_key',
    label: 'private key',
    category: 'credential',
    find: findPrivateKeys,
  },
  {
    id: 'aws_access_key',
    label: 'AWS access key ID',
    category: 'credential',
    find: shape(/(?<![A-Za-z\d])(?:AKIA|ASIA)[A-Z2-7]{16}(?![A-Za-z\d])/g),
  },
  {
    id: 'github_token',
    label: 'GitHub token',
    category: 'credential',
    /* A token of an app installation can hold a JSON Web Token, with dots. */
    find: shape(
      /(?<!\w)(?:gh[pour]_[A-Za-z\d]{36,255}|ghs_[\w.-]{35,8000}[\w-]|github_pat_\w{60,255})/g,
    ),
  },
  {
    id: 'slack_token',
    label: 'Slack token',
    category: 'credential',
    /* A token that is rotated has `xoxe.` before its own prefix. */
    find: shape(/(?<![A-Za-z\d])(?:xoxe\.)?(?:xox[abeoprs]|xapp|xwfp)-[A-Za-z\d-]{10,500}/g),
  },
  {
    id: 'json_web_token',
    label: 'JSON Web Token',
    category: 'credential',
    find: shape(/(?<![\w.-])eyJ[\w-]{10,2000}\.eyJ[\w-]{10,8000}\.[\w-]{16,1400}/g),
  },
];
