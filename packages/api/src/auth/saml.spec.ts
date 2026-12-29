import { Keyv } from 'keyv';
import express from 'express';
import request from 'supertest';
import type { SamlSubjectProfile } from './saml';
import {
  createSamlRelayBinding,
  createSamlRequestStore,
  resolveSamlSubject,
  samlProfile,
  TRANSIENT_SAML_NAME_ID_FORMAT,
} from './saml';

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

describe('samlProfile', () => {
  test.each([
    ['one@example.com', 'one@example.com', undefined],
    [['one@example.com', 'one@example.com'], 'one@example.com', undefined],
    [undefined, '', undefined],
    [' ', '', undefined],
    [[], '', undefined],
    [['', null], '', undefined],
    ['"A B"@example.com', '', ['"A B"@example.com']],
    [['a@example.com', 'b@other.example', 7], '', ['a@example.com', 'b@other.example']],
    ['login', '', []],
    [{ mail: 'a@example.com' }, '', []],
  ])('separates an unusable address from a missing one: %p', (claim, email, rejected) => {
    const profile = samlProfile({ email: claim }, {});
    expect(profile.email).toBe(email);
    expect(profile.rejected).toEqual(rejected);
  });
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

  function fixture(cache: Keyv, provider: 'saml' | 'samlAdmin' = 'saml', limit?: number) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const cookie = req.headers.cookie?.split('=', 2);
      req.cookies = cookie ? { [cookie[0]]: cookie[1] } : {};
      next();
    });

    const { start, verify } = createSamlRelayBinding(provider, () => ({
      secret: 'fixture-secret',
      secureCookie: true,
    }));
    const { accept, cacheProvider } = createSamlRequestStore(cache, provider, limit);
    app.get('/start/:id', start, async (req, res) => {
      const saved = await cacheProvider.saveAsync(req.params.id, new Date().toISOString());
      res.json({ state: (req as express.Request & { oauthState: string }).oauthState, saved });
    });
    app.post('/callback/:id', verify('/failed'), async (req, res) => {
      const id = req.params.id;
      res.json({
        saved: await cacheProvider.getAsync(id),
        accepted: await accept(profile(id, ...req.body.confirmations)),
      });
    });
    return request(app);
  }

  const cookieFrom = (response: request.Response) =>
    String(response.headers['set-cookie'][0]).split(';')[0];

  it('does not take a request ID from a different or expired confirmation', async () => {
    const app = fixture(new Keyv());
    const started = await app.get('/start/request').expect(200);
    for (const confirmations of [
      [{}, { InResponseTo: 'request' }],
      [{ InResponseTo: 'request', NotOnOrAfter: '2020-01-01T00:00:00Z' }, {}],
      [{ InResponseTo: 'elsewhere' }],
      [],
    ]) {
      const result = await app
        .post('/callback/request')
        .set('Cookie', cookieFrom(started))
        .send({ RelayState: started.body.state, confirmations })
        .expect(200);
      expect(result.body.accepted).toBe(false);
    }
  });

  it('bounds abandoned requests when using the in-memory cache', async () => {
    const store = new Map([['old', 'expired']]);
    const app = fixture(new Keyv({ store }), 'saml', 1);
    await app.get('/start/latest').expect(200);
    expect(store.size).toBe(1);
    expect(store.has('old')).toBe(false);
  });

  it('requires the initiating browser and exact RelayState, then consumes once across strategy instances', async () => {
    const cache = new Keyv({ store: new Map() });
    const web = fixture(cache);
    const replica = fixture(cache);
    const admin = fixture(cache, 'samlAdmin');
    const started = await web.get('/start/request').expect(200);
    const cookie = cookieFrom(started);
    const otherStart = await web.get('/start/other').set('Cookie', cookie).expect(200);
    const adminStart = await admin.get('/start/request').expect(200);
    expect(started.headers['set-cookie'][0]).toEqual(expect.stringContaining('SameSite=None'));
    const callback = (app: typeof web, state = started.body.state) =>
      app.post('/callback/request').send({
        RelayState: state,
        confirmations: [{ InResponseTo: 'request' }],
      });

    await callback(web).expect(302).expect('Location', '/failed');
    await callback(web).set('Cookie', cookieFrom(adminStart)).expect(302);
    await callback(admin).set('Cookie', cookie).expect(302);
    const mismatched = await callback(web, otherStart.body.state).set('Cookie', cookie).expect(200);
    expect(mismatched.body).toEqual({ saved: null, accepted: false });
    const accepted = await Promise.all([
      callback(web).set('Cookie', cookie).expect(200),
      callback(replica).set('Cookie', cookie).expect(200),
    ]);
    expect(accepted.filter((result) => result.body.accepted)).toHaveLength(1);
    const replay = await callback(replica).set('Cookie', cookie).expect(200);
    expect(replay.body).toEqual({ saved: null, accepted: false });
  });
});
