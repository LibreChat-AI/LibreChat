import type { SkillSyncGitHubSourceConfig } from 'librechat-data-provider';
import type {
  RepoCommit,
  RepoTreeEntry,
  GitRepoAdapter,
  AssertNotCancelled,
  RepoTreeEntryType,
  FetchTreeEntriesParams,
} from './types';
import { normalizeRepoPath } from '../path';
import { SkillSyncError } from '../errors';

const AZURE_DEVOPS_API_BASE = 'https://dev.azure.com';
const AZURE_DEVOPS_API_VERSION = '7.1';
/** Well-known Entra resource id of Azure DevOps. */
const AZURE_DEVOPS_RESOURCE_SCOPE = '499b84ac-1321-427f-aa17-267ca6975798/.default';
const ENTRA_TOKEN_BASE = 'https://login.microsoftonline.com';
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/i;

type FetchFn = typeof fetch;

type AzureDevOpsTreeEntry = {
  objectId: string;
  relativePath: string;
  gitObjectType: string;
  size?: number;
};

type AzureDevOpsTreeResponse = {
  objectId: string;
  treeEntries: AzureDevOpsTreeEntry[];
};

type AzureDevOpsCommitResponse = {
  commitId: string;
  treeId: string;
};

type AzureDevOpsRefsResponse = {
  value: Array<{ name: string; objectId: string; peeledObjectId?: string }>;
};

export type AzureDevOpsRepoAdapterConfig = {
  source: SkillSyncGitHubSourceConfig;
  /** A PAT, or the client secret of `source.entra` when set. */
  token: string;
  fetchFn: FetchFn;
};

function requestFailed(): never {
  throw new SkillSyncError(
    'AZURE_DEVOPS_REQUEST_FAILED',
    'Azure DevOps request failed before receiving a response',
  );
}

async function mintEntraToken(params: {
  fetchFn: FetchFn;
  tenantId: string;
  clientId: string;
  clientSecret: string;
}): Promise<string> {
  let response: Response;
  try {
    response = await params.fetchFn(
      `${ENTRA_TOKEN_BASE}/${encodeURIComponent(params.tenantId)}/oauth2/v2.0/token`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: params.clientId,
          client_secret: params.clientSecret,
          scope: AZURE_DEVOPS_RESOURCE_SCOPE,
        }).toString(),
      },
    );
  } catch {
    return requestFailed();
  }
  if (!response.ok) {
    throw new SkillSyncError(
      'AZURE_DEVOPS_AUTH_FAILED',
      `Entra token request failed with HTTP ${response.status}`,
    );
  }
  const body = (await response.json()) as { access_token?: unknown };
  if (typeof body.access_token !== 'string' || !body.access_token) {
    throw new SkillSyncError(
      'AZURE_DEVOPS_AUTH_FAILED',
      'Entra token response had no access token',
    );
  }
  return body.access_token;
}

function toRepoTreeEntryType(type: string): RepoTreeEntryType {
  if (type === 'blob' || type === 'tree') {
    return type;
  }
  return 'submodule';
}

export function createAzureDevOpsRepoAdapter(config: AzureDevOpsRepoAdapterConfig): GitRepoAdapter {
  const { source, token, fetchFn } = config;
  if (!source.project) {
    throw new SkillSyncError('AZURE_DEVOPS_NOT_FOUND', 'Azure DevOps source has no project');
  }
  const repoBase = `${AZURE_DEVOPS_API_BASE}/${encodeURIComponent(source.owner)}/${encodeURIComponent(
    source.project,
  )}/_apis/git/repositories/${encodeURIComponent(source.repo)}`;

  let authorization: Promise<string> | undefined;
  function getAuthorization(): Promise<string> {
    const entra = source.entra;
    authorization ??= entra
      ? mintEntraToken({
          fetchFn,
          tenantId: entra.tenantId,
          clientId: entra.clientId,
          clientSecret: token,
        }).then((accessToken) => `Bearer ${accessToken}`)
      : Promise.resolve(`Basic ${Buffer.from(`:${token}`).toString('base64')}`);
    return authorization;
  }

  async function request(pathname: string, query: Record<string, string>): Promise<Response> {
    const params = new URLSearchParams({ ...query, 'api-version': AZURE_DEVOPS_API_VERSION });
    const url = `${repoBase}${pathname}?${params.toString()}`;
    const headers = {
      Authorization: await getAuthorization(),
      'User-Agent': 'LibreChat-Skill-Sync',
      // Without this, a rejected credential redirects to an HTML sign-in page instead of a 401.
      'X-TFS-FedAuthRedirect': 'Suppress',
    };
    let response: Response;
    try {
      response = await fetchFn(url, { headers, redirect: 'manual' });
    } catch {
      return requestFailed();
    }
    if (response.ok && response.status !== 203) {
      return response;
    }
    if (response.status === 429) {
      throw new SkillSyncError(
        'AZURE_DEVOPS_RATE_LIMITED',
        'Azure DevOps request failed with HTTP 429',
      );
    }
    if (
      response.status === 401 ||
      response.status === 403 ||
      response.status === 203 ||
      (response.status >= 300 && response.status < 400)
    ) {
      throw new SkillSyncError(
        'AZURE_DEVOPS_AUTH_FAILED',
        `Azure DevOps request failed with HTTP ${response.status}`,
      );
    }
    if (response.status === 404) {
      throw new SkillSyncError(
        'AZURE_DEVOPS_NOT_FOUND',
        'Azure DevOps repository, ref, or path was not found',
      );
    }
    throw new SkillSyncError(
      'AZURE_DEVOPS_REQUEST_FAILED',
      `Azure DevOps request failed with HTTP ${response.status}`,
    );
  }

  async function requestJson<T>(pathname: string, query: Record<string, string> = {}): Promise<T> {
    const response = await request(pathname, query);
    try {
      return (await response.json()) as T;
    } catch {
      throw new SkillSyncError(
        'AZURE_DEVOPS_REQUEST_FAILED',
        'Azure DevOps returned a response that was not JSON',
      );
    }
  }

  async function fetchTree(treeId: string, recursive: boolean): Promise<AzureDevOpsTreeResponse> {
    return requestJson<AzureDevOpsTreeResponse>(`/trees/${encodeURIComponent(treeId)}`, {
      recursive: String(recursive),
    });
  }

  /** `refs?filter=` is a prefix match, so the exact name is picked from the results. */
  async function findRef(refName: string): Promise<string | undefined> {
    const refs = await requestJson<AzureDevOpsRefsResponse>('/refs', {
      filter: refName.replace(/^refs\//, ''),
      peelTags: 'true',
    });
    const match = refs.value.find((ref) => ref.name === refName);
    return match ? (match.peeledObjectId ?? match.objectId) : undefined;
  }

  async function resolveCommitId(ref: string): Promise<string> {
    if (COMMIT_SHA_PATTERN.test(ref)) {
      return ref;
    }
    const candidates = ref.startsWith('refs/') ? [ref] : [`refs/heads/${ref}`, `refs/tags/${ref}`];
    for (const candidate of candidates) {
      const objectId = await findRef(candidate);
      if (objectId) {
        return objectId;
      }
    }
    throw new SkillSyncError('AZURE_DEVOPS_NOT_FOUND', `Azure DevOps ref "${ref}" was not found`);
  }

  async function resolveTreeIdAtPath(
    rootTreeId: string,
    normalizedPath: string,
    assertNotCancelled: AssertNotCancelled,
  ): Promise<string> {
    let treeId = rootTreeId;
    for (const segment of normalizedPath.split('/')) {
      assertNotCancelled();
      const tree = await fetchTree(treeId, false);
      assertNotCancelled();
      const next = tree.treeEntries.find(
        (entry) => entry.gitObjectType === 'tree' && entry.relativePath === segment,
      );
      if (!next) {
        throw new SkillSyncError(
          'AZURE_DEVOPS_PATH_NOT_FOUND',
          `Configured Azure DevOps skill path "${normalizedPath}" was not found`,
        );
      }
      treeId = next.objectId;
    }
    return treeId;
  }

  async function resolveCommit(): Promise<RepoCommit> {
    const commitId = await resolveCommitId(source.ref);
    const commit = await requestJson<AzureDevOpsCommitResponse>(
      `/commits/${encodeURIComponent(commitId)}`,
    );
    return { id: commit.commitId, treeId: commit.treeId };
  }

  async function fetchTreeEntries(
    commit: RepoCommit,
    params: FetchTreeEntriesParams,
  ): Promise<RepoTreeEntry[]> {
    const normalizedPath = normalizeRepoPath(params.pathPrefix);
    const treeId = normalizedPath
      ? await resolveTreeIdAtPath(commit.treeId, normalizedPath, params.assertNotCancelled)
      : commit.treeId;

    params.assertNotCancelled();
    const tree = await fetchTree(treeId, true);
    params.assertNotCancelled();
    return tree.treeEntries.map((entry) => {
      const relativePath = normalizeRepoPath(entry.relativePath);
      return {
        path: normalizedPath ? `${normalizedPath}/${relativePath}` : relativePath,
        type: toRepoTreeEntryType(entry.gitObjectType),
        id: entry.objectId,
        size: entry.size,
      };
    });
  }

  async function fetchFileContent(_commit: RepoCommit, entry: RepoTreeEntry): Promise<Buffer> {
    const response = await request(`/blobs/${encodeURIComponent(entry.id)}`, {
      $format: 'octetstream',
    });
    return Buffer.from(await response.arrayBuffer());
  }

  return { resolveCommit, fetchTreeEntries, fetchFileContent };
}
