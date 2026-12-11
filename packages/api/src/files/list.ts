import { CacheKeys, FileContext, FileSources, Time } from 'librechat-data-provider';
import {
  decodeFileCursor,
  FILE_LIST_SORT_FIELDS,
  InvalidFileCursorError,
  SORT_ORDERS,
} from '@librechat/data-schemas';
import type {
  TFile,
  FilePage,
  FileListPage,
  FileListSortBy,
  FileListSortOrder,
  FilePageOptions,
  FileCatalogFilter,
} from 'librechat-data-provider';
import type { ListFilesPageOptions } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { AzureResponseConfig } from '../cdn/response';
import { sanitizeAzureFiles } from '../cdn/response';

/** Default maximum number of files returned for an explicitly limited list request. */
export const DEFAULT_FILE_LIST_LIMIT = 100;
/** Default maximum character length accepted for file and trash search queries. */
export const DEFAULT_FILE_SEARCH_MAX_LENGTH = 500;

const ALLOWED_FILE_SOURCES = new Set<string>([...Object.values(FileSources), 'unknown']);
const ALLOWED_FILE_CONTEXTS = new Set<string>([...Object.values(FileContext), FileContext.unknown]);
const ALLOWED_SORT_FIELDS = new Set<string>(FILE_LIST_SORT_FIELDS);
const ALLOWED_SORT_ORDERS = new Set<string>(SORT_ORDERS);

export type FileListCache = {
  get: (key: string) => Promise<unknown>;
  set: (key: string, value: boolean, ttl: number) => Promise<unknown>;
};

export type FileListLogger = {
  warn: (message: string, error?: unknown) => void;
  error?: (message: string, error?: unknown) => void;
};

export type FileListDependencies = {
  azureResponse?: AzureResponseConfig;
  getFiles: (
    filter: { user: string },
    projection: null,
    options: null,
    limit?: number,
  ) => Promise<TFile[] | null | undefined>;
  batchUpdateFiles: (...args: unknown[]) => Promise<unknown>;
  refreshS3FileUrls: (
    files: TFile[] | null | undefined,
    batchUpdateFiles: FileListDependencies['batchUpdateFiles'],
  ) => Promise<TFile[]>;
  getLogStores: (key: string) => FileListCache;
  logger: FileListLogger;
};

export type FileListRequest = {
  userId: string;
  rawLimit?: unknown;
  fileStrategy?: string;
  maxLimit?: number;
  dependencies: FileListDependencies;
};

export const resolveMaxLimit = (maxLimit: number | undefined): number => {
  if (Number.isFinite(maxLimit) && maxLimit != null && maxLimit > 0) {
    return Math.floor(maxLimit);
  }
  return DEFAULT_FILE_LIST_LIMIT;
};

const parseLimit = (rawLimit: unknown, maxLimit: number): number | undefined => {
  const numericLimit = Number(rawLimit);
  return Number.isFinite(numericLimit) && numericLimit > 0
    ? Math.min(Math.floor(numericLimit), maxLimit)
    : undefined;
};

/**
 * Loads one user's files and applies the list endpoint's query and S3 refresh policy.
 * An omitted or invalid query limit remains an unlimited request, while an explicit
 * positive limit is bounded by the deployment's configured `maxLimit`.
 */
export async function handleFileListRequest({
  userId,
  rawLimit,
  fileStrategy,
  maxLimit,
  dependencies,
}: FileListRequest): Promise<TFile[] | null | undefined> {
  const limit = parseLimit(rawLimit, resolveMaxLimit(maxLimit));
  const files = await dependencies.getFiles({ user: userId }, null, null, limit);

  return refreshList(files, dependencies, userId, fileStrategy, limit == null);
}

async function refreshList(
  files: TFile[] | null | undefined,
  dependencies: Omit<FileListDependencies, 'getFiles'>,
  userId: string,
  fileStrategy: string | undefined,
  full: boolean,
) {
  let responseFiles = files;
  if (fileStrategy === FileSources.s3) {
    try {
      const cache = dependencies.getLogStores(CacheKeys.S3_EXPIRY_INTERVAL);
      const alreadyChecked = await cache.get(userId);
      if (!alreadyChecked) {
        responseFiles = await dependencies.refreshS3FileUrls(files, dependencies.batchUpdateFiles);
        /** A limited palette refresh must not mark the user's full list as checked. */
        if (full) {
          await cache.set(userId, true, Time.THIRTY_MINUTES);
        }
      }
    } catch (error) {
      dependencies.logger.warn('[/files] Error refreshing S3 file URLs:', error);
    }
  }

  return responseFiles;
}

export const resolveMaxSearchLength = (maxLength: number | undefined): number => {
  if (Number.isFinite(maxLength) && maxLength != null && maxLength > 0) {
    return Math.floor(maxLength);
  }
  return DEFAULT_FILE_SEARCH_MAX_LENGTH;
};

export const parseStrictLimit = (rawLimit: unknown, maxLimit: number): number | null => {
  if (rawLimit === undefined) {
    return maxLimit;
  }
  if (typeof rawLimit !== 'string' || !/^\d+$/.test(rawLimit)) {
    return null;
  }
  const numericLimit = Number(rawLimit);
  if (!Number.isSafeInteger(numericLimit) || numericLimit < 1) {
    return null;
  }
  return Math.min(numericLimit, maxLimit);
};

export type SendFileListDependencies = FileListDependencies & {
  listFilesPage: (params: ListFilesPageOptions) => Promise<FileListPage>;
};

export async function sendFileList(
  req: Request & {
    user?: { id?: string; tenantId?: string };
    config?: { fileStrategy?: string; fileListLimit?: number; fileSearchMaxLength?: number };
  },
  res: Response,
  dependencies: SendFileListDependencies,
): Promise<void> {
  const userId = req.user?.id;
  if (!userId) return void res.sendStatus(401);

  const { paged, cursor, search, source, context, sortBy, sortOrder, limit } = req.query;
  if (
    paged !== undefined &&
    paged !== 'true' &&
    paged !== '1' &&
    paged !== 'false' &&
    paged !== '0'
  ) {
    return void res.sendStatus(400);
  }

  const hasPageParams =
    cursor !== undefined ||
    search !== undefined ||
    source !== undefined ||
    context !== undefined ||
    sortBy !== undefined ||
    sortOrder !== undefined;

  if ((paged === 'false' || paged === '0') && hasPageParams) {
    return void res.sendStatus(400);
  }

  const wantsPage = paged === 'true' || paged === '1' || hasPageParams;

  if (!wantsPage) {
    try {
      const responseFiles = await handleFileListRequest({
        userId,
        rawLimit: limit,
        fileStrategy: req.config?.fileStrategy,
        maxLimit: req.config?.fileListLimit,
        dependencies,
      });
      return void res
        .status(200)
        .send(sanitizeAzureFiles(responseFiles, dependencies.azureResponse));
    } catch (error) {
      dependencies.logger.warn('[/files] Error getting files:', error);
      return void res.sendStatus(500);
    }
  }

  const maxLimit = resolveMaxLimit(req.config?.fileListLimit);
  const resolvedLimit = parseStrictLimit(limit, maxLimit);
  if (resolvedLimit == null) {
    return void res.sendStatus(400);
  }

  const resolvedSortBy: FileListSortBy =
    sortBy === undefined ? 'updatedAt' : (sortBy as FileListSortBy);
  const resolvedSortOrder: FileListSortOrder =
    sortOrder === undefined ? 'desc' : (sortOrder as FileListSortOrder);

  if (
    typeof resolvedSortBy !== 'string' ||
    !ALLOWED_SORT_FIELDS.has(resolvedSortBy) ||
    typeof resolvedSortOrder !== 'string' ||
    !ALLOWED_SORT_ORDERS.has(resolvedSortOrder)
  ) {
    return void res.sendStatus(400);
  }

  const maxSearchLength = resolveMaxSearchLength(req.config?.fileSearchMaxLength);
  if (search !== undefined && (typeof search !== 'string' || search.length > maxSearchLength)) {
    return void res.sendStatus(400);
  }

  if (
    source !== undefined &&
    (typeof source !== 'string' || (source !== '' && !ALLOWED_FILE_SOURCES.has(source)))
  ) {
    return void res.sendStatus(400);
  }

  if (
    context !== undefined &&
    (typeof context !== 'string' || (context !== '' && !ALLOWED_FILE_CONTEXTS.has(context)))
  ) {
    return void res.sendStatus(400);
  }

  let cleanCursor: string | undefined;
  if (cursor !== undefined) {
    if (typeof cursor !== 'string' || cursor.length === 0) {
      return void res.sendStatus(400);
    }
    try {
      decodeFileCursor(cursor, { sortBy: resolvedSortBy, sortOrder: resolvedSortOrder });
      cleanCursor = cursor;
    } catch {
      return void res.sendStatus(400);
    }
  }

  try {
    const page = await dependencies.listFilesPage({
      userId,
      tenantId: req.user?.tenantId,
      limit: resolvedLimit,
      sortBy: resolvedSortBy,
      sortOrder: resolvedSortOrder,
      ...(cleanCursor && { cursor: cleanCursor }),
      ...(typeof search === 'string' && search.length > 0 && { search }),
      ...(typeof source === 'string' && source.length > 0 && { source }),
      ...(typeof context === 'string' && context.length > 0 && { context }),
    });
    const files = await refreshList(
      page.files,
      dependencies,
      userId,
      req.config?.fileStrategy,
      false,
    );
    return void res.json({ ...page, files: sanitizeAzureFiles(files, dependencies.azureResponse) });
  } catch (error) {
    if (error instanceof InvalidFileCursorError) {
      return void res.sendStatus(400);
    }
    dependencies.logger.warn('[/files] Could not load paged files');
    return void res.sendStatus(500);
  }
}

export async function sendFileCatalog(
  req: Request & {
    user?: { id?: string; tenantId?: string };
    config?: { fileStrategy?: string; fileListLimit?: number };
  },
  res: Response,
  dependencies: Omit<FileListDependencies, 'getFiles'> & {
    listCatalogFiles: (
      params: FileCatalogFilter &
        FilePageOptions & { userId: string; tenantId?: string; limit: number },
    ) => Promise<FilePage<TFile>>;
  },
): Promise<void> {
  const userId = req.user?.id;
  if (!userId) return void res.sendStatus(401);
  const { cursor, search = '', view = 'all' } = req.query;
  const parts = typeof cursor === 'string' && /^(-1|\d{1,15})\.([0-9a-f]{24})$/.exec(cursor);
  if (
    (cursor !== undefined && !parts) ||
    typeof search !== 'string' ||
    (view !== 'all' && view !== 'images' && view !== 'documents')
  )
    return void res.sendStatus(400);
  try {
    const page = await dependencies.listCatalogFiles({
      userId,
      tenantId: req.user?.tenantId,
      search,
      view,
      limit: resolveMaxLimit(req.config?.fileListLimit),
      ...(parts && { before: { time: Number(parts[1]), id: parts[2] } }),
    });
    const files = await refreshList(
      page.files,
      dependencies,
      userId,
      req.config?.fileStrategy,
      false,
    );
    return void res.json({ ...page, files: sanitizeAzureFiles(files, dependencies.azureResponse) });
  } catch {
    dependencies.logger.warn('[/files/catalog] Could not load files');
    return void res.sendStatus(500);
  }
}
