import { FILTER_PII_READY_PATTERNS, FILTER_PII_STARTER_PATTERNS } from 'librechat-data-provider';
import type { FilterPiiReadyPattern } from 'librechat-data-provider';
import type { TextContentFragment } from '../types';
import { createPatternContentInspector } from './pattern';
import { createPiiTextTransformer } from '../transform';
import { READY_PATTERNS } from './catalog';

const finders = new Map(READY_PATTERNS.map((pattern) => [pattern.id, pattern]));

function find(id: FilterPiiReadyPattern, text: string): string[] {
  const pattern = finders.get(id);
  if (pattern == null) throw new Error(`No pattern ${id}`);
  return [...pattern.find(text)].map(([start, end]) => text.slice(start, end));
}

function fragment(text: string): TextContentFragment {
  return {
    id: 'message.text',
    text,
    path: '/message/text',
    source: 'message',
    field: 'text',
    format: 'plain',
    provenance: 'user',
    treatment: 'replaceable',
  };
}

/** Put together here, so that no scanner takes them for real ones. */
const AWS_KEY = ['AKIA', 'IOSFODNN7', 'EXAMPLE'].join('');
const keyLine = (edge: 'BEGIN' | 'END', kind = '') => `-----${edge} ${kind}PRIVATE KEY-----`;
const PRIVATE_KEY = `${keyLine('BEGIN', 'RSA ')}\nbWFkZSB1cA==\n${keyLine('END', 'RSA ')}`;

/** Published test numbers, reserved names and made-up values. */
const FOUND: Record<FilterPiiReadyPattern, readonly (readonly [text: string, found: string])[]> = {
  email_address: [
    ['Jane <jane+tag@mail.example.co.uk>', 'jane+tag@mail.example.co.uk'],
    ['mailto:x_y@sub.example.de?subject=a', 'x_y@sub.example.de'],
    ['Write to ada@example.org.', 'ada@example.org'],
    ['"o\'neil@example.ie"', "o'neil@example.ie"],
    ['E-Mail:max.müller@example.de,', 'max.müller@example.de'],
    ['info@bücher.example', 'info@bücher.example'],
    ['ada@example.rs', 'ada@example.rs'],
    ['ada@example.sh', 'ada@example.sh'],
    ['GET /users/ada@example.org/orders', 'ada@example.org'],
    ['?mail=ada@example.org&x=1', 'ada@example.org'],
    ['请发邮件给alice@example.com谢谢', 'alice@example.com'],
    [
      'alice@example.com请尽快处理这份合同并在今天下午五点之前回复我是否同意谢谢',
      'alice@example.com',
    ],
    [`${'请'.repeat(70)}alice@example.com`, 'alice@example.com'],
    [
      'ユーザーalice@example.comこの重要な契約書と請求書を至急プロジェクト担当へ送付して確認願います',
      'alice@example.com',
    ],
    ['กรุณาติดต่อได้ที่alice@example.comขอบคุณ', 'alice@example.com'],
    ['이메일은alice@example.com으로 보내주세요', 'alice@example.com'],
    ['联系人123456@qq.com请查收', '123456@qq.com'],
    ['Пишите на иван@почта.рф пожалуйста', 'иван@почта.рф'],
    ['张伟@example.com', '张伟@example.com'],
    ['info@例え.jp', 'info@例え.jp'],
    ['用户@例子.公司谢谢', '用户@例子.公司'],
    ['иванpetrov@example.com', 'иванpetrov@example.com'],
    ['user@примерshop.com', 'user@примерshop.com'],
    ['user١@example.com', 'user١@example.com'],
    ['user@例えshop.com', 'user@例えshop.com'],
    ['user@mail.例えshop.com', 'user@mail.例えshop.com'],
    ['user@shop例え.com', 'user@shop例え.com'],
    ['<张伟.a@example.com>', '张伟.a@example.com'],
    ['a张伟@example.com', 'a张伟@example.com'],
    ['请发给alice@example.com然后访问docs.io谢谢', 'alice@example.com'],
    ['user@メール.jp', 'user@メール.jp'],
    ['メール@example.com', 'メール@example.com'],
    ['お問い合わせはcontact@nic.アマゾンまでお願いします', 'contact@nic.アマゾン'],
    ['ユーザー@例え.書籍', 'ユーザー@例え.書籍'],
    ['oʼconnor@example.com', 'oʼconnor@example.com'],
    ['user@グーグル.jp'.normalize('NFD'), 'user@グーグル.jp'.normalize('NFD')],
    ['user@𠮷野家.jp', 'user@𠮷野家.jp'],
    ['user@nic.한국'.normalize('NFD'), 'user@nic.한국'.normalize('NFD')],
    ['user²@example.com', 'user²@example.com'],
    ['userⅫ@example.com', 'userⅫ@example.com'],
    ['²user@example.com', '²user@example.com'],
    [`user@${'𠮷'.repeat(33)}.jp`, `user@${'𠮷'.repeat(33)}.jp`],
  ],
  phone_international: [
    ['tel:+4917012345678', '+4917012345678'],
    ['+49 (0)170 1234567', '+49 (0)170 1234567'],
    ['+49 30 / 1234567', '+49 30 / 1234567'],
    ['+44 20 7946 0958.', '+44 20 7946 0958'],
    ['+33 1 23 45 67 89', '+33 1 23 45 67 89'],
    ['(+34) 612 345 678', '+34) 612 345 678'],
    ['+1 (212) 555-0123', '+1 (212) 555-0123'],
    ['+12125550123', '+12125550123'],
    ['+81-3-1234-5678', '+81-3-1234-5678'],
    ['+972 50-123-4567', '+972 50-123-4567'],
    ['+7 912 345-67-89', '+7 912 345-67-89'],
    ['Call +49 170 1234567, please', '+49 170 1234567'],
    ['phone=+4917012345678&x=1', '+4917012345678'],
    ['https://wa.example/+4917012345678', '+4917012345678'],
    ['+1 212 555 0123 123', '+1 212 555 0123'],
    ['+1 212 555 0123 2026 14', '+1 212 555 0123'],
    ['+12125550123x123', '+12125550123'],
    ['Ada,+4917012345678,42', '+4917012345678'],
  ],
  phone_north_america: [
    ['Call (212) 555-0123.', '(212) 555-0123'],
    ['212-555-0123', '212-555-0123'],
    ['212.555.0123', '212.555.0123'],
    ['1-800-555-0199', '1-800-555-0199'],
    ['1 (212) 555-0123', '1 (212) 555-0123'],
    ['(212) 555 0123', '(212) 555 0123'],
    ['212-555-0123 123', '212-555-0123'],
    ['212-555-0123x123', '212-555-0123'],
    ['Ada,212-555-0123,42', '212-555-0123'],
    ['phone=212-555-0123', '212-555-0123'],
    ['Room 5 212-555-0123, ask for Ada', '212-555-0123'],
  ],
  payment_card: [
    ['card=4242424242424242,', '4242424242424242'],
    ['Visa: 4111 1111 1111 1111.', '4111 1111 1111 1111'],
    ['4111-1111-1111-1111', '4111-1111-1111-1111'],
    ['5555555555554444', '5555555555554444'],
    ['2223003122003222', '2223003122003222'],
    ['3782 822463 10005', '3782 822463 10005'],
    ['6011111111111117', '6011111111111117'],
    ['3530111333300000', '3530111333300000'],
    ['30569309025904', '30569309025904'],
    ['4111 1111 1111 1111 12/28 123', '4111 1111 1111 1111'],
    ['4111 1111 1111 1111 1228 123', '4111 1111 1111 1111'],
    ['4111111111111111 12/28 123', '4111111111111111'],
    ['4111111111111111 123', '4111111111111111'],
  ],
  iban: [
    ['DE89370400440532013000', 'DE89370400440532013000'],
    ['GB82 WEST 1234 5698 7654 32', 'GB82 WEST 1234 5698 7654 32'],
    ['IBAN:ES9121000418450200051332.', 'ES9121000418450200051332'],
    ['BE68 5390 0754 7034 BIC', 'BE68 5390 0754 7034'],
    ['MT84MALT011000012345MTLCAST001S', 'MT84MALT011000012345MTLCAST001S'],
  ],
  us_ssn: [
    ['SSN: 219-09-9999.', '219-09-9999'],
    ['(078-05-1120)', '078-05-1120'],
    ['ssn=219-09-9999', '219-09-9999'],
  ],
  private_key: [
    [`key: ${PRIVATE_KEY} end`, PRIVATE_KEY],
    [`${keyLine('BEGIN')}\nbWFkZSB1cA`, `${keyLine('BEGIN')}\nbWFkZSB1cA`],
  ],
  aws_access_key: [[`id=${AWS_KEY}`, AWS_KEY]],
  github_token: [
    [`token ghp_${'a1B2'.repeat(9)}`, `ghp_${'a1B2'.repeat(9)}`],
    [`token ghs_${'a1B2'.repeat(9)}.`, `ghs_${'a1B2'.repeat(9)}`],
    [
      `ghs_1234_eyJ${'a'.repeat(20)}.eyJ${'b'.repeat(20)}.${'c-_'.repeat(9)}.`,
      `ghs_1234_eyJ${'a'.repeat(20)}.eyJ${'b'.repeat(20)}.${'c-_'.repeat(9)}`,
    ],
    [`github_pat_${'a1B2_'.repeat(13)}`, `github_pat_${'a1B2_'.repeat(13)}`],
  ],
  slack_token: ['xoxb', 'xoxp', 'xoxe', 'xapp', 'xwfp', 'xoxe.xoxp', 'xoxe.xapp'].map((prefix) => [
    `token=${prefix}-1-${'0'.repeat(12)}-made-up`,
    `${prefix}-1-${'0'.repeat(12)}-made-up`,
  ]),
  json_web_token: [
    [
      `Cookie: jwt=eyJ${'a'.repeat(20)}.eyJ${'b'.repeat(20)}.${'c'.repeat(43)};`,
      `eyJ${'a'.repeat(20)}.eyJ${'b'.repeat(20)}.${'c'.repeat(43)}`,
    ],
  ],
};

const NOT_FOUND: Record<FilterPiiReadyPattern, readonly string[]> = {
  email_address: [
    'git@github.com:owner/repo.git',
    'https://user:password@example.com/x',
    'https://user:密码abc@example.com/x',
    'https://user@example.com/x',
    'ssh://git@example.com/x',
    'icon@2x.png',
    'icon@2x.png请查看',
    'react@18.2.0-rc.beta',
    '@scope/pkg@1.2.3',
    'https://unpkg.com/three@latest.min',
    'user@localhost',
    'a@b',
    'user@host.请注意替换',
    `${'a'.repeat(65)}@example.com`,
    `alice@example.${'a'.repeat(25)}`,
  ],
  phone_international: [
    '2026-01-01T00:00:00+02:00',
    '@@ -1234567890,8 +1234567890,9 @@',
    '1e+1234567890',
    '+100000 points',
    '+1 000 000 0000',
    'UTC+01:00',
  ],
  phone_north_america: [
    '123-456-7890',
    '212-555-01234',
    '212-555.0123',
    '212-911-0123',
    'ORD-212-555-0123',
    'ISBN 978-3-16-148410-0',
    '192.168.100.1234',
    '550e8400-e29b-41d4-a716-446655440000',
  ],
  payment_card: [
    '4111111111111112',
    '1234567890123456',
    '1700000000000000',
    '/orders/4111111111111111',
    'id_4111111111111111',
    '41111111111111111',
    '0.4111111111111111',
    '4111 1111-1111 1111',
    '4111 1111 1111 1111 2222',
  ],
  iban: ['DE89370400440532013001', 'DE12345678901234567890', 'AB12 CDEF 1234 5678 9012'],
  us_ssn: [
    '000-12-3456',
    '666-12-3456',
    '900-12-3456',
    '123-00-4567',
    '123-45-0000',
    '1123-45-6789',
  ],
  private_key: ['-----BEGIN PUBLIC KEY-----', '-----BEGIN CERTIFICATE-----'],
  aws_access_key: [`${AWS_KEY}S`, AWS_KEY.toLowerCase()],
  github_token: ['ghp_short', 'my_ghp_function'],
  slack_token: ['xoxb-', 'foxxoxb-123456789012'],
  json_web_token: ['eyJhbGciOiJub25lIn0', 'a.eyJhbGciOiJub25lIn0.b'],
};

describe('ready-made patterns', () => {
  it('has every name of the public schema, in its order', () => {
    expect(READY_PATTERNS.map(({ id }) => id)).toEqual(FILTER_PII_READY_PATTERNS);
  });

  describe.each(FILTER_PII_READY_PATTERNS)('%s', (id) => {
    it.each(FOUND[id])('finds in %j exactly %j', (text, found) => {
      expect(find(id, text)).toEqual([found]);
    });

    it.each(NOT_FOUND[id])('finds nothing in %j', (text) => {
      expect(find(id, text)).toEqual([]);
    });
  });

  /** A number of the right shape, by itself found, that is only a part of something longer. */
  it.each([
    ['payment_card', '4111111111111111'],
    ['payment_card', '4111-1111-1111-1111'],
    ['phone_north_america', '212-555-0123'],
    ['us_ssn', '219-09-9999'],
    ['iban', 'DE89370400440532013000'],
  ] as const)('%s finds %s only where it stands alone', (id, value) => {
    expect(find(id, `a ${value} b`)).toEqual([value]);
    const parts = {
      'more digits before': `7${value}`,
      'more digits after': `${value}7`,
      'letters before': `ab${value}`,
      'letters after': `${value}ab`,
      'an identifier': `order_${value}_x`,
      'a longer group': `ab12-${value}-34cd`,
      'an id in a URL': `https://example.org/orders/${value}/items`,
    };
    for (const [name, text] of Object.entries(parts)) {
      expect([name, ...find(id, text)]).toEqual([name]);
    }
  });

  it.each([
    '41111111-1111-1111-1111-111111111111',
    '21255501-2309-4999-8111-111111111111',
    'a2125550-1234-4111-9111-4111111111111111',
    '0.4111111111111111',
    '3.4111111111111111e10',
    '4111111111111111.5',
    '1212.5550123',
  ])('finds nothing in the UUID or decimal number %s', (text) => {
    expect(FILTER_PII_READY_PATTERNS.flatMap((id) => find(id, text))).toEqual([]);
  });

  it('finds every occurrence', () => {
    expect(find('email_address', 'a@example.org, b@example.org')).toEqual([
      'a@example.org',
      'b@example.org',
    ]);
  });

  it('stays within a generous time limit on long spaceless texts, many @ signs and near misses', () => {
    const email = finders.get('email_address');
    if (email == null) throw new Error('No pattern email_address');
    const inputs = [
      '请尽快处理这份合同并在今天下午五点之前回复'.repeat(10_000),
      '请@处理@合同@回复@'.repeat(20_000),
      '请发给alice@example谢谢回复'.repeat(10_000),
      'icon@2x.png请查看'.repeat(15_000),
      '请尽快处理这份合同alice@example.com谢谢回复'.repeat(5_000),
    ];
    const start = performance.now();
    let count = 0;
    for (const input of inputs) {
      for (const _span of email.find(input)) count++;
    }
    const elapsed = performance.now() - start;
    expect(count).toBe(5_000);
    expect(elapsed).toBeLessThan(2_000);
  });

  it.each([
    ['digits', '4'],
    ['digit groups', '4111 '],
    ['plus and digits', '+4 9 1 (2) '],
    ['at signs', 'a@'],
    ['dotted names', '@a.a.a.a.a.a.a.a.a'],
    ['letters', 'a'],
    ['country codes', 'DE89 '],
    ['token starts', 'xoxb-eyJaaaaaaaaaaa.'],
    ['app token starts', 'ghs_a.xoxe.'],
    ['phone groups', '+1 2 3 4 5 6 7 8 9 '],
    ['key starts', keyLine('BEGIN', 'RSA ').slice(0, -5)],
    ['open keys', keyLine('BEGIN')],
  ])('takes time in proportion to a long text of %s', (_name, part) => {
    const time = (length: number): number => {
      const text = part.repeat(Math.ceil(length / part.length));
      const runs = Array.from({ length: 5 }, () => {
        const start = performance.now();
        for (const { find: search } of READY_PATTERNS) for (const _span of search(text));
        return performance.now() - start;
      });
      return Math.min(...runs);
    };
    /* 16 times the text: about 16 times the time, where a quadratic search takes 256 times. */
    expect(time(1_600_000)).toBeLessThan(Math.max(time(100_000), 1) * 64);
  });
});

describe('selection of ready-made patterns', () => {
  const text = 'ada@example.org paid with 4242424242424242';
  const rules = (config: Parameters<typeof createPatternContentInspector>[0], input = text) =>
    [true, false].map((linearTime) =>
      createPatternContentInspector({ ...config }, { linearTime })
        .inspectAll(fragment(input))
        .map(({ ruleId }) => ruleId),
    );

  it('leaves them off when the list is omitted, empty or names others', () => {
    for (const starterPatterns of [undefined, [], [...FILTER_PII_STARTER_PATTERNS]]) {
      expect(rules({ starterPatterns })).toEqual([[], []]);
    }
  });

  it('runs those that are named, next to starter and custom patterns', () => {
    const found = rules(
      {
        starterPatterns: ['payment_card', 'sk_prefix'],
        customPatterns: [{ id: 'paid', label: 'paid', regex: 'paid' }],
      },
      `${text} and sk-made-up`,
    );
    expect(found).toEqual([
      ['payment_card', 'sk_prefix', 'paid'],
      ['payment_card', 'sk_prefix', 'paid'],
    ]);
  });

  it('gives a value one number, and leaves out a marker that the text already had', () => {
    const session = createPiiTextTransformer({
      action: 'redact',
      starterPatterns: ['payment_card'],
    }).createSession();
    const input =
      'My [PAYMENT_CARD_1] is 4242424242424242, not 4111111111111111 but 4242424242424242';
    expect(session.transform(fragment(input)).content).toBe(
      'My [PAYMENT_CARD_1] is [PAYMENT_CARD_2], not [PAYMENT_CARD_3] but [PAYMENT_CARD_2]',
    );
  });

  it('replaces only the email address when words in spaceless scripts touch it', () => {
    const redact = (input: string) =>
      createPiiTextTransformer({
        action: 'redact',
        starterPatterns: ['email_address'],
      })
        .createSession()
        .transform(fragment(input)).content;

    expect(redact('请发邮件给alice@example.com谢谢')).toBe('请发邮件给[EMAIL_1]谢谢');
    expect(redact('メールはalice@example.comまで送ってください')).toBe(
      'メールは[EMAIL_1]まで送ってください',
    );
    expect(redact('กรุณาติดต่อได้ที่alice@example.comขอบคุณ')).toBe(
      'กรุณาติดต่อได้ที่[EMAIL_1]ขอบคุณ',
    );
  });

  it('replaces each kind with its own marker', () => {
    const session = createPiiTextTransformer({
      action: 'redact',
      starterPatterns: [...FILTER_PII_READY_PATTERNS],
    }).createSession();
    const input =
      'ada@example.org, (212) 555-0123, 4242 4242 4242 4242, DE89370400440532013000, ' +
      `219-09-9999, ${AWS_KEY}, ada@example.org`;
    expect(session.transform(fragment(input)).content).toBe(
      '[EMAIL_1], [PHONE_1], [PAYMENT_CARD_1], [BANK_ACCOUNT_1], ' +
        '[GOVERNMENT_ID_1], [CREDENTIAL_1], [EMAIL_1]',
    );
    expect(() => session.transform(fragment('[PAYMENT_CARD_1]'))).toThrow();
  });
});
