import express from 'express';
import { createServer } from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { exportCommandSecretsKey } from '@librechat/code/secrets';
import { AuthTypeEnum, ErrorTypes, PermissionBits } from 'librechat-data-provider';
import type { IAction, IAgent, IUser } from '@librechat/data-schemas';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { RunAutomationDependencies } from './automation';
import type { RunSecretDependencies } from './secret';
import type { RunFindDependencies } from './find';
import type { RunTicketClaims } from './ticket';
import type { RunSecrets } from './context';
import { createPrivateTextCipher, createUserTextCipher } from '~/protection/private/crypto';
import { createServerKeyReader, digestServerTarget } from '../credentials/server';
import { createUserTextKeys, derivePurposeKey } from '~/protection/private/keys';
import { createOwnerTextFactory, createTextKeys, deriveRunKeys } from './keys';
import { getRunSecrets, nameRunProject, withRunTicket } from './context';
import { createMemoryTextKeys } from '~/protection/private/keys.helper';
import { AgentCredentialError } from '~/agents/credentials/errors';
import { createAgentSecretReader } from '../credentials/store';
import { createRunAsker, RunQuestionError } from './question';
import { createRunSecrets, RUN_SECRET_PATH } from './secret';
import { encryptCredential } from '~/crypto/credentials';
import { encryptSensitiveValue } from '~/actions/crypto';
import { ToolValueNotFoundError } from '~/tools/value';
import { openActionMetadata } from '~/actions/tokens';
import { generateRagToken } from '~/crypto/jwt';
import { createRunQueueRouter } from './queue';
import { mintRunTicket } from './ticket';

jest.mock('@librechat/data-schemas', () => {
  /** The package reads its key while it loads, so a made-up one has to be there before. */
  process.env.CREDS_KEY ??= 'a'.repeat(64);
  process.env.CREDS_IV ??= 'b'.repeat(32);
  return {
    ...jest.requireActual('@librechat/data-schemas'),
    encryptV2: async (value: string) => `sealed:${value}`,
    decryptV2: async (value: string) => value.replace(/^sealed:/, ''),
  };
});

const token = 'service-token-'.repeat(4);
const signing = 'web-only-secret';
const account = { provider: 'openid', tenantId: 'tenant-1', role: 'USER' } as IUser;
const chat: RunTicketClaims = {
  runId: 'run-1',
  userId: 'user-1',
  tenantId: 'tenant-1',
  turn: true,
  signIn: { kind: 'apiKey' },
};
const api: RunTicketClaims = { ...chat, turn: undefined };
const NO_USER_KEY = JSON.stringify({ type: ErrorTypes.NO_USER_KEY });

const mocked = <T extends (...args: never[]) => unknown>() =>
  jest.fn<ReturnType<T>, Parameters<T>>();
const deps = {
  db: {
    getActions: mocked<RunSecretDependencies['db']['getActions']>(),
    getAgent: jest.fn<Promise<IAgent | null>, unknown[]>(),
    getChatProjectGrant: mocked<RunSecretDependencies['db']['getChatProjectGrant']>(),
    getUserKey: mocked<RunSecretDependencies['db']['getUserKey']>(),
    listAgentSecrets: mocked<RunSecretDependencies['db']['listAgentSecrets']>(),
    findCodingSecrets: mocked<RunSecretDependencies['db']['findCodingSecrets']>(),
  },
  readValue: mocked<RunSecretDependencies['readValue']>(),
  textKeys: {
    find: mocked<RunSecretDependencies['textKeys']['find']>(),
    make: mocked<RunSecretDependencies['textKeys']['make']>(),
  },
  readAgentSecret: mocked<RunSecretDependencies['readAgentSecret']>(),
  readServerKey: mocked<RunSecretDependencies['readServerKey']>(),
  resolveServers: mocked<RunSecretDependencies['resolveServers']>(),
  hasCapability: mocked<RunSecretDependencies['hasCapability']>(),
  getEffectivePermissions: mocked<RunSecretDependencies['getEffectivePermissions']>(),
  readActionToken: mocked<RunSecretDependencies['readActionToken']>(),
  readWorker: mocked<RunSecretDependencies['readWorker']>(),
  readGrant: mocked<RunSecretDependencies['readGrant']>(),
  getConfig: mocked<RunSecretDependencies['getConfig']>(),
};
const takeAnswer = jest.fn<Promise<void>, unknown[]>();
const locate = mocked<RunFindDependencies['locate']>();
const automate = mocked<RunAutomationDependencies['automate']>();
const ended = new Map<string, number>();
let server: Server;
let secrets: RunSecrets;
let asker: ReturnType<typeof createRunAsker>;
let metadata: IAction['metadata'];

beforeAll(async () => {
  const app = express();
  const target = { url: '', token };
  const settings = {
    tokens: [token],
    host: target,
    web: target,
    queueTimeoutMs: 1000,
    tokenTimeoutMs: 1000,
    ticketGraceMs: 1000,
    programPingMs: 15000,
    programIdleMs: 45000,
    chargeAwayMs: 1000,
    chargeFailedMs: 1000,
  };
  app.use(
    '/api/agents/host',
    createRunQueueRouter({
      settings: () => settings,
      service: { enqueue: jest.fn(), expediteCompletionWakeups: jest.fn() },
      signingSecret: () => signing,
      tickets: {
        read: async (id) => ended.get(id),
        end: jest.fn(),
        follow: jest.fn(),
        claimRenewal: jest.fn(),
      },
      signIn: {
        issue: jest.fn(),
        exchange: jest.fn(),
        limited: jest.fn(),
        readPerson: jest.fn(),
        getConfig: jest.fn(),
        resolveServers: jest.fn(),
        isTrusted: jest.fn(),
        env: { GRAPH_API_SCOPES: undefined },
        db: {
          findUser: jest.fn(async () => account),
          isAgentTriggerPrincipalActive: jest.fn(async () => true),
        },
        jobs: { getGenerationSettlementState: jest.fn() },
        responses: { readState: jest.fn() },
      },
      secrets: deps,
      events: { takeAnswer, locate },
      automations: { automate },
    }),
  );
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  target.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  asker = createRunAsker(settings);
  secrets = createRunSecrets(asker);
  metadata = {
    domain: 'api.example.test',
    auth: { type: AuthTypeEnum.OAuth, token_exchange_method: null },
    oauth_client_id: await encryptSensitiveValue('client'),
    oauth_client_secret: await encryptSensitiveValue('client-secret'),
  };
});

afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
  for (const mock of [deps.db, deps.textKeys, deps].flatMap((group) => Object.values(group))) {
    if (jest.isMockFunction(mock)) mock.mockReset();
  }
  ended.clear();
  deps.getConfig.mockResolvedValue({ config: {} });
  deps.db.getAgent.mockResolvedValue({ _id: 'db-agent', id: 'agent-1' } as unknown as IAgent);
  deps.db.getActions.mockResolvedValue([
    {
      action_id: 'action-1',
      agent_id: 'agent-1',
      user: 'author',
      metadata,
    } as unknown as IAction,
  ]);
  deps.getEffectivePermissions.mockResolvedValue(PermissionBits.VIEW);
});

/** Works as a run of its own does, with a cache of its own. */
const run = <T>(work: (lent: RunSecrets) => Promise<T>, of = api) =>
  withRunTicket(mintRunTicket(of, signing).ticket, () => work(secrets), { secrets });

describe('what a run asks the web process to open', () => {
  it('is refused to a run that ended, and to a ticket of someone else', async () => {
    const { ticket, ticketId } = mintRunTicket(api, signing);
    ended.set(ticketId, Date.now() - 1001);
    const ask = () => secrets.key({ name: 'openAI' });
    await expect(withRunTicket(ticket, ask)).rejects.toMatchObject({ code: 'run_ended' });
    const { ticket: forged } = mintRunTicket(api, 'guess');
    await expect(withRunTicket(forged, ask)).rejects.toMatchObject({ code: 'invalid_run_ticket' });
    expect(deps.db.getUserKey).not.toHaveBeenCalled();
  });

  it('is the own key of the user the ticket names', async () => {
    deps.db.getUserKey.mockResolvedValue('personal-key');
    await expect(run((ask) => ask.key({ name: 'openAI', activeOnly: true }))).resolves.toBe(
      'personal-key',
    );
    expect(deps.db.getUserKey).toHaveBeenCalledWith({
      userId: 'user-1',
      name: 'openAI',
      activeOnly: true,
    });
  });

  it('says that a person has no key as one process does, and an outage without its text', async () => {
    deps.db.getUserKey.mockRejectedValueOnce(new Error(NO_USER_KEY));
    await expect(run((ask) => ask.key({ name: 'openAI' }))).rejects.toThrow(new Error(NO_USER_KEY));
    deps.db.getUserKey.mockRejectedValueOnce(new Error('mongodb://name:password@db'));
    const failure = await run((ask) => ask.key({ name: 'openAI' })).catch((error: Error) => error);
    expect(String(failure)).toContain('token_unavailable');
    expect(String(failure)).not.toContain('password');
  });

  it('is what the user saved for a tool, or nothing', async () => {
    const question = { field: 'API_KEY', plugin: 'weather' };
    deps.readValue.mockResolvedValueOnce('saved');
    await expect(run((ask) => ask.value(question))).resolves.toBe('saved');
    expect(deps.readValue).toHaveBeenCalledWith('user-1', 'API_KEY', true, 'weather');
    deps.readValue.mockRejectedValueOnce(new ToolValueNotFoundError('user-1', 'API_KEY'));
    await expect(run((ask) => ask.value(question))).resolves.toBeNull();
    deps.readValue.mockRejectedValueOnce(new Error('unreadable'));
    await expect(run((ask) => ask.value(question))).rejects.toMatchObject({
      code: 'token_unavailable',
    });
  });
});

describe("the person's own key for stored texts", () => {
  const own = Buffer.alloc(32, 0x5c);

  it.each(['responses', 'schedules'] as const)(
    "is the ticket's user's, for %s, and asked for once in a run",
    async (purpose) => {
      deps.textKeys.find.mockResolvedValue(own);
      const store = { getUserTextKey: jest.fn(), addUserTextKey: jest.fn() };
      const { find, make } = createTextKeys(store);
      const lent = createRunSecrets(asker);
      const keys = await withRunTicket(
        mintRunTicket(api, signing).ticket,
        () => Promise.all([find('someone-else', purpose), make('someone-else', purpose)]),
        { secrets: lent },
      );
      expect(keys).toEqual([own, own]);
      expect(deps.textKeys.find.mock.calls).toEqual([['user-1', purpose]]);
      expect(store.getUserTextKey).not.toHaveBeenCalled();
    },
  );

  it('opens what is stored for the user in a process without the key of the deployment', async () => {
    const deployment = 'ab'.repeat(32);
    const binding = () => ['kind', 'place'];
    const shared = createPrivateTextCipher(deployment).seal('shared', binding());
    const personal = createUserTextCipher(own).seal('personal', binding());
    deps.textKeys.find.mockResolvedValue(own);
    const store = { getUserTextKey: jest.fn(), addUserTextKey: jest.fn() };
    const kept = process.env.CREDS_KEY;
    delete process.env.CREDS_KEY;
    try {
      const lent = {
        secrets: createRunSecrets(asker),
        grant: { keys: deriveRunKeys(deployment, 'tenant-1'), settings: new Map<string, string>() },
      };
      const open = (values: string[]) =>
        withRunTicket(
          mintRunTicket(chat, signing).ticket,
          async () => {
            const text = await createOwnerTextFactory('schedules', store)('user-1')?.unlock(values);
            return values.map((value) => text?.open(value, binding));
          },
          lent,
        );
      await expect(open([shared])).resolves.toEqual(['shared']);
      expect(deps.textKeys.find).not.toHaveBeenCalled();
      await expect(open([shared, personal])).resolves.toEqual(['shared', 'personal']);
      expect(store.getUserTextKey).not.toHaveBeenCalled();
    } finally {
      process.env.CREDS_KEY = kept;
    }
  });

  it("is read by the web process itself from the person's record, and made only for something to seal", async () => {
    const store = createMemoryTextKeys();
    const add = jest.spyOn(store, 'addUserTextKey');
    const key = await createUserTextKeys({
      store,
      getKey: () => process.env.CREDS_KEY ?? '',
    }).ensure('user-1');
    const { find, make } = createTextKeys(store);
    await expect(find('user-1', 'responses')).resolves.toEqual(derivePurposeKey(key, 'responses'));
    await expect(find('user-2', 'responses')).resolves.toBeUndefined();
    expect(add).toHaveBeenCalledTimes(1);
    const made = await make('user-2', 'responses');
    expect(made).toHaveLength(32);
    await expect(find('user-2', 'responses')).resolves.toEqual(made);
    expect(add).toHaveBeenCalledTimes(2);
  });

  it('is nothing where the person has none, and is asked for again', async () => {
    const lent = createRunSecrets(asker);
    deps.textKeys.find.mockResolvedValueOnce(undefined).mockResolvedValueOnce(own);
    const ask = () => run(() => lent.textKey('responses'));
    await expect(ask()).resolves.toBeUndefined();
    await expect(ask()).resolves.toEqual(own);
  });

  it('fails where the web process cannot read it now, without the reason, and is asked for again', async () => {
    const lent = createRunSecrets(asker);
    deps.textKeys.find.mockRejectedValueOnce(new Error('mongodb://name:password@db'));
    const ask = () => run(() => lent.textKey('responses'));
    const failure = await ask().catch((error: Error) => error);
    expect(String(failure)).toContain('token_unavailable');
    expect(String(failure)).not.toContain('password');
    deps.textKeys.find.mockResolvedValueOnce(own);
    await expect(ask()).resolves.toEqual(own);
  });

  it('is made for something to seal, and serves what is read after that', async () => {
    const lent = createRunSecrets(asker);
    deps.textKeys.find.mockResolvedValue(undefined);
    deps.textKeys.make.mockResolvedValue(own);
    await expect(run(() => lent.textKey('responses'))).resolves.toBeUndefined();
    await expect(run(() => lent.makeTextKey('responses'))).resolves.toEqual(own);
    await expect(run(() => lent.textKey('responses'))).resolves.toEqual(own);
    expect(deps.textKeys.make.mock.calls).toEqual([['user-1', 'responses']]);
    expect(deps.textKeys.find).toHaveBeenCalledTimes(1);
  });

  it("seals under the run's shared key where the web process cannot make one yet", async () => {
    const refusal = new RunQuestionError('invalid_token_request', false);
    const lent = createRunSecrets(() => Promise.reject(refusal));
    await expect(run(() => lent.makeTextKey('responses'))).resolves.toBeUndefined();
    await expect(run(() => lent.textKey('responses'))).rejects.toBe(refusal);
    deps.textKeys.make.mockRejectedValue(new Error('no key'));
    const away = createRunSecrets(asker);
    await expect(run(() => away.makeTextKey('responses'))).rejects.toMatchObject({
      code: 'token_unavailable',
    });
  });

  it('is not given for a purpose that does not exist, nor to a run that has ended', async () => {
    const want = { kind: 'textKey', purpose: 'messages' };
    await expect(run(() => asker(RUN_SECRET_PATH, { want }))).rejects.toMatchObject({
      code: 'invalid_token_request',
    });
    const { ticket, ticketId } = mintRunTicket(api, signing);
    ended.set(ticketId, Date.now() - 1001);
    await expect(
      withRunTicket(ticket, () => createRunSecrets(asker).textKey('responses')),
    ).rejects.toMatchObject({ code: 'run_ended' });
    expect(deps.textKeys.find).not.toHaveBeenCalled();
  });
});

describe('the key of an agent for a tool', () => {
  const question = { agentId: 'agent-1', tool: 'flux' };

  it('is opened for a user who may run the agent, or there is none', async () => {
    deps.readAgentSecret.mockResolvedValueOnce({ FLUX_API_KEY: 'made-up' });
    await expect(run((ask) => ask.agentValues(question))).resolves.toEqual({
      FLUX_API_KEY: 'made-up',
    });
    expect(deps.readAgentSecret).toHaveBeenCalledWith(question);
    expect(deps.readValue).not.toHaveBeenCalled();
    deps.readAgentSecret.mockResolvedValueOnce(null);
    await expect(run((ask) => ask.agentValues(question))).resolves.toBeNull();
  });

  it.each([
    ['an API run', api],
    ['a chat', chat],
  ])('is refused to %s whose user may not run the agent, before it is read', async (_name, of) => {
    deps.getEffectivePermissions.mockResolvedValue(0);
    deps.hasCapability.mockResolvedValue(false);
    await expect(run((ask) => ask.agentValues(question), of)).rejects.toMatchObject({
      code: 'agent_not_allowed',
    });
    expect(deps.readAgentSecret).not.toHaveBeenCalled();
  });

  it('is asked for by the tool that runs elsewhere, which reads no store', async () => {
    const findToolSecrets = jest.fn();
    const read = createAgentSecretReader({ findToolSecrets });
    deps.readAgentSecret.mockResolvedValueOnce({ FLUX_API_KEY: 'made-up' });
    await expect(run(() => read(question))).resolves.toEqual({ FLUX_API_KEY: 'made-up' });
    expect(findToolSecrets).not.toHaveBeenCalled();
  });
});

describe('the key of an agent for an MCP server', () => {
  const found = {
    type: 'streamable-http',
    url: 'https://files.example.test',
    requiresOAuth: false,
    customUserVars: { KEY: { title: 'Key', description: '' } },
  } as const;
  const question = { agentId: 'agent-1', server: 'files', target: digestServerTarget(found) };

  it('is read for the server as the web process finds it, not as the run describes it', async () => {
    deps.resolveServers.mockResolvedValue({ files: found });
    deps.readServerKey.mockResolvedValueOnce({ KEY: 'made-up' });
    await expect(run((ask) => ask.serverValues(question))).resolves.toEqual({
      values: { KEY: 'made-up' },
    });
    expect(deps.readServerKey).toHaveBeenCalledWith({
      agentId: 'agent-1',
      serverName: 'files',
      server: found,
    });
  });

  it('is none where the server has changed since', async () => {
    deps.resolveServers.mockResolvedValue({ files: found });
    deps.readServerKey.mockRejectedValueOnce(new AgentCredentialError('server_changed'));
    await expect(run((ask) => ask.serverValues(question))).resolves.toEqual({
      code: 'server_changed',
    });
  });

  it('is not given to a run that would send it where the server was before', async () => {
    const moved = { ...found, url: 'https://moved.example.test' };
    deps.resolveServers.mockResolvedValue({ files: moved });
    const read = createServerKeyReader({ findToolSecrets: jest.fn() });
    const ask = { agentId: 'agent-1', serverName: 'files' };
    await expect(run(() => read({ ...ask, server: found }))).rejects.toMatchObject({
      code: 'server_changed',
    });
    expect(deps.readServerKey).not.toHaveBeenCalled();
    deps.readServerKey.mockResolvedValueOnce({ KEY: 'made-up-new' });
    await expect(run(() => read({ ...ask, server: moved }))).resolves.toEqual({
      KEY: 'made-up-new',
    });
  });

  it('is refused for a server that the user cannot reach', async () => {
    deps.resolveServers.mockResolvedValue({});
    await expect(run((ask) => ask.serverValues(question))).rejects.toMatchObject({
      code: 'server_not_allowed',
    });
    expect(deps.readServerKey).not.toHaveBeenCalled();
  });

  it('is refused to a user who may not run the agent', async () => {
    deps.resolveServers.mockResolvedValue({ files: found });
    deps.getEffectivePermissions.mockResolvedValue(0);
    deps.hasCapability.mockResolvedValue(false);
    await expect(run((ask) => ask.serverValues(question))).rejects.toMatchObject({
      code: 'agent_not_allowed',
    });
    expect(deps.readServerKey).not.toHaveBeenCalled();
  });
});

describe('a kind of question that the web process does not know', () => {
  it('is refused, and nothing is opened for it', async () => {
    const { port } = server.address() as AddressInfo;
    const web = { url: `http://127.0.0.1:${port}`, token };
    const ask = createRunAsker({ web, tokenTimeoutMs: 1000 });
    const want = { kind: 'made-up-later-kind', agentId: 'agent-1', server: 'files' };
    await expect(run(() => ask(RUN_SECRET_PATH, { want }))).rejects.toMatchObject({
      code: 'invalid_token_request',
    });
    expect(deps.readValue).not.toHaveBeenCalled();
    expect(deps.readServerKey).not.toHaveBeenCalled();
    expect(deps.readAgentSecret).not.toHaveBeenCalled();
  });
});

describe('the credentials of an action', () => {
  const action = { agentId: 'agent-1', actionId: 'action-1' };

  it('are opened for a user who may run its agent, without the secret of its client', async () => {
    await expect(run((ask) => ask.action(action))).resolves.toEqual({ oauth_client_id: 'client' });
    expect(deps.db.getActions).toHaveBeenCalledWith(action, true);
    /** The stored secret stays as it is, which says that the action has one. */
    const stored = { action_id: 'action-1', agent_id: 'agent-1', metadata };
    await expect(run(() => openActionMetadata(stored))).resolves.toEqual({
      ...metadata,
      oauth_client_id: 'client',
    });
  });

  it('include that secret where the administrator has it checked for private data', async () => {
    const pii = { enabled: true, fields: ['oauth_client_secret'], patterns: ['email'] };
    deps.getConfig.mockResolvedValue({
      filters: { actionMetadata: { pii } },
    } as unknown as Awaited<ReturnType<RunSecretDependencies['getConfig']>>);
    await expect(run((ask) => ask.action(action))).resolves.toEqual({
      oauth_client_id: 'client',
      oauth_client_secret: 'client-secret',
    });
  });

  it.each([
    ['an API run', api],
    ['a chat', chat],
  ])('are refused to %s whose user may not run the agent', async (_name, of) => {
    ended.clear();
    deps.getEffectivePermissions.mockResolvedValue(0);
    deps.hasCapability.mockResolvedValue(false);
    const refused = { code: 'agent_not_allowed', retryable: false };
    await expect(run((ask) => ask.action(action), of)).rejects.toMatchObject(refused);
    await expect(run((ask) => ask.actionToken(action), of)).rejects.toMatchObject(refused);
    expect(deps.readActionToken).not.toHaveBeenCalled();
  });

  it('are refused for an action that the agent does not have', async () => {
    deps.db.getActions.mockResolvedValue([]);
    await expect(run((ask) => ask.action(action))).rejects.toMatchObject({
      code: 'action_not_found',
    });
  });

  it("are not needed for the user's own token, which comes from the stored action", async () => {
    deps.readActionToken.mockResolvedValueOnce({ access_token: 'mine' });
    await expect(run((ask) => ask.actionToken(action))).resolves.toEqual({ access_token: 'mine' });
    expect(deps.readActionToken).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', actionId: 'action-1', metadata }),
    );
    deps.readActionToken.mockResolvedValueOnce(undefined);
    await expect(run((ask) => ask.actionToken(action))).resolves.toBeUndefined();
  });
});

describe('a sign-in to the code service', () => {
  const signingKey = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      CODEAPI_JWT_ENABLED: 'true',
      CODEAPI_JWT_ALGORITHM: 'EdDSA',
      CODEAPI_JWT_PRIVATE_JWK_JSON: JSON.stringify(signingKey),
    });
    deps.getConfig.mockResolvedValue({
      endpoints: {
        agents: {
          statefulCodeSessions: {
            environments: [
              { id: 'own', workerId: 'worker-own' },
              { id: 'paired', pairing: { workerId: 'worker-paired' } },
            ],
          },
        },
      },
    } as unknown as Awaited<ReturnType<RunSecretDependencies['getConfig']>>);
  });
  afterEach(() => jest.restoreAllMocks());
  const worker = (signed: string) =>
    JSON.parse(Buffer.from(signed.split('.')[1], 'base64url').toString('utf8')).code_worker_id;
  const signIn = (name?: string) => {
    const own = createRunSecrets(createRunAskerOf());
    return run(() => own.sandbox(name));
  };

  it.each(['worker-own', 'worker-paired'])('names %s, which its user may use', async (name) => {
    expect(worker(await signIn(name))).toBe(name);
    expect(deps.getConfig).toHaveBeenCalledWith(expect.objectContaining({ id: 'user-1' }));
  });

  it('is refused for a worker of someone else', async () => {
    await expect(signIn('worker-other')).rejects.toMatchObject({
      code: 'worker_not_allowed',
      retryable: false,
    });
  });

  it('needs no settings when it names no worker', async () => {
    expect(worker(await signIn())).toBeUndefined();
    expect(deps.getConfig).not.toHaveBeenCalled();
  });
});

describe('the state of a worker', () => {
  const environments = [{ id: 'own', workerId: 'worker-own' }];
  const question = { environmentId: 'own', workerId: 'worker-own', baseUrl: 'https://bridge.test' };
  beforeEach(() => {
    deps.getConfig.mockResolvedValue({
      endpoints: { agents: { statefulCodeSessions: { environments } } },
    } as unknown as Awaited<ReturnType<RunSecretDependencies['getConfig']>>);
  });

  it("is read among the environments of the ticket's user", async () => {
    const status = { status: 'ready' as const, runtimes: ['bash'], leaseExpiresInMs: 45_000 };
    deps.readWorker.mockResolvedValueOnce(status);
    const asked = { ...question, bypassCache: true };
    await expect(run((ask) => ask.worker(asked))).resolves.toEqual(status);
    expect(deps.getConfig).toHaveBeenCalledWith(expect.objectContaining({ id: 'user-1' }));
    expect(deps.readWorker).toHaveBeenCalledWith(expect.objectContaining(asked), environments);
  });

  it('is nothing where the web process cannot tell', async () => {
    deps.readWorker.mockResolvedValueOnce(null);
    await expect(run((ask) => ask.worker(question))).resolves.toBeNull();
  });
});

describe('the secrets of an agent for a command', () => {
  const { publicKey } = generateKeyPairSync('x25519');
  const key = exportCommandSecretsKey(publicKey).toString('base64url');
  const hosts = ['api.example.com'];
  const worker = { environmentId: 'env', workerId: 'worker', baseUrl: 'https://bridge.test' };
  const environments = [{ id: 'env', type: 'attached', owner: 'deployment', workerId: 'worker' }];
  const question = {
    worker,
    agentId: 'agent-1',
    requestId: 'request-0123456789',
    request: { workspaceId: 'shop', command: 'curl' },
  };

  beforeEach(async () => {
    const value = await encryptCredential('made-up-shop-token');
    deps.getEffectivePermissions.mockResolvedValue(PermissionBits.VIEW);
    deps.getConfig.mockResolvedValue({
      endpoints: { agents: { statefulCodeSessions: { environments } } },
    } as unknown as Awaited<ReturnType<RunSecretDependencies['getConfig']>>);
    deps.readWorker.mockResolvedValue({ status: 'ready', commandSecrets: { publicKey: key } });
    deps.db.findCodingSecrets.mockResolvedValue({
      secrets: [{ name: 'SHOP', hosts, setBy: 'editor', value }],
      own: [],
    });
    deps.db.listAgentSecrets.mockResolvedValue([
      { agentId: 'agent-1', name: 'SHOP', hosts, uses: { coding: true }, setBy: 'editor' },
    ]);
  });

  it('reach the run as names, and sealed for the worker that its user may use', async () => {
    await expect(run((ask) => ask.commands.list('agent-1'))).resolves.toEqual([
      { name: 'SHOP', hosts },
    ]);
    const answer = await run((ask) => ask.commands.seal(question));
    expect(answer).toMatchObject({ sealed: { version: 1 }, own: [], unavailable: [] });
    expect(JSON.stringify(answer)).not.toContain('made-up-shop-token');
    expect(deps.db.findCodingSecrets).toHaveBeenCalledWith({
      agentId: 'agent-1',
      userId: 'user-1',
    });
  });

  it('are refused for an agent that the user may not run', async () => {
    deps.getEffectivePermissions.mockResolvedValue(0);
    await expect(run((ask) => ask.commands.list('agent-1'))).rejects.toThrow();
    await expect(run((ask) => ask.commands.seal(question))).rejects.toThrow();
    expect(deps.db.findCodingSecrets).not.toHaveBeenCalled();
  });

  it("are not sealed for a worker that is not among the user's", async () => {
    const other = { ...question, worker: { ...worker, environmentId: 'other' } };
    await expect(run((ask) => ask.commands.seal(other))).resolves.toEqual({
      sealed: null,
      own: [],
      unavailable: [],
    });
  });
});

describe('the answer of an event run', () => {
  const row = { subscription: 'subscription-1', key: 'delivery-1', occurredAt: 1234 };
  beforeEach(() => takeAnswer.mockReset().mockResolvedValue(undefined));

  it("is taken on for the ticket's own run, also after that has ended", async () => {
    const { ticket, ticketId } = mintRunTicket({ ...chat, event: row }, signing);
    ended.set(ticketId, 1);
    const asked = withRunTicket(ticket, () => secrets.answer({ ...row, occurredAt: 1 }));
    await expect(asked).resolves.toBeUndefined();
    expect(takeAnswer).toHaveBeenCalledWith(row, 'user-1');
  });

  it.each([
    ['another delivery', { ...chat, event: { ...row, key: 'delivery-2' } }],
    ['another subscription', { ...chat, event: { ...row, subscription: 'subscription-2' } }],
    ['no event', chat],
  ])('is refused for a run of %s', async (_name, claims) => {
    const { ticket } = mintRunTicket(claims, signing);
    await expect(withRunTicket(ticket, () => secrets.answer(row))).rejects.toMatchObject({
      code: 'event_not_allowed',
    });
    expect(takeAnswer).not.toHaveBeenCalled();
  });

  it('is asked for again later when the web process could not take it on', async () => {
    takeAnswer.mockRejectedValueOnce(new Error('database'));
    const { ticket } = mintRunTicket({ ...chat, event: row }, signing);
    await expect(withRunTicket(ticket, () => secrets.answer(row))).rejects.toBeDefined();
  });
});

describe('an item that a run wants to follow', () => {
  const { ticket } = mintRunTicket(chat, signing);
  const find = () =>
    withRunTicket(ticket, () => secrets.find({ item: 'owner/name#1', agentId: 'agent-1' }));
  const through = {
    subscription: 'subscription-1',
    connection: 'connection-1',
    item: 'github:pull_request:1:1',
    label: 'owner/name#1',
  };

  it("is looked up for the ticket's user, and only what a watch keeps comes back", async () => {
    const extended = { ...through, installation: '4242' };
    locate.mockResolvedValueOnce({ ok: true, reference: 'owner/name#1', through: extended });
    await expect(find()).resolves.toEqual({ ok: true, reference: 'owner/name#1', through });
    expect(locate).toHaveBeenCalledWith(
      { id: 'user-1', tenantId: 'tenant-1', role: 'USER' },
      { item: 'owner/name#1', agentId: 'agent-1' },
    );
  });

  it('reads as an outage where the web process failed for now', async () => {
    locate.mockRejectedValueOnce(Object.assign(new Error('database'), { status: 503 }));
    await expect(find()).resolves.toEqual({ ok: false, reason: 'unavailable' });
  });

  it('is refused without a valid ticket', async () => {
    locate.mockClear();
    const asked = withRunTicket('another', () => secrets.find({ item: 'owner/name#1' }));
    await expect(asked).rejects.toMatchObject({ code: 'invalid_run_ticket' });
    expect(locate).not.toHaveBeenCalled();
  });
});

describe('a call of a tool for schedules or subscriptions', () => {
  const { ticket } = mintRunTicket(chat, signing);
  const call = {
    tool: 'subscribe',
    args: { item: 'owner/name#1' },
    agentId: 'agent-1',
    conversationId: 'chat-1',
    limits: { maxPerChat: 2 },
    isShared: false,
    inChannel: false,
  };

  it("is executed for the ticket's user, whatever it says", async () => {
    automate.mockResolvedValueOnce({ subscribed: { item: 'owner/name#1' } });
    const asked = withRunTicket(ticket, () =>
      secrets.automate(Object.assign({ user: { id: 'user-2' } }, call)),
    );
    await expect(asked).resolves.toEqual({ subscribed: { item: 'owner/name#1' } });
    expect(automate).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user-1', tenantId: 'tenant-1', role: 'USER' }),
      call,
    );
  });

  it('is refused without a valid ticket', async () => {
    automate.mockClear();
    await expect(withRunTicket('another', () => secrets.automate(call))).rejects.toMatchObject({
      code: 'invalid_run_ticket',
    });
    expect(automate).not.toHaveBeenCalled();
  });
});

describe('the settings of a run that asks again', () => {
  it("are the ticket's user's, read anew, and shared by those who ask at once", async () => {
    const settings = new Map([['v3:stored', 'opened']]);
    deps.readGrant.mockResolvedValue({ keys: deriveRunKeys('f'.repeat(64), undefined), settings });
    const read = () => Promise.all([secrets.settings(), secrets.settings()]);
    await expect(run(read)).resolves.toEqual([settings, settings]);
    expect(deps.readGrant).toHaveBeenCalledTimes(1);
    expect(deps.readGrant).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', tenantId: chat.tenantId }),
      true,
    );
  });
});

describe('a signature for the file search', () => {
  const { JWT_SECRET } = process.env;
  beforeAll(() => void (process.env.JWT_SECRET = 'search-key'));
  afterAll(() => {
    if (JWT_SECRET === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = JWT_SECRET;
  });
  const payload = (signed: string) =>
    JSON.parse(Buffer.from(signed.split('.')[1], 'base64url').toString('utf8'));

  it("is for the ticket's user, whomever the run names, and is used again", async () => {
    await run(async () => {
      const own = createRunSecrets(
        jest.fn(async () => ({ token: 'signed', until: Date.now() + 60_000 })),
      );
      expect(getRunSecrets()).toBe(secrets);
      await expect(own.search()).resolves.toBe('signed');
    });
    const signed = await run(() => generateRagToken('someone-else'));
    expect(payload(signed)).toMatchObject({ id: 'user-1' });

    const ask = jest.fn(async () => ({ token: 'signed', until: Date.now() + 60_000 }));
    const lent = createRunSecrets(ask);
    await Promise.all([lent.search(), lent.search(), lent.search('agent-1')]);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('names an agent only for a user who may run it', async () => {
    const signed = await run((ask) => ask.search('agent-1'));
    expect(JSON.stringify(payload(signed))).toContain('agent-1');
    deps.getEffectivePermissions.mockResolvedValue(0);
    const again = createRunSecrets(createRunAskerOf());
    await expect(run(() => again.search('agent-1'))).rejects.toMatchObject({
      code: 'agent_not_allowed',
    });
  });

  it("names a member only for the files that one added to the run's project", async () => {
    deps.db.getAgent.mockResolvedValue(null);
    deps.db.getChatProjectGrant.mockResolvedValue({
      project: {
        user: 'owner-1',
        file_ids: ['file-1'],
        contributed: [{ file_id: 'file-1', user: 'member-1' }],
      },
      permissions: PermissionBits.VIEW,
    } as unknown as Awaited<ReturnType<RunSecretDependencies['db']['getChatProjectGrant']>>);
    const search = (member: string) =>
      run(async () => {
        nameRunProject('project-1');
        return createRunSecrets(createRunAskerOf()).search(member);
      });
    expect(JSON.stringify(payload(await search('member-1')))).toContain('member-1');
    await expect(search('member-2')).rejects.toMatchObject({ code: 'agent_not_allowed' });
    deps.db.getChatProjectGrant.mockResolvedValue(null);
    await expect(search('member-1')).rejects.toMatchObject({ code: 'agent_not_allowed' });
  });
});

/** Asks the same server for a run with nothing signed yet. */
function createRunAskerOf() {
  const { port } = server.address() as AddressInfo;
  return createRunAsker({
    web: { url: `http://127.0.0.1:${port}`, token },
    tokenTimeoutMs: 1000,
  });
}
