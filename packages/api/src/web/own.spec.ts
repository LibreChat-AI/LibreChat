import type { TCustomConfig } from 'librechat-data-provider';
import { getOwnWebSearchFields, loadOwnWebSearchAuth } from './own';

jest.mock('../auth', () => ({
  ...jest.requireActual('../auth'),
  resolveHostnameSSRF: async (host: string) => host === 'inside.example.test',
}));

const config: TCustomConfig['webSearch'] = {
  serperApiKey: '${SERPER_API_KEY}',
  searxngInstanceUrl: '${SEARXNG_INSTANCE_URL}',
  searxngApiKey: '${SEARXNG_API_KEY}',
  firecrawlApiKey: 'made-up-config-key',
  firecrawlApiUrl: 'https://operator.example.test',
  tavilyApiKey: '${TAVILY_API_KEY}',
  tavilySearchUrl: '${TAVILY_SEARCH_URL}',
  keenableApiKey: '${KEENABLE_API_KEY}',
  keenableApiUrl: '${KEENABLE_API_URL}',
  jinaApiKey: '${JINA_API_KEY}',
  cohereApiKey: '${COHERE_API_KEY}',
};
const deployment = 'made-up-deployment-key';
/** The variables of the deployment. They are handed in, and the process itself has none of them. */
let env: Record<string, string>;

beforeEach(() => {
  env = { SEARXNG_INSTANCE_URL: 'https://operator-search.example.test' };
  for (const name of ['SERPER', 'SEARXNG', 'TAVILY', 'KEENABLE', 'JINA', 'COHERE']) {
    env[`${name}_API_KEY`] = deployment;
  }
});

const ofAgent = (values: Record<string, string>, settings = config) =>
  loadOwnWebSearchAuth({
    owner: { kind: 'agent', values },
    userId: 'user-1',
    config: settings,
    env,
  });

describe('web search with keys of its own', () => {
  it('holds no key and no address of the deployment', async () => {
    const { authenticated, authResult } = await ofAgent({
      serperApiKey: 'made-up-serper',
      firecrawlApiKey: 'made-up-firecrawl',
      cohereApiKey: 'made-up-cohere',
    });
    expect(authenticated).toBe(true);
    expect(authResult).toMatchObject({
      searchProvider: 'serper',
      scraperProvider: 'firecrawl',
      rerankerType: 'cohere',
      serperApiKey: 'made-up-serper',
      firecrawlApiKey: 'made-up-firecrawl',
      cohereApiKey: 'made-up-cohere',
    });
    const text = JSON.stringify(authResult);
    expect(text).not.toContain(deployment);
    expect(text).not.toContain('made-up-config-key');
    expect(text).not.toContain('operator');
  });

  it.each([
    ['set in the configuration', 'v1'],
    ['set as a variable', '${FIRECRAWL_VERSION}'],
  ])('keeps the version of the service that the deployment has %s', async (_name, version) => {
    env.FIRECRAWL_VERSION = 'v1';
    const settings = { ...config, firecrawlVersion: version };
    const keys = { serperApiKey: 'a-key', firecrawlApiKey: 'b-key' };
    await expect(ofAgent(keys, settings)).resolves.toMatchObject({
      authenticated: true,
      authResult: { firecrawlVersion: 'v1' },
    });
    const person = await loadOwnWebSearchAuth({
      owner: { kind: 'user', read: async (name) => (/SERPER|FIRECRAWL/.test(name) ? 'key' : null) },
      userId: 'user-1',
      config: { ...settings, firecrawlApiKey: '${FIRECRAWL_API_KEY}' },
      env,
    });
    expect(person.authResult.firecrawlVersion).toBe('v1');
  });

  it('keeps the search library from reading a key of the deployment', async () => {
    const { authResult } = await ofAgent({ serperApiKey: 'a-key', firecrawlApiKey: 'b-key' });
    expect(authResult).toMatchObject({
      searxngApiKey: '',
      tavilyApiKey: '',
      keenableApiKey: '',
      jinaApiKey: '',
      cohereApiKey: '',
    });
  });

  it('refuses an address inside the network, whatever the deployment has set', async () => {
    env.KEENABLE_API_URL = 'https://operator-keenable.example.test';
    const { authenticated, gaps } = await ofAgent({
      searchProvider: 'keenable',
      scraperProvider: 'keenable',
      keenableApiUrl: 'http://inside.example.test',
    });
    expect(authenticated).toBe(false);
    expect(gaps).toContainEqual(
      expect.objectContaining({ field: 'keenableApiUrl', reason: 'rejected' }),
    );
  });

  it('keeps to the services that the deployment chose', async () => {
    const { authenticated } = await ofAgent(
      { searchProvider: 'serper', serperApiKey: 'a-key', firecrawlApiKey: 'b-key' },
      { ...config, searchProvider: 'tavily' } as TCustomConfig['webSearch'],
    );
    expect(authenticated).toBe(false);
  });

  it('takes a Tavily address only where the deployment asks people for one', async () => {
    const values = {
      searchProvider: 'tavily',
      tavilyApiKey: 'made-up-tavily',
      tavilySearchUrl: 'https://search.example.test',
      firecrawlApiKey: 'b-key',
    };
    const closed = await ofAgent(values);
    expect(closed.authResult).not.toHaveProperty('tavilySearchUrl');
    env.TAVILY_SEARCH_URL = 'user_provided';
    const open = await ofAgent(values);
    expect(open.authResult).toMatchObject({
      tavilyApiKey: 'made-up-tavily',
      tavilySearchUrl: 'https://search.example.test',
    });
  });

  it('reads what a person saved, and never what the deployment has', async () => {
    const saved: Record<string, string> = {
      SERPER_API_KEY: 'made-up-person-serper',
      KEENABLE_API_KEY: 'made-up-person-keenable',
      LIBRECHAT_WEB_SEARCH_SCRAPER: 'keenable',
    };
    const { authenticated, authResult } = await loadOwnWebSearchAuth({
      owner: { kind: 'user', read: async (name) => saved[name] ?? null },
      userId: 'user-1',
      config,
      env,
    });
    expect(authenticated).toBe(true);
    expect(authResult).toMatchObject({
      serperApiKey: 'made-up-person-serper',
      scraperProvider: 'keenable',
      keenableApiKey: 'made-up-person-keenable',
    });
    expect(JSON.stringify(authResult)).not.toContain(deployment);
  });
});

describe('what an editor can fill in', () => {
  const names = (settings: TCustomConfig['webSearch']) =>
    getOwnWebSearchFields(settings, env).map(({ name }) => name);

  it('leaves out what the deployment decides', () => {
    expect(names(config)).toEqual(
      expect.arrayContaining(['searchProvider', 'serperApiKey', 'firecrawlApiUrl']),
    );
    expect(names(config)).not.toContain('tavilySearchUrl');
    expect(names(config)).not.toContain('firecrawlVersion');
    const pinned = names({ ...config, searchProvider: 'tavily' } as TCustomConfig['webSearch']);
    expect(pinned).toContain('tavilyApiKey');
    expect(pinned).not.toContain('searchProvider');
    expect(pinned).not.toContain('searxngInstanceUrl');
  });

  it('marks keys as secret, and addresses and choices as none', () => {
    const fields = new Map(getOwnWebSearchFields(config, env).map((field) => [field.name, field]));
    expect(fields.get('serperApiKey')?.sensitive).toBe(true);
    expect(fields.get('firecrawlApiUrl')?.sensitive).toBe(false);
    expect(fields.get('searchProvider')?.sensitive).toBe(false);
  });
});
