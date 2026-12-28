import { createDecipheriv, diffieHellman, generateKeyPairSync } from 'node:crypto';
import {
  commandSecretsBinding,
  deriveCommandSecretsKey,
  exportCommandSecretsKey,
  importCommandSecretsKey,
} from '@librechat/code/secrets';
import type { CommandSecretsRequest, SealedCommandSecrets } from '@librechat/code/secrets';
import type { CodeExecutionContext } from '~/agents/execution';
import type { CommandSecretsDeps } from './command';
import type { SealQuestion } from './types';
import { createCommandSecrets, listCommandSecrets, sealAgentSecrets } from './command';
import { encryptCredential } from '~/crypto/credentials';

/** The package reads its key while it loads, so a made-up one has to be there before. */
jest.mock('@librechat/data-schemas', () => {
  process.env.CREDS_KEY ??= 'a'.repeat(64);
  process.env.CREDS_IV ??= 'b'.repeat(32);
  return jest.requireActual('@librechat/data-schemas');
});

type Methods = CommandSecretsDeps['db'];
const mocked = <T extends (...args: never[]) => unknown>() =>
  jest.fn<ReturnType<T>, Parameters<T>>();
const findCodingSecrets = mocked<Methods['findCodingSecrets']>();
const listAgentSecrets = mocked<Methods['listAgentSecrets']>();
const readWorker = mocked<CommandSecretsDeps['readWorker']>();
const deps: CommandSecretsDeps = { db: { findCodingSecrets, listAgentSecrets }, readWorker };

const worker = generateKeyPairSync('x25519');
const publicKey = exportCommandSecretsKey(worker.publicKey).toString('base64url');
const hosts = ['api.example.com', 'eu.example.com'];
const request: CommandSecretsRequest = { workspaceId: 'shop', command: 'curl api.example.com' };
const configWith = (
  environment: { owner?: string; principalType?: string },
  capabilities?: string[],
) =>
  ({
    endpoints: {
      agents: {
        capabilities,
        statefulCodeSessions: { environments: [{ id: 'env', type: 'attached', ...environment }] },
      },
    },
  }) as unknown as Parameters<typeof sealAgentSecrets>[1]['config'];
const operators = configWith({ owner: 'deployment' });
const personal = configWith({ owner: 'principal', principalType: 'user' });

/** As the worker does it. */
function open(sealed: SealedCommandSecrets | null, workerId = 'worker', sent = request) {
  if (sealed == null) return null;
  const sender = Buffer.from(sealed.senderKey, 'base64url');
  const shared = diffieHellman({
    privateKey: worker.privateKey,
    publicKey: importCommandSecretsKey(sealed.senderKey),
  });
  const key = deriveCommandSecretsKey(shared, sender, exportCommandSecretsKey(worker.publicKey));
  const data = Buffer.from(sealed.data, 'base64url');
  const cipher = createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.nonce, 'base64url'));
  cipher.setAAD(commandSecretsBinding(workerId, sent));
  cipher.setAuthTag(data.subarray(-16));
  const text = Buffer.concat([cipher.update(data.subarray(0, -16)), cipher.final()]).toString();
  return JSON.parse(text);
}

const question: SealQuestion = {
  agentId: 'agent_1',
  requestId: 'request-0123456789',
  worker: { environmentId: 'env', workerId: 'worker', baseUrl: 'https://bridge.test' },
  request,
};
const seal = (userId: string, config = operators) =>
  sealAgentSecrets(deps, { userId, config }, question);

beforeEach(async () => {
  jest.resetAllMocks();
  readWorker.mockResolvedValue({ status: 'ready', commandSecrets: { publicKey } });
  findCodingSecrets.mockResolvedValue({
    secrets: [
      { name: 'SHOP', hosts, setBy: 'editor', value: await encryptCredential('made-up-shop') },
    ],
    own: [],
  });
});

describe('the values for a command', () => {
  it("are the agent's on a computer of the operator, whoever runs the agent", async () => {
    for (const config of [operators, configWith({ principalType: 'deployment' })]) {
      const answer = await seal('person', config);
      expect(answer).toMatchObject({ own: [], unavailable: [] });
      const content = open(answer.sealed);
      expect(content).toMatchObject({
        requestId: question.requestId,
        secrets: [{ name: 'SHOP', hosts, value: 'made-up-shop' }],
      });
      expect(content.expiresAt).toBeGreaterThan(Date.now());
      expect(JSON.stringify(answer)).not.toContain('made-up-shop');
    }
  });

  it('are sealed for one worker and one command', async () => {
    const { sealed } = await seal('person');
    expect(() => open(sealed, 'another-worker')).toThrow();
    expect(() => open(sealed, 'worker', { ...request, command: 'env' })).toThrow();
  });

  it("are the agent's on the own computer of the person who saved it", async () => {
    const answer = await seal('editor', personal);
    expect(open(answer.sealed).secrets).toHaveLength(1);
    expect(answer.own).toEqual([]);
  });

  it("are never the agent's on the own computer of anybody else", async () => {
    await expect(seal('person', personal)).resolves.toEqual({
      sealed: null,
      own: ['SHOP'],
      unavailable: [],
    });
  });

  it('are what the person saved, for the hosts the person was shown', async () => {
    const { secrets } = await findCodingSecrets({ agentId: 'agent_1', userId: 'person' });
    const value = await encryptCredential('made-up-own');
    const own = [{ name: 'SHOP', hosts: ['api.example.com', 'old.example.com'], value }];
    findCodingSecrets.mockResolvedValue({ secrets, own });
    const mine = await seal('person', personal);
    expect(open(mine.sealed).secrets).toEqual([
      { name: 'SHOP', hosts: ['api.example.com'], value: 'made-up-own' },
    ]);
    const shared = await seal('person', operators);
    expect(open(shared.sealed).secrets[0].value).toBe('made-up-shop');

    findCodingSecrets.mockResolvedValue({
      secrets,
      own: [{ name: 'SHOP', hosts: ['old.example.com'], value }],
    });
    await expect(seal('person', personal)).resolves.toMatchObject({ sealed: null, own: ['SHOP'] });
  });

  it.each([
    ['of a group', { owner: 'principal', principalType: 'group' }],
    ['of a role', { owner: 'principal', principalType: 'role' }],
    ['of a tenant', { owner: 'principal', principalType: 'tenant' }],
    ['of nobody it names', { owner: 'principal' }],
  ])('are not sent to a computer %s', async (_name, environment) => {
    await expect(seal('editor', configWith(environment))).resolves.toEqual({
      sealed: null,
      own: [],
      unavailable: ['SHOP'],
    });
  });

  it('leave out what one command has no room for, and name it', async () => {
    const value = await encryptCredential('v'.repeat(8192));
    const names = Array.from({ length: 9 }, (_, index) => `LONG_${index}`);
    const secrets = names.map((name) => ({ name, hosts, setBy: 'editor', value }));
    findCodingSecrets.mockResolvedValue({ secrets, own: [] });
    const answer = await seal('person');
    expect(open(answer.sealed).secrets.map(({ name }: { name: string }) => name)).toEqual(
      names.slice(0, 7),
    );
    expect(answer).toMatchObject({ own: [], unavailable: names.slice(7) });
    await expect(seal('editor', personal)).resolves.toMatchObject({ own: names.slice(7) });
  });

  it('are missing where the account that saved them was deleted', async () => {
    const secrets = [{ name: 'SHOP', hosts, lost: 'account_deleted' as const }];
    findCodingSecrets.mockResolvedValue({ secrets, own: [] });
    await expect(seal('person')).resolves.toMatchObject({ sealed: null, unavailable: ['SHOP'] });
  });

  it('are nothing without a key of the worker, an environment of the person, or the capability', async () => {
    const nothing = { sealed: null, own: [], unavailable: [] };
    readWorker.mockResolvedValueOnce({ status: 'ready' });
    await expect(seal('person')).resolves.toEqual(nothing);
    readWorker.mockResolvedValueOnce(null);
    await expect(seal('person')).resolves.toEqual(nothing);
    findCodingSecrets.mockClear();
    await expect(seal('person', configWith({ owner: 'deployment' }, []))).resolves.toEqual(nothing);
    const elsewhere = { ...question, worker: { ...question.worker, environmentId: 'other' } };
    await expect(
      sealAgentSecrets(deps, { userId: 'person', config: operators }, elsewhere),
    ).resolves.toEqual(nothing);
    await expect(sealAgentSecrets(deps, { userId: 'person' }, question)).resolves.toEqual(nothing);
    expect(findCodingSecrets).not.toHaveBeenCalled();
  });
});

describe('the secrets of the agent of a run', () => {
  const secrets = createCommandSecrets(deps);
  const base = {
    environmentType: 'attached',
    environmentId: 'env',
    bridgeWorkerId: 'worker',
    baseUrl: 'https://bridge.test',
    codeWorkspace: { commandSecrets: true },
  } as unknown as CodeExecutionContext;
  const describeFor = (id: string, over: { enabled?: boolean; base?: CodeExecutionContext } = {}) =>
    secrets.describe({
      agent: { id },
      config: operators,
      enabled: true,
      base,
      resolved: Promise.resolve(base),
      ...over,
    });
  const row = { agentId: 'agent_1', name: 'SHOP', hosts, uses: { coding: true }, setBy: 'editor' };

  it('are named without a value, and only those for coding tools', async () => {
    listAgentSecrets.mockResolvedValue([row, { ...row, name: 'OFF', uses: { coding: false } }]);
    await expect(listCommandSecrets(deps.db, 'agent_1')).resolves.toEqual([
      { name: 'SHOP', hosts },
    ]);
    const context = await describeFor('agent_1____2');
    expect(context.commandSecrets).toEqual([{ name: 'SHOP', hosts }]);
    expect(listAgentSecrets).toHaveBeenLastCalledWith(['agent_1']);
  });

  it('are not read without a saved agent, a connected computer or coding tools', async () => {
    await describeFor('openAI__gpt');
    await describeFor('agent_1', { enabled: false });
    await describeFor('agent_1', { base: { ...base, environmentType: 'managed' } });
    expect(listAgentSecrets).not.toHaveBeenCalled();
  });

  it('do not stop the turn when they cannot be read', async () => {
    listAgentSecrets.mockRejectedValue(new Error('down'));
    await expect(describeFor('agent_1')).resolves.toEqual({ ...base, commandSecrets: [] });
  });

  it('take no read for a command where there are none, or the worker cannot use them', () => {
    const params = { agent: { id: 'agent_1' }, config: operators, userId: 'person' };
    expect(secrets.sealer({ ...params, context: base, known: [] })).toBeUndefined();
    const old = { ...base, codeWorkspace: undefined };
    expect(secrets.sealer({ ...params, context: old })).toBeUndefined();
    expect(secrets.sealer({ ...params, context: base })).toBeDefined();
  });

  it('are sealed for the request as it is sent, with a fresh key when asked', async () => {
    const sealer = secrets.sealer({
      agent: { id: 'agent_1' },
      config: operators,
      userId: 'person',
      context: base,
    });
    const answer = await sealer?.(request, { requestId: question.requestId, bypassCache: true });
    expect(open(answer?.sealed ?? null).secrets).toHaveLength(1);
    expect(readWorker).toHaveBeenCalledWith(
      expect.objectContaining({ workerId: 'worker', bypassCache: true }),
      expect.anything(),
    );
  });
});
