import { Keyv } from 'keyv';
import type { SamlSubjectProfile } from './saml';
import { createSamlRequestStore, resolveSamlSubject, TRANSIENT_SAML_NAME_ID_FORMAT } from './saml';

describe('resolveSamlSubject', () => {
  test.each<SamlSubjectProfile | null | undefined>([
    undefined,
    null,
    {},
    { nameID: '' },
    { nameID: '   ' },
  ])('rejects a missing or blank NameID: %p', (profile) => {
    expect(resolveSamlSubject(profile)).toEqual({ error: 'missing_name_id' });
  });

  test('rejects a transient NameID', () => {
    expect(
      resolveSamlSubject({ nameID: 'temporary-id', nameIDFormat: TRANSIENT_SAML_NAME_ID_FORMAT }),
    ).toEqual({ error: 'transient_name_id' });
  });

  test('preserves an opaque NameID exactly', () => {
    expect(resolveSamlSubject({ nameID: ' opaque-id ' })).toEqual({ nameID: ' opaque-id ' });
  });

  test('accepts the configured IdP issuer', () => {
    expect(
      resolveSamlSubject(
        { nameID: 'persistent-id', issuer: 'https://idp.example.com' },
        'https://idp.example.com',
      ),
    ).toEqual({ nameID: 'persistent-id' });
  });

  test.each([undefined, '', 'https://other-idp.example.com'])(
    'rejects a missing or different IdP issuer: %p',
    (issuer) => {
      expect(
        resolveSamlSubject({ nameID: 'persistent-id', issuer }, 'https://idp.example.com'),
      ).toEqual({ error: 'issuer_mismatch' });
    },
  );
});

describe('SAML request correlation', () => {
  function profile(
    id: string,
    ...confirmations: { InResponseTo?: string; NotOnOrAfter?: string }[]
  ) {
    return {
      inResponseTo: id,
      getAssertion: () => ({
        Assertion: {
          Subject: [
            {
              SubjectConfirmation: confirmations.map(($) => ({
                SubjectConfirmationData: [{ $ }],
              })),
            },
          ],
        },
      }),
    };
  }

  it('does not take a request ID from a different or expired confirmation', async () => {
    const requests = createSamlRequestStore(new Keyv({ store: new Map() }), 'saml');
    await requests.cacheProvider.saveAsync('request', new Date().toISOString());
    expect(await requests.accept(profile('request', {}, { InResponseTo: 'request' }))).toBe(false);
    expect(
      await requests.accept(
        profile('request', { InResponseTo: 'request', NotOnOrAfter: '2020-01-01T00:00:00Z' }, {}),
      ),
    ).toBe(false);
  });

  it('bounds abandoned requests when using the in-memory cache', async () => {
    const store = new Map(Array.from({ length: 10_000 }, (_, i) => [String(i), 'expired']));
    const requests = createSamlRequestStore(new Keyv({ store }), 'saml');
    const value = new Date().toISOString();
    await requests.cacheProvider.saveAsync('latest', value);
    expect(store.size).toBe(10_000);
    expect(store.has('0')).toBe(false);
    expect(await requests.cacheProvider.getAsync('latest')).toBe(value);
  });

  it('requires the signed request ID and consumes it once across strategy instances', async () => {
    const cache = new Keyv({ store: new Map() });
    const web = createSamlRequestStore(cache, 'saml');
    const replica = createSamlRequestStore(cache, 'saml');
    const admin = createSamlRequestStore(cache, 'samlAdmin');
    await web.cacheProvider.saveAsync('request', new Date().toISOString());
    expect(await admin.accept(profile('request', { InResponseTo: 'request' }))).toBe(false);
    expect(await web.accept(profile('request', { InResponseTo: 'elsewhere' }))).toBe(false);
    expect(await web.accept(profile('request'))).toBe(false);
    const accepted = await Promise.all([
      web.accept(profile('request', { InResponseTo: 'request' })),
      replica.accept(profile('request', { InResponseTo: 'request' })),
    ]);
    expect(accepted.filter(Boolean)).toHaveLength(1);
    expect(await web.cacheProvider.getAsync('request')).toBeNull();
  });
});
