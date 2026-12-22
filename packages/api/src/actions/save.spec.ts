import axios from 'axios';
import dns from 'node:dns';
import { logger } from '@librechat/data-schemas';
import { AuthTypeEnum } from 'librechat-data-provider';
import { describeActionFailure, refuseSavedOrigin } from './save';
import { validateSavedActionOAuth } from '~/oauth/validation';
import { getActionTransport } from './transport';

type LookupCallback = (error: Error | null, addresses?: dns.LookupAddress[]) => void;

const ADDRESS = '10.20.30.40';
const PRIVATE = 'https://private.example.com:443';
const UNKNOWN = 'https://unknown.example.com:443';
const PUBLIC = 'https://public.example.com:443';
const PROXY_VARS = ['HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy'];

describe('Action addresses', () => {
  const env = { ...process.env };
  let warn: jest.SpyInstance;

  beforeEach(() => {
    for (const name of PROXY_VARS) delete process.env[name];
    const resolve = (host: string) => {
      if (host.startsWith('unknown')) {
        throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
      }
      return [{ address: host.startsWith('private') ? ADDRESS : '8.8.8.8', family: 4 }];
    };
    const check = jest.spyOn(dns.promises, 'lookup') as unknown as jest.Mock;
    check.mockImplementation(async (host: string) => resolve(host));
    const connect = jest.spyOn(dns, 'lookup') as unknown as jest.Mock;
    connect.mockImplementation((host: string, _options: object, callback: LookupCallback) => {
      try {
        callback(null, resolve(host));
      } catch (error) {
        callback(error as Error);
      }
    });
    warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    jest.spyOn(logger, 'error').mockImplementation(() => logger);
  });

  afterEach(() => {
    process.env = { ...env };
    jest.restoreAllMocks();
  });

  it('gives a private and an unknown host the same answer, and logs which it was', async () => {
    const answer = await refuseSavedOrigin(PRIVATE, {});
    expect(answer?.message).toContain('actions.allowedAddresses in librechat.yaml');
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('private address'));
    expect(await refuseSavedOrigin(UNKNOWN, {})).toEqual(answer);
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('could not be looked up'));
    expect(await refuseSavedOrigin(PUBLIC, {})).toBeNull();
  });

  it('accepts an exempt host and names the domain rule when that is what refused', async () => {
    const allowedAddresses = ['private.example.com:443', 'unknown.example.com:443'];
    expect(await refuseSavedOrigin(PRIVATE, { actions: { allowedAddresses } })).toBeNull();
    expect(await refuseSavedOrigin(UNKNOWN, { actions: { allowedAddresses } })).toBeNull();
    const actions = { allowedDomains: ['other.example.com'] };
    expect(await refuseSavedOrigin(PUBLIC, { actions })).toMatchObject({
      code: 'ACTION_DOMAIN_NOT_ALLOWED',
    });
  });

  it('leaves a name to the proxy only when librechat.yaml lists it', async () => {
    const actions = { allowedDomains: ['unknown.example.com', 'private.example.com'] };
    expect(await refuseSavedOrigin(UNKNOWN, { actions, config: { actions } })).not.toBeNull();
    process.env.HTTPS_PROXY = 'http://127.0.0.1:3128';
    expect(await refuseSavedOrigin(UNKNOWN, { actions, config: { actions } })).toBeNull();
    expect(await refuseSavedOrigin(UNKNOWN, { actions })).not.toBeNull();
    expect(await refuseSavedOrigin(PRIVATE, { actions, config: { actions } })).not.toBeNull();
  });

  it('holds both OAuth endpoints to the same answer', async () => {
    const save = (client_url: string, authorization_url = `${PUBLIC}/authorize`) =>
      validateSavedActionOAuth(
        { type: AuthTypeEnum.OAuth, authorization_url, client_url },
        {},
      ).then(
        () => null,
        (error: Error) => error.message,
      );
    const answer = await save(`${PRIVATE}/token`);
    expect(answer).toContain('actions.allowedAddresses in librechat.yaml');
    expect(await save(`${UNKNOWN}/token`)).toBe(answer);
    expect(await save(`${PUBLIC}/token`, `${UNKNOWN}/authorize`)).toContain('allowedAddresses');
    expect(await save(`${PUBLIC}/token`)).toBeNull();
  });

  it('answers a refused request without the address it resolved to', async () => {
    const call = (origin: string) =>
      axios.get(origin, { ...getActionTransport(origin), timeout: 5000 }).then(
        () => 'sent',
        (error: unknown) => describeActionFailure('API call failed:', error),
      );
    const answer = await call(PRIVATE);
    expect(answer).toContain('actions.allowedAddresses in librechat.yaml');
    expect(answer).not.toContain(ADDRESS);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(ADDRESS));
    expect(await call(UNKNOWN)).toBe(answer);
    expect(describeActionFailure('API call failed:', new Error('Bad input'))).toContain(
      'Bad input',
    );
  });
});
