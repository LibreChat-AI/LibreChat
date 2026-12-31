const mockCreateHandler = jest.fn((redirectUri) => ({ redirectUri }));
jest.mock('~/server/services/ExternalSignIn', () => ({ createHandler: mockCreateHandler }));

const { createOAuthHandler } = require('./oauth');

describe('createOAuthHandler', () => {
  const { DOMAIN_CLIENT } = process.env;

  afterEach(() => {
    if (DOMAIN_CLIENT === undefined) delete process.env.DOMAIN_CLIENT;
    else process.env.DOMAIN_CLIENT = DOMAIN_CLIENT;
  });

  it('returns to the application, or to the address it is given', () => {
    process.env.DOMAIN_CLIENT = 'http://localhost:3080';
    expect(createOAuthHandler()).toEqual({ redirectUri: 'http://localhost:3080' });
    expect(createOAuthHandler('http://admin.example.com/auth/openid/callback')).toEqual({
      redirectUri: 'http://admin.example.com/auth/openid/callback',
    });
  });
});
