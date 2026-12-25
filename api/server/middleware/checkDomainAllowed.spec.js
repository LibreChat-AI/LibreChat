jest.mock('@librechat/data-schemas', () => ({ logger: { error: jest.fn() } }));
jest.mock('@librechat/api', () => ({
  getAppConfigOptionsFromUser: jest.fn(),
  isEmailDomainAllowed: jest.fn(() => false),
  redirectToAuthFailure: (res, { clientDomain, authFailedError }) =>
    res.redirect(`${clientDomain}/login?redirect=false&error=${authFailedError}`),
}));
jest.mock('~/server/services/Config', () => ({ getAppConfig: jest.fn() }));

const { ErrorTypes } = require('librechat-data-provider');
const { getAppConfig } = require('~/server/services/Config');
const checkDomainAllowed = require('./checkDomainAllowed');

describe('checkDomainAllowed', () => {
  const clientDomain = 'https://example.com/chat';
  const failure = `${clientDomain}/login?redirect=false&error=${ErrorTypes.AUTH_FAILED}`;
  const original = process.env.DOMAIN_CLIENT;
  const req = { user: { email: 'user@blocked.test' } };

  beforeAll(() => {
    process.env.DOMAIN_CLIENT = clientDomain;
  });

  afterAll(() => {
    if (original === undefined) {
      delete process.env.DOMAIN_CLIENT;
    } else {
      process.env.DOMAIN_CLIENT = original;
    }
  });

  it.each([
    ['refuses the domain', () => getAppConfig.mockResolvedValue({})],
    ['cannot check the domain', () => getAppConfig.mockRejectedValue(new Error('unavailable'))],
  ])('sends a sign-in it %s to the login page under the base path', async (_name, arrange) => {
    arrange();
    const res = { redirect: jest.fn() };
    const next = jest.fn();

    await checkDomainAllowed(req, res, next);

    expect(res.redirect).toHaveBeenCalledWith(failure);
    expect(next).not.toHaveBeenCalled();
  });
});
