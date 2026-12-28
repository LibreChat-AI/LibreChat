import { FILTER_PII_READY_PATTERNS } from 'librechat-data-provider';
import type { FilterPiiReadyPattern } from 'librechat-data-provider';
import type { TextSpan } from './catalog';
import { READY_PATTERNS, SEARCH_WINDOW } from './catalog';

const patternById = new Map(READY_PATTERNS.map((pattern) => [pattern.id, pattern]));

function spans(id: FilterPiiReadyPattern, text: string): TextSpan[] {
  return [...(patternById.get(id)?.find(text) ?? [])];
}

const keyLine = (edge: 'BEGIN' | 'END', kind = '') => `-----${edge} ${kind}PRIVATE KEY-----`;
const longKind = 'ABCDEFGHIJKL '.repeat(3);

/** An ordinary match of each pattern, and the longest one it allows. */
const MATCHES: Record<FilterPiiReadyPattern, readonly string[]> = {
  email_address: [
    'ada@example.org',
    `${'a'.repeat(64)}@${`${'b'.repeat(56)}.`.repeat(4)}${'c'.repeat(24)}`,
  ],
  phone_international: [
    '+49 170 1234567',
    '+4 / 9 / 1 / 7 / 0 / 1 / 2 / 3 / 4 / 5 / 6 / 7 / 8 / 9',
  ],
  phone_north_america: ['212-555-0123', '1 (212) 555-0123'],
  payment_card: ['4111111111111111', '4111 1111 1111 1111'],
  iban: ['DE89370400440532013000', 'MT84 MALT 0110 0001 2345 MTLC AST0 01S'],
  us_ssn: ['219-09-9999'],
  private_key: [
    `${keyLine('BEGIN')}\nbWFkZSB1cA==\n${keyLine('END')}`,
    `${keyLine('BEGIN', longKind)}\nbWFkZSB1cA==\n${keyLine('END', longKind)}`,
  ],
  aws_access_key: [['AKIA', 'IOSFODNN7', 'EXAMPLE'].join('')],
  github_token: [`ghp_${'a1B2'.repeat(9)}`, `ghs_${'a'.repeat(8_001)}`],
  slack_token: [`xoxb-${'0'.repeat(12)}`, `xoxe.xoxb-${'0'.repeat(500)}`],
  json_web_token: [
    `eyJ${'a'.repeat(20)}.eyJ${'b'.repeat(20)}.${'c'.repeat(43)}`,
    `eyJ${'a'.repeat(2_000)}.eyJ${'b'.repeat(8_000)}.${'c'.repeat(1_400)}`,
  ],
};

/** Not a match because of what stands right before or after a value of the right shape. */
const NO_MATCHES: readonly (readonly [FilterPiiReadyPattern, string])[] = [
  ['email_address', 'https://user@example.org/x'],
  ['email_address', 'git@github.com:owner'],
  ['phone_international', 'a+4917012345678'],
  ['phone_international', '+4917012345678_9'],
  ['phone_north_america', 'x.212-555-0123'],
  ['phone_north_america', '212-555-0123-9'],
  ['payment_card', 'x.4111111111111111'],
  ['payment_card', '4111111111111111.5'],
  ['payment_card', '4111 1111 1111 1111 2222'],
  ['iban', '-DE89370400440532013000'],
  ['iban', 'DE89370400440532013000X'],
  ['us_ssn', '1219-09-9999'],
  ['us_ssn', '219-09-9999-1'],
  ['aws_access_key', `${MATCHES.aws_access_key[0]}7`],
  ['slack_token', `a${MATCHES.slack_token[0]}`],
  ['json_web_token', `a.${MATCHES.json_web_token[0]}`],
];

const cases = FILTER_PII_READY_PATTERNS.flatMap((id) =>
  MATCHES[id].map((value) => [id, value.length, value] as const),
);

/** Repeatable, so that a failure can be looked at again. */
function mix(seed: number, length: number): string {
  const parts = [
    ...Object.values(MATCHES).flatMap((values) => values.filter((value) => value.length < 120)),
    ...['4111', '1111 ', '4111111', '212', '-', '.', '@', '+', ' ', '\n', '/', ':', '(', ')', 'a'],
    ...['DE89 ', 'eyJ', 'xoxe.', 'ghs_', 'example.org', 'https://', '555-0123', '12/28', '_', ','],
    ...['+1 ', keyLine('BEGIN'), keyLine('END', 'RSA ')],
  ];
  let state = seed;
  let text = '';
  while (text.length < length) {
    state = (state * 48_271) % 2_147_483_647;
    text += parts[state % parts.length];
  }
  return text;
}

describe('search through a long text in windows', () => {
  it.each(cases)('%s: finds one of %i characters at every position around a border', (id, _, v) => {
    const missed: number[] = [];
    for (let start = SEARCH_WINDOW - v.length - 3; start <= SEARCH_WINDOW + 3; start++) {
      const found = spans(id, `${' '.repeat(start)}${v} `);
      if (found.length !== 1 || found[0][0] !== start || found[0][1] !== start + v.length) {
        missed.push(start);
      }
    }
    expect(missed).toEqual([]);
  });

  it.each(NO_MATCHES)('%s: finds nothing in %s at any position around a border', (id, value) => {
    const wrong: number[] = [];
    for (let start = SEARCH_WINDOW - value.length - 3; start <= SEARCH_WINDOW + 3; start++) {
      if (spans(id, `${' '.repeat(start)}${value} `).length > 0) wrong.push(start);
    }
    expect(wrong).toEqual([]);
  });

  /* The mix fits into one window: by itself it is searched as a whole, moved it is cut. */
  it.each(FILTER_PII_READY_PATTERNS)('%s: finds the same wherever the border falls', (id) => {
    let total = 0;
    for (let seed = 1; seed <= 12; seed++) {
      const text = `\n${mix(seed, 3_000)}`;
      const whole = spans(id, text);
      total += whole.length;
      for (
        let before = SEARCH_WINDOW - text.length - 5;
        before <= SEARCH_WINDOW + 5;
        before += 23
      ) {
        const moved = spans(id, ' '.repeat(before) + text);
        expect(moved.map(([start, end]) => [start - before, end - before])).toEqual(whole);
      }
    }
    expect(total).toBeGreaterThan(0);
  });

  it('finds a private key whose last line is several windows further on', () => {
    const key = `${keyLine('BEGIN')}\n${'YWJj'.repeat(SEARCH_WINDOW)}\n${keyLine('END')}`;
    expect(spans('private_key', `a ${key} b ${key}`)).toEqual([
      [2, 2 + key.length],
      [5 + key.length, 5 + 2 * key.length],
    ]);
  });

  it.each(FILTER_PII_READY_PATTERNS)('%s: offers a pause after each window', (id) => {
    const search = patternById.get(id)?.search('a@ '.repeat(SEARCH_WINDOW)) ?? [];
    const pauses = [...search].filter((span) => span == null).length;
    expect(pauses).toBeGreaterThanOrEqual(2);
  });
});
