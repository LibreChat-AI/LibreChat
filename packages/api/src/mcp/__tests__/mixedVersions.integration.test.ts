import { Keyv } from 'keyv';
import type { IUser } from '@librechat/data-schemas';
import type { MCPOAuthFlowMetadata, MCPOAuthTokens } from '~/mcp/oauth';
import type { OAuthTestServer } from './helpers/oauthTestServer';
import { InMemoryTokenStore, createOAuthMCPServer } from './helpers/oauthTestServer';
import { resetHardenedOAuthFetchDispatchers } from '~/mcp/oauth/hardenedFetch';
import { MCPConnectionFactory } from '~/mcp/MCPConnectionFactory';
import { MCPOAuthHandler, MCPTokenStorage } from '~/mcp/oauth';
import { createMCPFlowSeal } from '~/mcp/oauth/seal';
import { FlowStateManager } from '~/flow/manager';
import { MCPConnection } from '~/mcp/connection';
import { createSealer } from '~/crypto/sealer';

/**
 * A rolling update: two replicas share the store of the flows. The newer one seals the credentials
 * in it, the older one knows nothing of the seal.
 */

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { debug: jest.fn(), warn: jest.fn(), error: jest.fn(), info: jest.fn() },
  encryptV2: jest.fn(async (value: string) => `enc:${value}`),
  decryptV2: jest.fn(async (value: string) => value.replace(/^enc:/, '')),
}));

const SERVER = 'notes';
const USER_ID = 'user-1';
const FLOW_ID = MCPOAuthHandler.generateFlowId(USER_ID, SERVER);

type Flows = FlowStateManager<MCPOAuthTokens>;

describe('replicas of two versions during an update', () => {
  let oauth: OAuthTestServer;
  let store: InMemoryTokenStore;
  let states: Map<string, string>;
  let older: Flows;
  let newer: Flows;
  let connections: MCPConnection[];

  beforeEach(async () => {
    MCPConnection.clearCooldown(SERVER);
    oauth = await createOAuthMCPServer({ issueRefreshTokens: true });
    store = new InMemoryTokenStore();
    states = new Map();
    connections = [];
    const options = { ttl: 60_000, ci: true, retainedFailureTypes: ['mcp_oauth'] };
    const make = (more: object): Flows =>
      new FlowStateManager(new Keyv({ store: states }), { ...options, ...more });
    older = make({});
    const sealer = createSealer({
      key: 'key',
      encrypt: async (text) => Buffer.from(text).toString('base64'),
      decrypt: async (sealed) => Buffer.from(sealed, 'base64').toString('utf8'),
    });
    newer = make({ seal: createMCPFlowSeal(sealer) });
  });

  afterEach(async () => {
    for (const connection of connections) {
      connection.removeAllListeners();
      await connection.disconnect().catch(() => undefined);
    }
    resetHardenedOAuthFetchDispatchers();
    await oauth.close();
  });

  /** Connects on one replica. `person` gets the address where the person signs in. */
  async function connect(flowManager: Flows, person = async (_url: string) => {}) {
    const links: string[] = [];
    const connection = await MCPConnectionFactory.create(
      {
        serverName: SERVER,
        serverConfig: {
          type: 'streamable-http',
          url: oauth.url,
          requiresOAuth: true,
          initTimeout: 10_000,
        },
        allowedAddresses: [`127.0.0.1:${oauth.port}`],
      },
      {
        flowManager,
        useOAuth: true,
        returnOnOAuth: false,
        user: { id: USER_ID } as IUser,
        tokenMethods: { ...store, replaceTokenIfCurrent: jest.fn() },
        oauthStart: async (url: string) => {
          links.push(url);
          setTimeout(() => void person(url).catch(() => undefined), 20);
        },
      },
    );
    connections.push(connection);
    return { connection, links };
  }

  /** The provider sends the person back, and this replica answers. */
  async function callback(flowManager: Flows, url: string): Promise<void> {
    const response = await fetch(url, { redirect: 'manual' });
    const back = new URL(response.headers.get('location') ?? '');
    const flow = await flowManager.getFlowState(FLOW_ID, 'mcp_oauth');
    const metadata = flow?.metadata as MCPOAuthFlowMetadata;
    if (metadata.state !== back.searchParams.get('state')) throw new Error('invalid_state');
    const code = back.searchParams.get('code') ?? '';
    await MCPOAuthHandler.completeOAuthFlow(FLOW_ID, code, flowManager, {}, (tokens) =>
      MCPTokenStorage.storeTokens({
        ...store,
        tokens,
        userId: USER_ID,
        serverName: SERVER,
        clientInfo: metadata.clientInfo,
        metadata: MCPOAuthHandler.buildStoredClientMetadata(
          metadata.metadata,
          metadata.resourceMetadata,
          metadata.serverUrl,
          metadata.clientSource,
        ),
      }),
    );
  }

  /** The tokens the replicas share for a moment, as they are stored. */
  const shared = () =>
    [...states].filter(([name]) => name.includes('mcp_get_tokens')).map(([, value]) => value);

  /** The server refuses the access token, and no renewal helps: the person has to sign in again. */
  function forget(): void {
    MCPConnection.clearCooldown(SERVER);
    oauth.issuedTokens.clear();
    oauth.issuedRefreshTokens.clear();
  }

  const signIn = (flows: Flows) => connect(flows, (url) => callback(flows, url));
  const stored = () => structuredClone(store.getAll());
  const redeemed = () => oauth.tokenRequests.map(({ grantType }) => grantType);

  it('leaves the stored tokens alone when the older reads tokens the newer sealed', async () => {
    await signIn(newer);
    await newer.deleteFlow(FLOW_ID, 'mcp_oauth');
    await connect(newer);
    expect(shared()).toEqual([expect.stringContaining('"sealed"')]);
    expect(shared().join()).not.toContain('access_token"');
    const before = stored();

    await expect(connect(older)).rejects.toMatchObject({ name: 'MCPTokenStorageUnavailableError' });

    expect(stored()).toEqual(before);
    const { connection, links } = await connect(older);
    expect(await connection.isConnected()).toBe(true);
    expect(links).toEqual([]);
    expect(stored()).toEqual(before);
    expect(redeemed()).toEqual(['authorization_code']);
  });

  it('fails one sign-in when the older answers the callback of the newer', async () => {
    await signIn(older);
    forget();
    let before = stored();
    const waiting = connect(newer, async (url) => {
      before = stored();
      await expect(callback(older, url)).rejects.toThrow('Invalid flow metadata');
    });

    await expect(waiting).rejects.toThrow();

    expect(redeemed().filter((grant) => grant === 'authorization_code')).toHaveLength(1);
    expect(stored()).toEqual(before);
    MCPConnection.clearCooldown(SERVER);
    /* What the newer read before is still shared, which is the case above. */
    await newer.deleteFlow(FLOW_ID, 'mcp_get_tokens');
    const { connection } = await signIn(older);
    expect(await connection.isConnected()).toBe(true);
  });

  it('stores the tokens when the newer answers the callback of the older', async () => {
    await expect(connect(older, (url) => callback(newer, url))).rejects.toThrow();

    const before = stored();
    expect(before.map(({ type }) => type)).toContain('mcp_oauth');
    const { connection, links } = await connect(older);
    expect(await connection.isConnected()).toBe(true);
    expect(links).toEqual([]);
    expect(stored()).toEqual(before);
  });

  it('gives the person a link of its own when the older finds a sign-in of the newer', async () => {
    let first = '';
    const waiting = connect(newer, async (url) => {
      first = url;
    }).catch((error: Error) => error);
    while (!first) await new Promise((resolve) => setTimeout(resolve, 10));

    const { connection, links } = await signIn(older);

    expect(await connection.isConnected()).toBe(true);
    expect(links).toHaveLength(1);
    expect(links[0]).not.toBe(first);
    const before = stored();
    await expect(callback(newer, first)).rejects.toThrow('invalid_state');
    expect(stored()).toEqual(before);
    const outcome = await waiting;
    if (!(outcome instanceof Error)) expect(await outcome.connection.isConnected()).toBe(true);
  });
});
