import {
  connectionProviders,
  connectionNameSchema,
  webhookSecretBytes,
  webhookSecretSchema,
  WEBHOOK_SECRETS_MAX,
} from './connections';

const key = (bytes: number, fill = 1) => `whsec_${Buffer.alloc(bytes, fill).toString('base64')}`;

describe('connection providers', () => {
  it('keeps the stored values it shipped with, and adds Linear and the webhook source', () => {
    expect(connectionProviders).toEqual(['github', 'linear', 'webhook']);
    expect(WEBHOOK_SECRETS_MAX).toBe(2);
  });
});

describe('a webhook source name', () => {
  it('is trimmed and bounded', () => {
    expect(connectionNameSchema.parse('  Alerts  ')).toBe('Alerts');
    expect(connectionNameSchema.safeParse('n'.repeat(64)).success).toBe(true);
    expect(connectionNameSchema.safeParse('n'.repeat(65)).success).toBe(false);
    expect(connectionNameSchema.safeParse('   ').success).toBe(false);
    expect(connectionNameSchema.safeParse(7).success).toBe(false);
  });
});

describe('a webhook secret', () => {
  it("counts the bytes of the reference libraries' example secret", () => {
    expect(webhookSecretBytes('whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw')).toBe(24);
  });

  it('agrees with a byte-exact decoder for every length and padding', () => {
    for (let bytes = 1; bytes <= 70; bytes += 1) {
      expect(webhookSecretBytes(key(bytes, 0xa5))).toBe(bytes);
      expect(webhookSecretBytes(key(bytes, 0xff))).toBe(bytes);
    }
    expect(webhookSecretBytes('whsec_')).toBe(0);
  });

  it.each([
    ['no prefix', 'MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'],
    ['another prefix', 'whsk_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'],
    ['the prefix in capitals', 'WHSEC_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'],
    ['padding left off', key(25).replace(/=+$/, '')],
    ['URL-safe characters', `whsec_${Buffer.alloc(32, 0xfb).toString('base64url')}`],
    ['a space in it', 'whsec_MfKQ9r8GKYqrTwjU PD8ILPZIo2LaLaSw'],
    ['a line break after it', 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw\n'],
    ['padding in the middle', 'whsec_MfKQ==8GKYqrTwjUPD8ILPZIo2LaLaSw'],
    ['too much padding', 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaL==='],
  ])('is not one with %s', (_, secret) => {
    expect(webhookSecretBytes(secret)).toBeNull();
    expect(webhookSecretSchema.safeParse(secret).success).toBe(false);
  });

  it('has one spelling: unused bits before the padding are zero', () => {
    // One byte is two characters and `==`; the second character carries four unused bits.
    expect(webhookSecretBytes('whsec_AQ==')).toBe(1);
    expect(webhookSecretBytes('whsec_AR==')).toBeNull();
    // Two bytes are three characters and `=`; the third carries two unused bits.
    expect(webhookSecretBytes('whsec_AAE=')).toBe(2);
    expect(webhookSecretBytes('whsec_AAF=')).toBeNull();
    // Whatever a lenient decoder would accept, only the text it writes back out is a secret.
    for (const text of ['AR==', 'AAF=', 'AB==', 'AAB=']) {
      const lenient = Buffer.from(text, 'base64').toString('base64');
      expect(lenient).not.toBe(text);
      expect(webhookSecretBytes(`whsec_${lenient}`)).not.toBeNull();
    }
  });

  it('holds a key of 24 to 64 bytes', () => {
    expect(webhookSecretSchema.safeParse(key(23)).success).toBe(false);
    expect(webhookSecretSchema.parse(key(24))).toBe(key(24));
    expect(webhookSecretSchema.parse(key(32))).toBe(key(32));
    expect(webhookSecretSchema.parse(key(64))).toBe(key(64));
    expect(webhookSecretSchema.safeParse(key(65)).success).toBe(false);
    expect(webhookSecretSchema.safeParse(undefined).success).toBe(false);
  });

  it('is never re-spelled: one with space around it is refused, not trimmed', () => {
    expect(webhookSecretSchema.safeParse(` ${key(32)}`).success).toBe(false);
    expect(webhookSecretSchema.safeParse(`${key(32)} `).success).toBe(false);
  });
});
