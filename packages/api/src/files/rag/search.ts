import { EModelEndpoint, Tools } from 'librechat-data-provider';
import type { logger } from '@librechat/data-schemas';
import type axios from 'axios';
import type { FileCitationSelectionConfig, selectFileCitationSources } from '../citations';
import type { RagTokenSigner } from '~/crypto/jwt';
import type { logAxiosError } from '~/utils/axios';
import { getOutboundTimeoutMs, outboundRequestBudget } from '~/utils/timeouts';
import { getProjectFileOwner } from './owner';

type SearchFile = {
  file_id: string;
  filename?: string;
  fromAgent?: boolean;
  /** Set by `toSearchFile` alone: whose project file this is. */
  owner?: string;
};
type FileSearchResult = [
  string,
  { file_search: { sources: FileSearchSource[]; fileCitations: boolean } } | undefined,
];

type FileSearchSource = {
  type: string;
  fileId: string;
  content: string;
  fileName?: string;
  relevance: number;
  pages: number[];
  pageRelevance: { [page: number]: number };
};

interface SearchHit {
  page_content: string;
  metadata: { source: string; page?: number | string | null; user_id?: string | null };
}

type SearchResults = [SearchHit, number][];

interface SearchOptions {
  query?: string;
  userId: string;
  files: readonly SearchFile[];
  entity_id?: string;
  fileCitations: boolean;
  appConfig?: {
    endpoints?: Partial<Record<EModelEndpoint, FileCitationSelectionConfig>>;
    timeouts?: { ragMs?: number };
  };
  ragApiUrl?: string;
  /** The run's stop, which also ends the requests. */
  signal?: AbortSignal;
  httpClient: Pick<typeof axios, 'post'>;
  generateToken: RagTokenSigner;
  logAxiosError: typeof logAxiosError;
  selectFileCitationSources: typeof selectFileCitationSources;
  logger: Pick<typeof logger, 'debug'>;
}

/** What file search keeps of a loaded file. Agent files are those named by `agentFileIds`. */
export function toSearchFile(
  file: { file_id: string; filename?: string },
  agentFileIds: ReadonlySet<string>,
): SearchFile {
  const owner = getProjectFileOwner(file);
  return {
    file_id: file.file_id,
    filename: file.filename,
    fromAgent: agentFileIds.has(file.file_id),
    ...(owner !== undefined && { owner }),
  };
}

/** Mirrors the client's attachment matching, which links a source to a file by this key. */
const nameKey = (name: string) => name.toLowerCase().replace(/[^a-z0-9.]/g, '');

/**
 * Names each searched file after its record. RAG's `source` is the path the file was embedded
 * from, which for a provisioned file is a temp copy, so it stays only as the fallback for a file
 * without a name or one whose name another searched file shares.
 */
function resolveNames(files: readonly SearchFile[]): Map<string, string> {
  const owners = new Map<string, Set<string>>();
  for (const file of files) {
    if (!file.filename) {
      continue;
    }
    const key = nameKey(file.filename);
    owners.set(key, (owners.get(key) ?? new Set()).add(file.file_id));
  }
  const names = new Map<string, string>();
  for (const file of files) {
    if (file.filename && owners.get(nameKey(file.filename))?.size === 1) {
      names.set(file.file_id, file.filename);
    }
  }
  return names;
}

/** What a RAG API without a signing key stores an upload under when no namespace was named. */
const UNSCOPED = 'public';

/**
 * Passages of the file `owner` added. RAG adds a namespace to the caller's own, so a file of the
 * caller that happens to carry the same id answers too, and its text is not the project's.
 */
const passagesOf = (owner: string, hits: SearchResults): SearchResults =>
  hits.filter(([{ metadata }]) => [owner, UNSCOPED].includes(metadata.user_id ?? UNSCOPED));

/** Executes a file-search tool call without sending malformed queries to RAG API. */
export async function executeFileSearchQuery({
  query,
  userId,
  files,
  entity_id,
  fileCitations,
  appConfig,
  ragApiUrl,
  signal,
  httpClient,
  generateToken,
  logAxiosError,
  selectFileCitationSources,
  logger,
}: SearchOptions): Promise<FileSearchResult> {
  if (files.length === 0) {
    return ['No files to search. Instruct the user to add files for the search.', undefined];
  }
  if (typeof query !== 'string' || query.trim().length === 0) {
    return ['A non-empty query is required to search the files.', undefined];
  }
  const createQueryBody = (file: SearchFile) => {
    const body: { file_id: string; query: string; k: number; entity_id?: string } = {
      file_id: file.file_id,
      query,
      k: 5,
    };
    /* Agent knowledge-base files carry the agent's id, and somebody else's project file the id of
     * the person who added it. User attachments must stay user-scoped. */
    const owner = file.owner !== userId ? file.owner : undefined;
    const namespace = file.fromAgent === true ? entity_id : owner;
    if (!namespace) {
      return body;
    }
    body.entity_id = namespace;
    logger.debug(`[${Tools.file_search}] RAG API /query body`, body);
    return body;
  };

  /* Files of one search can have different owners, so each request gets its own token. */
  const requests = await Promise.all(
    files.map(async (file) => {
      const body = createQueryBody(file);
      return { file, body, token: await generateToken(userId, body.entity_id) };
    }),
  );
  if (requests.some(({ token }) => !token)) {
    return ['There was an error authenticating the file search request.', undefined];
  }

  const timeout = getOutboundTimeoutMs(appConfig, 'ragMs');
  const post = (body: ReturnType<typeof createQueryBody>, token: string) =>
    httpClient
      .post<SearchResults>(`${ragApiUrl}/query`, body, {
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        ...outboundRequestBudget(timeout, 'ragMs', signal),
      })
      .then((result) => result.data);
  const search = async ({
    file,
    body,
    token,
  }: (typeof requests)[number]): Promise<SearchResults> => {
    const found = await post(body, token);
    if (file.fromAgent === true || body.entity_id == null) {
      return found;
    }
    const hits = passagesOf(body.entity_id, found);
    if (hits.length > 0) {
      return hits;
    }
    /* A RAG API without a signing key keeps every upload as `public` and lets entity_id replace
     * that scope instead of adding to it. The caller's own scope is always allowed. */
    const { entity_id: owner, ...own } = body;
    return passagesOf(owner, await post(own, await generateToken(userId)));
  };
  const queryPromises = requests.map((request) =>
    search(request)
      .then((data) => ({ data, file_id: request.file.file_id }))
      .catch((error) => {
        if (signal?.aborted) throw error;
        logAxiosError({
          message: 'Error encountered in `file_search` while querying file',
          error,
        });
        return null;
      }),
  );

  const results = await Promise.all(queryPromises);
  const validResults = results.filter((result) => result !== null);

  if (validResults.length === 0) {
    return ['No results found or errors occurred while searching the files.', undefined];
  }

  const names = resolveNames(files);
  let notice = '';
  if (validResults.length < files.length) {
    // An attachment can also be on the agent. One successful query covers both listings.
    const searched = new Set(validResults.map(({ file_id }) => file_id));
    const missing = new Map<string, string>();
    for (const { file_id, filename } of files) {
      if (!searched.has(file_id)) {
        const suffix = filename && !names.has(file_id) ? ` (${file_id})` : '';
        missing.set(file_id, `"${filename || file_id}"${suffix}`);
      }
    }
    if (missing.size > 0) {
      notice = `\n---\nNote: These files could not be searched: ${[...missing.values()].join(', ')}. The result covers the other files only.`;
    }
  }

  /* RAG returns a passage once for every stored copy of its file the query may read: the
   * requesting user's own copy beside the agent's, a second copy an earlier version embedded
   * under the same namespace, or one file searched twice. The copies hold the same text, so
   * the closest stands for the passage and the cap counts distinct passages. */
  const seen = new Set<string>();
  const formattedResults = validResults
    .flatMap((result) =>
      result.data.map(([docInfo, distance]) => ({
        filename: names.get(result.file_id) ?? docInfo.metadata.source.split('/').pop(),
        content: docInfo.page_content,
        distance,
        file_id: result.file_id,
        page:
          typeof docInfo.metadata.page === 'number' &&
          Number.isInteger(docInfo.metadata.page) &&
          docInfo.metadata.page >= 0
            ? docInfo.metadata.page + 1
            : null,
      })),
    )
    .sort((a, b) => a.distance - b.distance)
    .filter((result) => {
      const key = JSON.stringify([result.file_id, result.page, result.content]);
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    })
    .slice(0, 10);

  if (formattedResults.length === 0) {
    return [
      'No content found in the files. The files may not have been processed correctly or you may need to refine your query.' +
        notice,
      undefined,
    ];
  }

  const sources = formattedResults.map((result) => ({
    type: 'file',
    fileId: result.file_id,
    content: result.content,
    fileName: result.filename,
    relevance: 1.0 - result.distance,
    pages: result.page ? [result.page] : [],
    pageRelevance: result.page ? { [result.page]: 1.0 - result.distance } : {},
  }));

  const citationConfig = appConfig?.endpoints?.[EModelEndpoint.agents];
  const citationSources = fileCitations ? selectFileCitationSources(sources, citationConfig) : [];
  const formattedString = formattedResults
    .map((result, index) => {
      const citationIndex = citationSources.indexOf(sources[index]);
      return `File: ${result.filename}${
        citationIndex >= 0 ? `\nAnchor: \\ue202turn0file${citationIndex} (${result.filename})` : ''
      }\nRelevance: ${(1.0 - result.distance).toFixed(4)}\nContent: ${result.content}\n`;
    })
    .join('\n---\n');

  return [formattedString + notice, { [Tools.file_search]: { sources, fileCitations } }];
}
