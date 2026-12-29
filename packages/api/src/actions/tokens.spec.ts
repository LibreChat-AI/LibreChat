import { AuthTypeEnum } from 'librechat-data-provider';
import type { RunSecrets } from '~/agents/host/context';
import type { ActionTokenRequest } from './tokens';
import { createActionTokenReader, decryptActionMetadata, openActionMetadata } from './tokens';
import { withRunTicket } from '~/agents/host/context';
import { encryptSensitiveValue } from './crypto';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  encryptV2: async (value: string) => `sealed:${value}`,
  decryptV2: async (value: string) => value.replace(/^sealed:/, ''),
}));

type Tokens = Parameters<typeof createActionTokenReader>[0];
const findToken = jest.fn<ReturnType<Tokens['findToken']>, Parameters<Tokens['findToken']>>();
const createFlowWithHandler = jest.fn();
const read = createActionTokenReader({
  findToken,
  updateToken: jest.fn(),
  createToken: jest.fn(),
  getFlows: () => ({ createFlowWithHandler }),
});
const request: ActionTokenRequest = {
  userId: 'user-1',
  actionId: 'action-1',
  agentId: 'agent-1',
  metadata: { domain: 'api.example.test', auth: { type: AuthTypeEnum.OAuth } },
  limits: {},
};
const stored = async (token: string) =>
  ({
    token: await encryptSensitiveValue(token),
    expiresAt: new Date('2030-01-01'),
  }) as unknown as Awaited<ReturnType<Tokens['findToken']>>;

const secretsWith = (own: Partial<RunSecrets>): RunSecrets => ({
  automate: jest.fn(),
  key: jest.fn(),
  textKey: jest.fn(),
  makeTextKey: jest.fn(),
  value: jest.fn(),
  action: jest.fn(),
  actionToken: jest.fn(),
  sandbox: jest.fn(),
  worker: jest.fn(),
  search: jest.fn(),
  agentValues: jest.fn(),
  serverValues: jest.fn(),
  commands: { list: jest.fn(), seal: jest.fn() },
  settings: jest.fn(),
  answer: jest.fn(),
  find: jest.fn(),
  servers: {
    key: jest.fn(),
    values: jest.fn(),
    inspect: jest.fn(),
    tokens: jest.fn(),
    signIn: jest.fn(),
    reject: jest.fn(),
  },
  own: jest.fn(),
  binding: jest.fn(),
  approvals: { getToolApprovalGrants: jest.fn(), rememberToolApprovalGrants: jest.fn() },
  ...own,
});

beforeEach(() => jest.resetAllMocks());

describe('the token a person has for an action', () => {
  it('is the stored one while it lasts, and nothing before the first sign-in', async () => {
    findToken.mockResolvedValue(null);
    await expect(read(request)).resolves.toBeUndefined();
    const row = await stored('current');
    findToken.mockImplementation(async ({ type }) => (type === 'oauth' ? row : null));
    await expect(read(request)).resolves.toEqual({
      access_token: 'current',
      expires_at: '2030-01-01T00:00:00.000Z',
    });
    expect(createFlowWithHandler).not.toHaveBeenCalled();
  });

  it('is renewed once for all its runs, and a failed renewal asks for a sign-in', async () => {
    const row = await stored('refresh');
    findToken.mockImplementation(async ({ type }) => (type === 'oauth' ? null : row));
    createFlowWithHandler.mockResolvedValueOnce({ access_token: 'renewed' });
    await expect(read(request)).resolves.toMatchObject({ access_token: 'renewed' });
    expect(createFlowWithHandler).toHaveBeenCalledWith(
      'user-1:action-1:refresh',
      'oauth_refresh',
      expect.any(Function),
    );
    createFlowWithHandler.mockRejectedValueOnce(new Error('invalid_grant'));
    await expect(read(request)).resolves.toBeUndefined();
  });

  it('asks for no sign-in when the run stopped waiting for the renewal', async () => {
    const row = await stored('refresh');
    findToken.mockImplementation(async ({ type }) => (type === 'oauth' ? null : row));
    createFlowWithHandler.mockReturnValue(new Promise(() => undefined));
    const stop = new AbortController();
    const waiting = read({ ...request, signal: stop.signal });
    stop.abort();
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('comes from the web process in a run that was handed over', async () => {
    const actionToken = jest.fn(async () => ({ access_token: 'asked' }));
    const secrets = secretsWith({ actionToken });
    const { signal } = new AbortController();
    await expect(
      withRunTicket('ticket', () => read({ ...request, signal }), { secrets }),
    ).resolves.toEqual({ access_token: 'asked' });
    expect(actionToken).toHaveBeenCalledWith({ agentId: 'agent-1', actionId: 'action-1' }, signal);
    expect(findToken).not.toHaveBeenCalled();

    /** A question that got no answer is a failure, not a person who has to sign in. */
    actionToken.mockRejectedValueOnce(new Error('unavailable'));
    await expect(withRunTicket('ticket', () => read(request), { secrets })).rejects.toThrow(
      'unavailable',
    );
  });
});

describe('the metadata of an action', () => {
  it('has the credentials of its kind of sign-in opened', async () => {
    const [api_key, oauth_client_id, oauth_client_secret] = await Promise.all(
      ['key', 'client', 'client-secret'].map(encryptSensitiveValue),
    );
    const sealed = { domain: 'd', api_key, oauth_client_id, oauth_client_secret };
    await expect(
      decryptActionMetadata({ ...sealed, auth: { type: AuthTypeEnum.ServiceHttp } }),
    ).resolves.toMatchObject({ ...sealed, api_key: 'key' });
    await expect(
      decryptActionMetadata({ ...sealed, auth: { type: AuthTypeEnum.OAuth } }),
    ).resolves.toMatchObject({
      ...sealed,
      oauth_client_id: 'client',
      oauth_client_secret: 'client-secret',
    });
  });

  it('takes no question where the action has no credentials', async () => {
    const action = jest.fn();
    const secrets = secretsWith({ action });
    const metadata = { domain: 'd', auth: { type: AuthTypeEnum.None } };
    await expect(
      withRunTicket('ticket', () => openActionMetadata({ action_id: 'a', metadata }), { secrets }),
    ).resolves.toEqual(metadata);
    expect(action).not.toHaveBeenCalled();
  });
});
