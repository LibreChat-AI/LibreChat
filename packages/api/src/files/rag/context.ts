import type { TFile } from 'librechat-data-provider';
import type { AxiosResponse } from 'axios';
import type axios from 'axios';
import type { EntityFile, EntityResolverDeps } from './entity';
import type { RagTokenSigner } from '~/crypto/jwt';
import type { logAxiosError } from '~/utils/axios';
import type { isEnabled } from '~/utils/common';
import { getOutboundTimeoutMs, outboundRequestBudget } from '~/utils/timeouts';
import { getSafeErrorMetadata } from '~/utils/errors';
import { createEntityResolver } from './entity';

type ContextFile = EntityFile & Partial<Pick<TFile, 'embedded' | 'type'>>;

interface SearchHit {
  page_content?: string;
}

type SearchResults = [SearchHit, number][];
type ContextResponse = AxiosResponse<string | SearchResults>;

interface RagContextOptions extends EntityResolverDeps {
  req: { user: { id: string; role?: string }; config?: { timeouts?: { ragMs?: number } } };
  userMessageContent?: string;
  ragApiUrl?: string;
  fullContextSetting?: string;
  httpClient: Pick<typeof axios, 'get' | 'post'>;
  generateToken: RagTokenSigner;
  isEnabled: typeof isEnabled;
  logAxiosError: typeof logAxiosError;
}

/** A whole file as a model is told of it, or why it could not be read. */
export type RetrievedFile = { id: string; text: string } | { id: string; error: unknown };

/** What was found for a message. */
export interface Retrieved {
  /** All of it, for an agent that does not read the conversation. */
  text?: string;
  /** Where it was looked for, also where nothing was found. */
  fileIds?: readonly string[];
  /** The files that are told whole; absent when passages were searched for. */
  files?: readonly RetrievedFile[];
}

/** What a model is told about file text that its prompt holds. */
export const RAG_GUIDELINES = `Use the context as your learned knowledge to better answer the user.

In your response, remember to follow these guidelines:
- If you don't know the answer, simply say that you don't know.
- If you are unsure how to answer, ask for clarification.
- Avoid mentioning that you obtained the information from the context.
`;

/** Builds legacy RAG context for non-agents endpoints (including Bedrock). */
export function createRagContextHandlers({
  req,
  userMessageContent,
  ragApiUrl,
  fullContextSetting,
  httpClient,
  generateToken,
  isEnabled,
  logAxiosError,
  getAgents,
  getResourcePermissionsMap,
}: RagContextOptions):
  | {
      processFile: (file: ContextFile) => Promise<void>;
      createContext: () => Promise<string>;
      /** As `createContext`, with whole files one by one, where a failed read is told of, not raised. */
      retrieve: () => Promise<Retrieved>;
      /** All files given to `processFile`, also where there was nothing to look for. */
      fileIds: readonly string[];
    }
  | undefined {
  if (!ragApiUrl) {
    return undefined;
  }

  const queryPromises: Array<Promise<ContextResponse>> = [];
  const processedFiles: ContextFile[] = [];
  const processedIds = new Set<string>();
  const fileIds: string[] = [];
  const useFullContext = isEnabled(fullContextSetting);
  const canSemanticSearch =
    typeof userMessageContent === 'string' && userMessageContent.trim().length > 0;

  const timeout = getOutboundTimeoutMs(req.config, 'ragMs');
  const scopesFor = createEntityResolver({
    user: req.user,
    getAgents,
    getResourcePermissionsMap,
  });

  const request = async (file: ContextFile, entity_id?: string): Promise<ContextResponse> => {
    const Authorization = `Bearer ${await generateToken(req.user.id, entity_id)}`;
    if (useFullContext) {
      return httpClient.get<string>(`${ragApiUrl}/documents/${file.file_id}/context`, {
        headers: { Authorization },
        ...(entity_id ? { params: { entity_id } } : {}),
        ...outboundRequestBudget(timeout, 'ragMs'),
      });
    }

    return httpClient.post<SearchResults>(
      `${ragApiUrl}/query`,
      {
        file_id: file.file_id,
        query: userMessageContent,
        k: 4,
        ...(entity_id ? { entity_id } : {}),
      },
      {
        headers: {
          Authorization,
          'Content-Type': 'application/json',
        },
        ...outboundRequestBudget(timeout, 'ragMs'),
      },
    );
  };

  const hasContent = ({ data }: ContextResponse): boolean =>
    Array.isArray(data) ? data.length > 0 : Boolean(data);

  /**
   * Reads the file in each scope that may hold its vectors until one answers. A scope without
   * them answers with nothing or, for the full document, with a 404. Any other failure is raised
   * at once, so an unreachable RAG API costs one timeout however many scopes there are. When no
   * scope answers, the outcome is that of the user's own.
   */
  const query = async (file: ContextFile): Promise<ContextResponse> => {
    let own: Promise<ContextResponse> | undefined;
    for await (const entity_id of scopesFor(file)) {
      const pending = request(file, entity_id);
      if (entity_id == null) {
        own = pending;
      }
      try {
        const response = await pending;
        if (hasContent(response)) {
          return response;
        }
      } catch (error) {
        if (getSafeErrorMetadata(error).status !== 404) {
          throw error;
        }
      }
    }
    return own ?? request(file);
  };

  const processFile = async (file: ContextFile): Promise<void> => {
    fileIds.push(file.file_id);
    if (!useFullContext && !canSemanticSearch) {
      return;
    }
    if (file.embedded && !processedIds.has(file.file_id)) {
      try {
        const promise = query(file);
        queryPromises.push(promise);
        processedFiles.push(file);
        processedIds.add(file.file_id);
      } catch (error) {
        logAxiosError({ message: `Error processing file ${file.filename}`, error });
      }
    }
  };

  const describeCount = (count: number): string =>
    `The user has attached ${count === 1 ? 'a file' : `${count} files`} to the conversation:`;

  const formatFile = ({ filename }: ContextFile, context: string): string => `
          <file>
            <filename>${filename}</filename>
            <context>${context}
            </context>
          </file>`;

  const formatWhole = (blocks: readonly string[]): string => `${describeCount(blocks.length)}
          ${blocks.join('')}
          ${RAG_GUIDELINES}`;

  const createContext = async (): Promise<string> => {
    try {
      if (!queryPromises.length || !processedFiles.length) {
        return '';
      }

      const resolvedQueries = await Promise.all(queryPromises);

      if (useFullContext) {
        return formatWhole(
          resolvedQueries.map(({ data }, index) => formatFile(processedFiles[index], `\n${data}`)),
        );
      }

      const oneFile = processedFiles.length === 1;
      const header = describeCount(processedFiles.length);

      const files = `${
        oneFile
          ? ''
          : `
      <files>`
      }${processedFiles
        .map(
          (file) => `
              <file>
                <filename>${file.filename}</filename>
                <type>${file.type}</type>
              </file>`,
        )
        .join('')}${
        oneFile
          ? ''
          : `
        </files>`
      }`;

      const context =
        resolvedQueries.length === 0
          ? '\n\tThe semantic search did not return any results.'
          : resolvedQueries
              .map((queryResult, index) => {
                const file = processedFiles[index];
                const contextItems = queryResult.data;

                if (!Array.isArray(contextItems)) {
                  throw new TypeError('Unexpected RAG query response');
                }

                return formatFile(
                  file,
                  contextItems
                    .map((item) => {
                      const pageContent = item[0].page_content;
                      return `
            <contextItem>
              <![CDATA[${pageContent?.trim()}]]>
            </contextItem>`;
                    })
                    .join(''),
                );
              })
              .join('');

      const prompt = `${header}
        ${files}

        A semantic search was executed with the user's message as the query, retrieving the following context inside <context></context> XML tags.

        <context>${context}
        </context>

        ${RAG_GUIDELINES}`;

      return prompt;
    } catch (error) {
      logAxiosError({ message: 'Error creating context', error });
      throw error;
    }
  };

  const retrieve = async (): Promise<Retrieved> => {
    if (!useFullContext) {
      return { text: await createContext(), fileIds };
    }
    const results = await Promise.allSettled(queryPromises);
    const blocks: string[] = [];
    const files = results.map((result, index): RetrievedFile => {
      const file = processedFiles[index];
      if (result.status === 'rejected') {
        logAxiosError({ message: 'Error creating context', error: result.reason });
        return { id: file.file_id, error: result.reason };
      }
      const block = formatFile(file, `\n${result.value.data}`);
      blocks.push(block);
      return { id: file.file_id, text: formatWhole([block]).trim() };
    });
    return { text: blocks.length > 0 ? formatWhole(blocks) : '', fileIds, files };
  };

  return { processFile, createContext, retrieve, fileIds };
}
