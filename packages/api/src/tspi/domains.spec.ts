import { generateKeyPairSync } from 'crypto';
import type { TspiActionDeps } from './actions';
import { addTspiWebDomain, listTspiWebDomains, updateTspiWebDomain } from './domains';
import { createTspiBrainClient, TspiBrainError } from './brainClient';
import { resetTspiMcpTokenCache } from '../auth/tspiMcpToken';
import { tspiActionError } from './actions';

const { privateKey } = generateKeyPairSync('ed25519');
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const user = { id: '66a1b2c3d4e5f60718293a4b', tspiRole: 'clinician' };

const claims = (token: string) =>
  JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as Record<string, unknown>;

interface Sent {
  method: string;
  url: string;
  token: string;
  body: unknown;
}

/** A fake Brain: records each JSON request and answers with `response`. */
function fakeBrain(status: number, response: unknown) {
  const sent: Sent[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    sent.push({
      method: init.method ?? 'GET',
      url,
      token: headers.Authorization.replace('Bearer ', ''),
      body: init.body ? JSON.parse(init.body as string) : undefined,
    });
    return new Response(JSON.stringify(response), { status });
  }) as unknown as typeof fetch;
  const deps: TspiActionDeps = {
    ownsConversation: async () => false,
    brain: (u, cnv) =>
      createTspiBrainClient(u, { baseUrl: 'https://brain.test', conversationId: cnv, fetch: impl }),
  };
  return { sent, deps };
}

const ROW = {
  id: 'd-1',
  domain: 'who.int',
  label: 'WHO',
  active: true,
  row_version: 2,
  updated_at: '2026-12-20T10:00:00+00:00',
  created_by: 'u-1',
};

beforeEach(() => {
  process.env.TSPI_MCP_JWT_PRIVATE_KEY_BASE64 = Buffer.from(PEM).toString('base64');
  delete process.env.TSPI_MCP_JWT_AUDIENCE;
  delete process.env.TSPI_BRAIN_JWT_AUDIENCE;
  resetTspiMcpTokenCache();
});

describe('listTspiWebDomains', () => {
  it('calls the Brain as the user, with no conversation, and maps the answer', async () => {
    const { sent, deps } = fakeBrain(200, {
      domains: [ROW],
      effective: ['who.int'],
      source: 'database',
      environment_default: ['who.int', 'nice.org.uk'],
      web_search_enabled: true,
      site_search_enabled: false,
      note: 'ignored',
    });
    const out = await listTspiWebDomains(user, deps);
    expect(out).toEqual({
      domains: [
        {
          id: 'd-1',
          domain: 'who.int',
          label: 'WHO',
          active: true,
          rowVersion: 2,
          updatedAt: '2026-12-20T10:00:00+00:00',
        },
      ],
      effective: ['who.int'],
      source: 'database',
      environmentDefault: ['who.int', 'nice.org.uk'],
      webSearchEnabled: true,
      siteSearchEnabled: false,
    });
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toBe('https://brain.test/api/v2/web/domains');
    expect(claims(sent[0].token)).not.toHaveProperty('cnv');
  });
});

describe('addTspiWebDomain', () => {
  it('posts the trimmed domain and label', async () => {
    const { sent, deps } = fakeBrain(201, { ...ROW, domain: 'fda.gov', label: 'FDA' });
    const out = await addTspiWebDomain(user, { domain: ' fda.gov ', label: ' FDA ' }, deps);
    expect(out.domain).toBe('fda.gov');
    expect(sent[0]).toMatchObject({
      method: 'POST',
      url: 'https://brain.test/api/v2/web/domains',
      body: { domain: 'fda.gov', label: 'FDA' },
    });
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['blank', '   '],
    ['not text', 42],
    ['too long', 'x'.repeat(301)],
  ])('refuses a %s domain before the Brain', async (_case, domain) => {
    const { sent, deps } = fakeBrain(201, ROW);
    await expect(addTspiWebDomain(user, { domain }, deps)).rejects.toMatchObject({
      code: 'invalid',
      problem: 'invalid_domain',
    });
    expect(sent).toHaveLength(0);
  });

  it("passes on the Brain's refusal code", async () => {
    const { deps } = fakeBrain(409, { code: 'WORKFLOW_CONFLICT', error: 'domain_exists' });
    const error = await addTspiWebDomain(user, { domain: 'who.int' }, deps).catch((e) => e);
    expect(error).toBeInstanceOf(TspiBrainError);
    expect(tspiActionError(error)).toEqual({ status: 409, body: { error: 'WORKFLOW_CONFLICT' } });
  });

  it('maps a forbidden Brain answer to 403', async () => {
    const { deps } = fakeBrain(403, { code: 'FORBIDDEN' });
    const error = await addTspiWebDomain(user, { domain: 'who.int' }, deps).catch((e) => e);
    expect(tspiActionError(error).status).toBe(403);
  });
});

describe('updateTspiWebDomain', () => {
  it('patches the encoded domain with only what changes', async () => {
    const { sent, deps } = fakeBrain(200, { ...ROW, active: false });
    const out = await updateTspiWebDomain(user, { domain: 'who.int', active: false }, deps);
    expect(out.active).toBe(false);
    expect(sent[0]).toMatchObject({
      method: 'PATCH',
      url: 'https://brain.test/api/v2/web/domains/who.int',
      body: { active: false },
    });
  });

  it('refuses an empty or malformed change', async () => {
    const { sent, deps } = fakeBrain(200, ROW);
    await expect(updateTspiWebDomain(user, { domain: 'who.int' }, deps)).rejects.toMatchObject({
      code: 'invalid',
    });
    await expect(
      updateTspiWebDomain(user, { domain: 'who.int', active: 'no' }, deps),
    ).rejects.toMatchObject({ code: 'invalid' });
    expect(sent).toHaveLength(0);
  });
});
