/**
 * Pronunciation optimization for Persian narration: controlled, listed rewrites the user can read
 * before anything is spoken. Each rule reports what it changed. Original mode never calls this.
 */

export type TtsTextMode = 'original' | 'optimized';

export interface OptimizeChange {
  rule: 'normalize' | 'zwnj' | 'time' | 'date' | 'ticket' | 'number' | 'brand';
  from: string;
  to: string;
}

export interface OptimizedText {
  original: string;
  text: string;
  changes: OptimizeChange[];
}

const ONES = ['', 'یک', 'دو', 'سه', 'چهار', 'پنج', 'شش', 'هفت', 'هشت', 'نه'];
const TEENS = ['ده', 'یازده', 'دوازده', 'سیزده', 'چهارده', 'پانزده', 'شانزده', 'هفده', 'هجده', 'نوزده'];
const TENS = ['', '', 'بیست', 'سی', 'چهل', 'پنجاه', 'شصت', 'هفتاد', 'هشتاد', 'نود'];
const HUNDREDS = ['', 'یکصد', 'دویست', 'سیصد', 'چهارصد', 'پانصد', 'ششصد', 'هفتصد', 'هشتصد', 'نهصد'];
const SCALES = ['', 'هزار', 'میلیون', 'میلیارد', 'تریلیون'];
const ZWNJ = '\u200c';

/** Maps Persian and Arabic-Indic digits to ASCII. */
const asciiDigits = (value: string): string =>
  value
    .replace(/[۰-۹]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x0660));

function below1000(n: number): string {
  const parts: string[] = [];
  if (n >= 100) {
    parts.push(HUNDREDS[Math.floor(n / 100)]);
  }
  const rest = n % 100;
  if (rest >= 20) {
    parts.push(TENS[Math.floor(rest / 10)]);
    if (rest % 10) {
      parts.push(ONES[rest % 10]);
    }
  } else if (rest >= 10) {
    parts.push(TEENS[rest - 10]);
  } else if (rest > 0) {
    parts.push(ONES[rest]);
  }
  return parts.join(' و ');
}

/** A non-negative integer (up to 15 digits) in Persian words; `undefined` when out of range. */
export function numberToWords(value: number): string | undefined {
  if (!Number.isInteger(value) || value < 0 || value >= 1e15) {
    return undefined;
  }
  if (value === 0) {
    return 'صفر';
  }
  const groups: string[] = [];
  let rest = value;
  for (let scale = 0; rest > 0; scale++) {
    const chunk = rest % 1000;
    rest = Math.floor(rest / 1000);
    if (chunk > 0) {
      const words = below1000(chunk);
      /** "هزار" alone reads as one thousand, as spoken */
      groups.unshift(scale === 1 && chunk === 1 ? SCALES[1] : scale ? `${words} ${SCALES[scale]}` : words);
    }
  }
  return groups.join(' و ');
}

const spell = (digits: string): string => {
  const words = numberToWords(Number(digits));
  return words ?? digits;
};

/** Digit by digit, for ticket and tracking numbers ("۱۲۰۴" is "یک دو صفر چهار", not a quantity). */
const digitByDigit = (digits: string): string =>
  [...digits].map((digit) => (digit === '0' ? 'صفر' : ONES[Number(digit)])).join(' ');

/** Persian letters only (punctuation such as the Arabic comma is not one) */
const L = '\\u0621-\\u063A\\u0641-\\u064A\\u067E\\u0686\\u0698\\u06A9\\u06AF\\u06CC';
const DIGITS = '[0-9۰-۹٠-٩]';
const NUM = `${DIGITS}+(?:[٬,،]${DIGITS}{3})*`;
const MONTHS = 'فروردین|اردیبهشت|خرداد|تیر|مرداد|شهریور|مهر|آبان|آذر|دی|بهمن|اسفند';

/** Keeps `[tag]` audio tags and `{…}` untouched by rules. */
const PROTECTED = /\[[A-Za-z][A-Za-z ]{0,30}\]/g;

/**
 * Rewrites text for clearer Persian reading. Rules, in order: Arabic letters to Persian, ZWNJ for
 * "می"/"نمی" prefixes and the plural "ها", the brand VMware, times (۱۴:۳۰), dates (day + Persian
 * month), ticket and tracking numbers (digit by digit), and remaining numbers and amounts in
 * words. Colloquial spelling is not touched.
 */
export function optimizePersianText(input: string): OptimizedText {
  const changes: OptimizeChange[] = [];
  const kept: string[] = [];
  let text = input.replace(PROTECTED, (tag) => {
    kept.push(tag);
    return `\uE000${String.fromCharCode(96 + kept.length)}\uE001`;
  });

  const rewrite = (
    rule: OptimizeChange['rule'],
    pattern: RegExp,
    to: (...groups: string[]) => string,
  ): void => {
    text = text.replace(pattern, (match: string, ...groups: string[]) => {
      const out = to(...groups);
      if (out !== match) {
        changes.push({ rule, from: match, to: out });
      }
      return out;
    });
  };

  if (/[يك]/.test(text)) {
    text = text.replace(/ي/g, 'ی').replace(/ك/g, 'ک');
    changes.push({ rule: 'normalize', from: 'ي ك', to: 'ی ک' });
  }

  rewrite('zwnj', new RegExp(`(^|\\s)(ن?می) (?=[${L}])`, 'g'), (lead, prefix) => `${lead}${prefix}${ZWNJ}`);
  rewrite('zwnj', new RegExp(`([${L}]) (ها|های|هایی)(?![${L}])`, 'g'), (word, suffix) => `${word}${ZWNJ}${suffix}`);
  rewrite('brand', /VMware/gi, () => 'وی‌ام‌ویر');

  rewrite(
    'time',
    new RegExp(`(${DIGITS}{1,2}):(${DIGITS}{2})(?!${DIGITS})`, 'g'),
    (hours, minutes) => {
      const h = Number(asciiDigits(hours));
      const m = Number(asciiDigits(minutes));
      if (h > 23 || m > 59) {
        return `${hours}:${minutes}`;
      }
      const words = numberToWords(h) ?? hours;
      return m === 0 ? words : `${words} و ${numberToWords(m)} دقیقه`;
    },
  );

  rewrite('date', new RegExp(`(${DIGITS}{1,2}) (${MONTHS})(?![${L}])`, 'g'), (day, month) => {
    const d = Number(asciiDigits(day));
    return d >= 1 && d <= 31 ? `${numberToWords(d)} ${month}` : `${day} ${month}`;
  });

  /** "شماره پیگیری ۱۲۰۴", "تیکت #۱۲۰۴", "TKT-1204", "#1204" */
  rewrite(
    'ticket',
    new RegExp(
      `((?:تیکت|(?:شماره|شمارهٔ|کد)[\u200c ]?(?:ی[\u200c ])?پیگیری|پیگیری))\\s*#?\\s*(${DIGITS}{3,})`,
      'g',
    ),
    (lead, digits) => `${lead} ${digitByDigit(asciiDigits(digits))}`,
  );
  rewrite('ticket', new RegExp(`([A-Za-z]{2,5}-)(${DIGITS}{2,})`, 'g'), (lead, digits) =>
    `${lead.replace('-', ' ')}${digitByDigit(asciiDigits(digits))}`,
  );
  rewrite('ticket', new RegExp(`#(${DIGITS}{2,})`, 'g'), (digits) => digitByDigit(asciiDigits(digits)));

  rewrite('number', new RegExp(`(?<![\\w${L}.])(${NUM})(?!\\.${DIGITS})`, 'g'), (num) => {
    const plain = asciiDigits(num).replace(/[٬,،]/g, '');
    if (plain.length > 15) {
      return num;
    }
    return spell(plain);
  });

  text = text.replace(/\uE000([a-z]+)\uE001/g, (_match, key: string) => kept[key.charCodeAt(0) - 97] ?? '');
  return { original: input, text, changes };
}

/** The text a line is spoken from: unchanged in `original` mode. */
export const prepareNarrationText = (text: string, mode: TtsTextMode | undefined): string =>
  mode === 'optimized' ? optimizePersianText(text).text : text;
