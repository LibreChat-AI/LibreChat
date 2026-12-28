import { foundRule, UNPROTECTED, withArticle } from './label';
import { READY_PATTERNS } from './detectors/catalog';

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

describe('foundRule', () => {
  it.each(READY_PATTERNS.map(({ id, label }) => [id, label]))(
    'names the built-in pattern %s by its id',
    (ruleId, label) => expect(foundRule({ ruleId, label })).toEqual({ rule: ruleId }),
  );

  it('names text that could not be protected by its id', () =>
    expect(foundRule(UNPROTECTED)).toEqual({ rule: 'private-text' }));

  it('names a custom pattern by its label, also when it has the id of a built-in one', () => {
    expect(foundRule({ ruleId: 'project', label: 'project name' })).toEqual({
      label: 'project name',
    });
    expect(foundRule({ ruleId: 'iban', label: 'account of a client' })).toEqual({
      label: 'account of a client',
    });
  });
});
