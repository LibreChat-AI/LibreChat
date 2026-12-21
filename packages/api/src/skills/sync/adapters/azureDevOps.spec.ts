import { skillSyncGitHubSourceSchema } from 'librechat-data-provider';
import type { SkillSyncGitHubSourceConfig } from 'librechat-data-provider';
import type { RepoCommit } from './types';
import { createAzureDevOpsRepoAdapter } from './azureDevOps';

const REPO_BASE = 'https://dev.azure.com/mintec/Data%20Platform/_apis/git/repositories/skills';

function response(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    arrayBuffer: async () => {
      const buffer = Buffer.from(String(body));
      return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
    },
  } as unknown as Response;
}

function createSource(
  overrides: Partial<SkillSyncGitHubSourceConfig> = {},
): SkillSyncGitHubSourceConfig {
  return {
    id: 'expana-skills',
    provider: 'azure-devops',
    owner: 'mintec',
    project: 'Data Platform',
    repo: 'skills',
    ref: 'main',
    paths: ['skills'],
    token: '${ADO_TOKEN}',
    ...overrides,
  };
}

function createAdapter(fetchFn: typeof fetch, source = createSource()) {
  return createAzureDevOpsRepoAdapter({ source, token: 'secret', fetchFn });
}

function urlOf(call: unknown[]): URL {
  return new URL(String(call[0]));
}

const commit: RepoCommit = { id: 'commit-sha', treeId: 'root-tree' };
const sha = 'a'.repeat(40);

describe('createAzureDevOpsRepoAdapter', () => {
  describe('resolveCommit', () => {
    it('resolves a branch name through refs, then reads the commit tree', async () => {
      const fetchFn = jest.fn(async (url: string) =>
        url.includes('/refs?')
          ? response({
              value: [
                { name: 'refs/heads/main-old', objectId: 'b'.repeat(40) },
                { name: 'refs/heads/main', objectId: sha },
              ],
            })
          : response({ commitId: sha, treeId: 'root-tree' }),
      ) as unknown as typeof fetch;

      await expect(createAdapter(fetchFn).resolveCommit()).resolves.toEqual({
        id: sha,
        treeId: 'root-tree',
      });
      const calls = (fetchFn as unknown as jest.Mock).mock.calls;
      const refsUrl = urlOf(calls[0]);
      expect(`${refsUrl.origin}${refsUrl.pathname}`).toBe(`${REPO_BASE}/refs`);
      expect(refsUrl.searchParams.get('filter')).toBe('heads/main');
      expect(refsUrl.searchParams.get('peelTags')).toBe('true');
      expect(refsUrl.searchParams.get('api-version')).toBe('7.1');
      expect(urlOf(calls[1]).pathname).toBe(
        `/mintec/Data%20Platform/_apis/git/repositories/skills/commits/${sha}`,
      );
      expect(calls[0][1]).toEqual({
        headers: {
          Authorization: `Basic ${Buffer.from(':secret').toString('base64')}`,
          'User-Agent': 'LibreChat-Skill-Sync',
          'X-TFS-FedAuthRedirect': 'Suppress',
        },
        redirect: 'manual',
      });
    });

    it('falls back to tags and uses the peeled commit of an annotated tag', async () => {
      const fetchFn = jest.fn(async (url: string) => {
        const filter = new URL(url).searchParams.get('filter');
        if (filter === 'heads/v1') {
          return response({ value: [] });
        }
        if (filter === 'tags/v1') {
          return response({
            value: [{ name: 'refs/tags/v1', objectId: 'tag-object', peeledObjectId: sha }],
          });
        }
        return response({ commitId: sha, treeId: 'root-tree' });
      }) as unknown as typeof fetch;

      await createAdapter(fetchFn, createSource({ ref: 'v1' })).resolveCommit();
      expect(urlOf((fetchFn as unknown as jest.Mock).mock.calls[2]).pathname).toMatch(
        new RegExp(`/commits/${sha}$`),
      );
    });

    it('uses a commit SHA ref directly', async () => {
      const fetchFn = jest.fn(async () =>
        response({ commitId: sha, treeId: 'root-tree' }),
      ) as unknown as typeof fetch;

      await createAdapter(fetchFn, createSource({ ref: sha })).resolveCommit();
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });

    it('reports a ref that matches nothing', async () => {
      const fetchFn = jest.fn(async () => response({ value: [] })) as unknown as typeof fetch;

      await expect(createAdapter(fetchFn).resolveCommit()).rejects.toMatchObject({
        code: 'AZURE_DEVOPS_NOT_FOUND',
      });
    });
  });

  describe('fetchTreeEntries', () => {
    it('walks to the configured path, then lists it recursively with repo-root paths', async () => {
      const fetchFn = jest.fn(async (url: string) => {
        const parsed = new URL(url);
        if (parsed.pathname.endsWith('/trees/root-tree')) {
          return response({
            objectId: 'root-tree',
            treeEntries: [
              { objectId: 'readme', relativePath: 'skills.md', gitObjectType: 'blob', size: 3 },
              { objectId: 'skills-tree', relativePath: 'skills', gitObjectType: 'tree', size: 36 },
            ],
          });
        }
        return response({
          objectId: 'skills-tree',
          treeEntries: [
            { objectId: 'dm', relativePath: 'data-map', gitObjectType: 'tree', size: 36 },
            {
              objectId: 'dm-md',
              relativePath: 'data-map/SKILL.md',
              gitObjectType: 'blob',
              size: 12,
            },
            { objectId: 'sub', relativePath: 'vendored', gitObjectType: 'commit' },
          ],
        });
      }) as unknown as typeof fetch;

      const entries = await createAdapter(fetchFn).fetchTreeEntries(commit, {
        pathPrefix: '/skills/',
        assertNotCancelled: () => undefined,
      });

      expect(entries).toEqual([
        { path: 'skills/data-map', type: 'tree', id: 'dm', size: 36 },
        { path: 'skills/data-map/SKILL.md', type: 'blob', id: 'dm-md', size: 12 },
        { path: 'skills/vendored', type: 'submodule', id: 'sub', size: undefined },
      ]);
      const calls = (fetchFn as unknown as jest.Mock).mock.calls;
      expect(urlOf(calls[0]).searchParams.get('recursive')).toBe('false');
      expect(urlOf(calls[1]).pathname).toMatch(/\/trees\/skills-tree$/);
      expect(urlOf(calls[1]).searchParams.get('recursive')).toBe('true');
    });

    it('lists from the root tree when no path is configured', async () => {
      const fetchFn = jest.fn(async () =>
        response({
          objectId: 'root-tree',
          treeEntries: [
            { objectId: 'md', relativePath: 'SKILL.md', gitObjectType: 'blob', size: 1 },
          ],
        }),
      ) as unknown as typeof fetch;

      const entries = await createAdapter(fetchFn).fetchTreeEntries(commit, {
        pathPrefix: '',
        assertNotCancelled: () => undefined,
      });
      expect(entries).toEqual([{ path: 'SKILL.md', type: 'blob', id: 'md', size: 1 }]);
    });

    it('reports a configured path that no tree segment matches', async () => {
      const fetchFn = jest.fn(async () =>
        response({ objectId: 'root-tree', treeEntries: [] }),
      ) as unknown as typeof fetch;

      await expect(
        createAdapter(fetchFn).fetchTreeEntries(commit, {
          pathPrefix: 'skills',
          assertNotCancelled: () => undefined,
        }),
      ).rejects.toMatchObject({ code: 'AZURE_DEVOPS_PATH_NOT_FOUND' });
    });
  });

  describe('fetchFileContent', () => {
    it('downloads raw blob bytes', async () => {
      const fetchFn = jest.fn(async () => response('# skill')) as unknown as typeof fetch;

      const buffer = await createAdapter(fetchFn).fetchFileContent(commit, {
        path: 'skills/data-map/SKILL.md',
        type: 'blob',
        id: 'dm-md',
        size: 7,
      });
      expect(buffer.toString()).toBe('# skill');
      const url = urlOf((fetchFn as unknown as jest.Mock).mock.calls[0]);
      expect(url.pathname).toMatch(/\/blobs\/dm-md$/);
      expect(url.searchParams.get('$format')).toBe('octetstream');
    });
  });

  describe('entra authentication', () => {
    const entra = {
      tenantId: '11111111-1111-4111-8111-111111111111',
      clientId: '22222222-2222-4222-8222-222222222222',
    };

    it('mints one client-credentials token for Azure DevOps and sends it as a bearer', async () => {
      const fetchFn = jest.fn(async (url: string) => {
        if (url.startsWith('https://login.microsoftonline.com/')) {
          return response({ access_token: 'entra-token' });
        }
        return response({ commitId: sha, treeId: 'root-tree' });
      }) as unknown as typeof fetch;
      const adapter = createAdapter(fetchFn, createSource({ ref: sha, entra }));

      await adapter.resolveCommit();
      await adapter.resolveCommit();

      const calls = (fetchFn as unknown as jest.Mock).mock.calls;
      expect(calls).toHaveLength(3);
      expect(calls[0][0]).toBe(
        `https://login.microsoftonline.com/${entra.tenantId}/oauth2/v2.0/token`,
      );
      const body = new URLSearchParams(calls[0][1].body);
      expect(Object.fromEntries(body)).toEqual({
        grant_type: 'client_credentials',
        client_id: entra.clientId,
        client_secret: 'secret',
        scope: '499b84ac-1321-427f-aa17-267ca6975798/.default',
      });
      expect(calls[1][1].headers.Authorization).toBe('Bearer entra-token');
    });

    it('classifies a rejected client secret as an auth failure', async () => {
      const fetchFn = jest.fn(async () => response({}, 401)) as unknown as typeof fetch;

      await expect(
        createAdapter(fetchFn, createSource({ ref: sha, entra })).resolveCommit(),
      ).rejects.toMatchObject({ code: 'AZURE_DEVOPS_AUTH_FAILED' });
    });
  });

  describe('error classification', () => {
    it.each([
      [401, 'AZURE_DEVOPS_AUTH_FAILED'],
      [403, 'AZURE_DEVOPS_AUTH_FAILED'],
      [203, 'AZURE_DEVOPS_AUTH_FAILED'],
      [302, 'AZURE_DEVOPS_AUTH_FAILED'],
      [404, 'AZURE_DEVOPS_NOT_FOUND'],
      [429, 'AZURE_DEVOPS_RATE_LIMITED'],
      [500, 'AZURE_DEVOPS_REQUEST_FAILED'],
    ])('maps HTTP %i to %s', async (status, code) => {
      const fetchFn = jest.fn(async () =>
        status === 203
          ? ({ ok: true, status, json: async () => ({}) } as unknown as Response)
          : response({}, status),
      ) as unknown as typeof fetch;

      await expect(
        createAdapter(fetchFn, createSource({ ref: sha })).resolveCommit(),
      ).rejects.toMatchObject({ code });
    });

    it('reports a transport failure without leaking the underlying error', async () => {
      const fetchFn = jest.fn(async () => {
        throw new Error('getaddrinfo ENOTFOUND secret-host');
      }) as unknown as typeof fetch;

      await expect(
        createAdapter(fetchFn, createSource({ ref: sha })).resolveCommit(),
      ).rejects.toMatchObject({
        code: 'AZURE_DEVOPS_REQUEST_FAILED',
        message: 'Azure DevOps request failed before receiving a response',
      });
    });
  });
});

describe('skillSyncGitHubSourceSchema for Azure DevOps', () => {
  const base = {
    id: 'expana-skills',
    provider: 'azure-devops',
    owner: 'mintec',
    project: 'Data Platform',
    repo: 'skills',
    paths: ['skills'],
    token: '${ADO_TOKEN}',
  };

  it('accepts an Azure DevOps source with an Entra app', () => {
    const parsed = skillSyncGitHubSourceSchema.safeParse({
      ...base,
      entra: {
        tenantId: '11111111-1111-4111-8111-111111111111',
        clientId: '22222222-2222-4222-8222-222222222222',
      },
    });
    expect(parsed.success).toBe(true);
  });

  it('requires a project', () => {
    const { project: _project, ...withoutProject } = base;
    expect(skillSyncGitHubSourceSchema.safeParse(withoutProject).success).toBe(false);
  });

  it('rejects stored credentials, which are GitHub-only', () => {
    const { token: _token, ...withoutToken } = base;
    expect(
      skillSyncGitHubSourceSchema.safeParse({ ...withoutToken, credentialKey: 'stored' }).success,
    ).toBe(false);
  });

  it('rejects Azure DevOps fields on a GitHub source', () => {
    const { provider: _provider, ...github } = base;
    expect(skillSyncGitHubSourceSchema.safeParse(github).success).toBe(false);
  });
});
