import { withArticle } from './label';

describe('withArticle', () => {
  it.each([
    'email address',
    'IBAN',
    'AWS access key ID',
    'Organization identifier',
    'unusual number',
    'unidentified number',
    'internal code',
    'online account',
    'utterance',
  ])('writes an before %s', (label) => expect(withArticle(label)).toBe(`an ${label}`));

  it.each([
    'phone number',
    'sk- prefix token',
    'US Social Security number',
    'UK postcode',
    'EU VAT number',
    'euro amount',
    'user ID',
    'used voucher',
    'USA phone number',
    'usage key',
    'utility account number',
    'unique ID',
    'union number',
    'URL',
    'uuid',
    'one-time code',
  ])('writes a before %s', (label) => expect(withArticle(label)).toBe(`a ${label}`));
});
