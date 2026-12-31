import { Keyv } from 'keyv';
import type { IUser } from '@librechat/data-schemas';
import type { ExchangeTarget } from './request';
import { buildOboCacheKey, createTokenExchange } from './grant';
import { getRefusalCode, isRefusedGrant } from './obo';
import { getExchangeTarget } from './request';

const user = { id: 'user', openidId: 'subject', openidIssuer: 'https://idp.test' } as IUser;
const TARGET = { audience: 'mcp-files' };

function setup() {
  const cache = new Keyv();
  const request = jest.fn(
    async (_config: object, _grant: string, parameters: Record<string, string>) => ({
      access_token: `for ${parameters.audience ?? parameters.scope}`,
      expires_in: 3600,
    }),
  );
  const exchange = createTokenExchange({
    getConfig: () => ({}),
    request,
    getCache: () => cache,
  });
  return { exchange, request };
}
const refusal = (error: string) => Object.assign(new Error('refused'), { error, status: 400 });

it('asks for an audience with the standard token exchange', async () => {
  const { exchange, request } = setup();
  const target = getExchangeTarget({
    grant_type: 'token-exchange',
    audience: 'mcp-files',
    resource: 'https://files.test/mcp',
    scopes: 'files.read',
  });
  await expect(exchange(user, 'sign-in', target)).resolves.toMatchObject({
    access_token: 'for mcp-files',
    scope: 'files.read',
  });
  expect(request).toHaveBeenCalledWith({}, 'urn:ietf:params:oauth:grant-type:token-exchange', {
    audience: 'mcp-files',
    resource: 'https://files.test/mcp',
    scope: 'files.read',
    subject_token: 'sign-in',
    subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
    requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
  });
});

it('sends no parameter that is not configured', async () => {
  const { exchange, request } = setup();
  await exchange(user, 'sign-in', TARGET);
  expect(Object.keys(request.mock.calls[0][2])).toEqual(
    expect.not.arrayContaining(['resource', 'scope', 'assertion']),
  );
});

it('never gives a token for one target to another', async () => {
  const { exchange, request } = setup();
  const targets: ExchangeTarget[] = [
    TARGET,
    { audience: 'mcp-mail' },
    { ...TARGET, resource: 'https://files.test/mcp' },
    { ...TARGET, scopes: 'files.read' },
    'mcp-files',
  ];
  for (const target of targets) await exchange(user, 'sign-in', target);
  expect(request).toHaveBeenCalledTimes(targets.length);
  for (const target of targets) await exchange(user, 'sign-in', target);
  expect(request).toHaveBeenCalledTimes(targets.length);
});

it('has no key for scopes that is one for an audience, whatever somebody writes as scopes', () => {
  const key = (scopes: ExchangeTarget, accessToken = 'sign-in') =>
    buildOboCacheKey({ user, accessToken, scopes }) ?? '';
  const parts = key(TARGET).split('\x1f');
  const [identity] = parts;
  expect(key('any').startsWith(identity)).toBe(true);
  for (const forged of [parts[1], parts.slice(1).join('\x1f'), parts.slice(1, 3).join('\x1f')])
    expect(key(forged)).not.toBe(key(TARGET));
  expect(key('any').split('\x1f').pop()).toMatch(/^[0-9a-f]{64}$/);
  expect(parts.pop()).toBe('audience');
});

it.each(['invalid_request', 'invalid_token'])(
  'takes %s for a refused sign-in token in the standard exchange only',
  async (code) => {
    const { exchange, request } = setup();
    request.mockRejectedValue(refusal(code));
    const standard: unknown = await exchange(user, 'sign-in', TARGET).catch((error) => error);
    expect(isRefusedGrant(standard)).toBe(true);
    expect(getRefusalCode(standard)).toBe('invalid_grant');

    request.mockRejectedValue(refusal(code));
    const entra: unknown = await exchange(user, 'sign-in', 'scope').catch((error) => error);
    expect(isRefusedGrant(entra)).toBe(false);
  },
);

it('tells a target the provider does not allow from a refused sign-in token', async () => {
  const { exchange, request } = setup();
  request.mockRejectedValue(refusal('invalid_target'));
  const error: unknown = await exchange(user, 'sign-in', TARGET).catch((failure) => failure);
  expect(isRefusedGrant(error)).toBe(false);
  expect(getRefusalCode(error)).toBe('invalid_target');
});
