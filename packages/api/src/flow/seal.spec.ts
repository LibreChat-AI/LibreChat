import { Keyv } from 'keyv';
import type { MCPOAuthTokens } from '~/mcp/oauth/types';
import { mcpFlowSeal } from '~/mcp/oauth/seal';
import { FlowStateManager } from './manager';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  encryptV2: jest.fn(async (value: string) => Buffer.from(value).toString('base64')),
  decryptV2: jest.fn(async (value: string) => {
    if (value === 'replaced-key') throw new Error('bad decrypt');
    return Buffer.from(value, 'base64').toString('utf8');
  }),
}));

const metadata = {
  state: 'state-1',
  serverName: 'notes',
  authorizationUrl: 'https://login.example.com/authorize?state=state-1',
  codeVerifier: 'verifier-secret',
  clientInfo: { client_id: 'client-1', client_secret: 'client-secret' },
  oauthHeaders: { Authorization: 'header-secret' },
};
const tokens: MCPOAuthTokens = {
  access_token: 'access-secret',
  refresh_token: 'refresh-secret',
  token_type: 'Bearer',
  obtained_at: 1,
  expires_at: Date.now() + 3_600_000,
  credential_set_id: 'set-1',
  publication_generation: 'generation-1',
};

describe('the stored form of MCP sign-in flows', () => {
  const key = process.env.CREDS_KEY;
  let store: Map<string, string>;
  let flows: FlowStateManager<MCPOAuthTokens | null>;
  const make = () =>
    new FlowStateManager<MCPOAuthTokens | null>(new Keyv({ store }), {
      ttl: 60_000,
      ci: true,
      seal: mcpFlowSeal,
    });
  const stored = () => [...store.values()].join('\n');

  beforeEach(() => {
    process.env.CREDS_KEY = 'ab'.repeat(32);
    store = new Map();
    flows = make();
  });
  afterAll(() => {
    if (key === undefined) delete process.env.CREDS_KEY;
    else process.env.CREDS_KEY = key;
  });

  const signIn = async (
    complete: keyof Pick<typeof flows, 'completeFlowIfCurrent' | 'settleFlowIfCurrent'>,
  ) => {
    await flows.initFlowIfCurrent('flow', 'mcp_oauth', metadata, null);
    const open = await flows.getFlowState('flow', 'mcp_oauth');
    await flows.claimCallback('flow', open!);
    return flows[complete]('flow', 'mcp_oauth', open!.createdAt, 'state-1', tokens);
  };

  it.each(['completeFlowIfCurrent', 'settleFlowIfCurrent'] as const)(
    'holds no credential, and gives the web process all of them back (%s)',
    async (complete) => {
      await expect(signIn(complete)).resolves.toBe('updated');
      expect(stored()).not.toMatch(/-secret/);
      const flow = await flows.getFlowState('flow', 'mcp_oauth');
      expect(flow).toMatchObject({ status: 'COMPLETED', metadata, result: tokens });
      expect(flow!.result).toEqual(tokens);
    },
  );

  it('is sealed by a plain start and completion as well', async () => {
    await flows.initFlow('flow', 'mcp_oauth', metadata);
    await flows.completeFlow('flow', 'mcp_oauth', tokens);
    await expect(
      flows.createFlowWithHandler('reader', 'mcp_get_tokens', async () => tokens),
    ).resolves.toEqual(tokens);
    expect(stored()).not.toMatch(/-secret/);
  });

  describe('in a process without the key', () => {
    it('says how far the sign-in is, without its credentials', async () => {
      await signIn('completeFlowIfCurrent');
      delete process.env.CREDS_KEY;
      const flow = await flows.getFlowState('flow', 'mcp_oauth');
      expect(flow).toMatchObject({
        status: 'COMPLETED',
        metadata: { state: 'state-1', authorizationUrl: metadata.authorizationUrl },
        result: { publication_generation: 'generation-1', credential_set_id: 'set-1' },
      });
      expect(JSON.stringify(flow)).not.toMatch(/-secret/);
    });

    it('keeps what is sealed when it ends the flow', async () => {
      await flows.initFlow('flow', 'mcp_oauth', metadata);
      delete process.env.CREDS_KEY;
      await flows.failFlow('flow', 'mcp_oauth', 'declined');
      process.env.CREDS_KEY = 'ab'.repeat(32);
      await expect(flows.getFlowState('flow', 'mcp_oauth')).resolves.toMatchObject({
        status: 'FAILED',
        metadata,
      });
    });

    it('stores no credential in the clear', async () => {
      delete process.env.CREDS_KEY;
      await expect(flows.initFlow('flow', 'mcp_oauth', metadata)).rejects.toThrow('cannot seal');
      expect(store.size).toBe(0);
    });
  });

  it('reads a flow that was stored before it was sealed', async () => {
    const before = new FlowStateManager<MCPOAuthTokens | null>(new Keyv({ store }), {
      ttl: 60_000,
      ci: true,
    });
    await before.initFlow('flow', 'mcp_oauth', metadata);
    await expect(flows.getFlowState('flow', 'mcp_oauth')).resolves.toMatchObject({ metadata });
  });

  it('starts anew where the credentials cannot be opened any more', async () => {
    await signIn('completeFlowIfCurrent');
    for (const [name, value] of store) {
      store.set(name, value.replace(/"sealed":"[^"]+"/g, '"sealed":"replaced-key"'));
    }
    await expect(flows.getFlowState('flow', 'mcp_oauth')).resolves.toBeNull();
    expect(store.size).toBe(0);
    await expect(flows.initFlowIfCurrent('flow', 'mcp_oauth', metadata, null)).resolves.toBe(true);
  });
});
