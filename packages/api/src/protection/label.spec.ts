import { withArticle } from './label';

describe('withArticle', () => {
  it.each(['email address', 'IBAN', 'AWS access key ID', 'Organization identifier'])(
    'writes an before %s',
    (label) => expect(withArticle(label)).toBe(`an ${label}`),
  );

  it.each(['phone number', 'sk- prefix token', 'US Social Security number', 'unique id'])(
    'writes a before %s',
    (label) => expect(withArticle(label)).toBe(`a ${label}`),
  );
});
