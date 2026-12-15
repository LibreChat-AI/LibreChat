import { logger } from '@librechat/data-schemas';
import {
  ResourceType,
  PrincipalType,
  AccessRoleIds,
  LibraryErrorCodes,
  toLibraryArtifactType,
  LIBRARY_DEFAULT_MAX_BYTES,
  LIBRARY_TITLE_MAX_LENGTH,
  LIBRARY_DESCRIPTION_MAX_LENGTH,
} from 'librechat-data-provider';
import type {
  LibraryScope,
  ArtifactSelector,
  LibraryErrorCode,
  PublishedArtifact,
  LibraryArtifactType,
  LibraryErrorResponse,
  PublishedArtifactsPage,
  PublishedArtifactDetail,
} from 'librechat-data-provider';
import type {
  IUser,
  AppConfig,
  PublishedArtifactItem,
  PublishedArtifactVersion,
  CreatePublishedArtifactInput,
  ListPublishedArtifactsOptions,
  ListPublishedArtifactsResult,
} from '@librechat/data-schemas';
import type { Response } from 'express';
import type { ArtifactSource } from './select';
import type { ServerRequest } from '~/types';
import { hashArtifactContent, selectArtifact } from './select';
import { getSafeErrorMetadata } from '~/utils/errors';

/** The fields of a stored message publishing reads. */
export interface LibraryMessage extends ArtifactSource {
  messageId: string;
  conversationId: string;
  isTemporary?: boolean;
}

export interface LibraryDeps {
  /** The requester's own message; `null` when they have none with this id. */
  getMessage(filter: { user: string; messageId: string }): Promise<LibraryMessage | null>;
  createPublishedArtifact(input: CreatePublishedArtifactInput): Promise<PublishedArtifactItem>;
  getPublishedArtifact(id: string): Promise<PublishedArtifactItem | null>;
  getPublishedArtifactVersion(id: string): Promise<PublishedArtifactVersion | null>;
  listPublishedArtifacts(
    options: ListPublishedArtifactsOptions,
  ): Promise<ListPublishedArtifactsResult>;
  deletePublishedArtifact(id: string): Promise<boolean>;
  grantPermission(params: {
    principalType: PrincipalType;
    principalId: string;
    resourceType: ResourceType;
    resourceId: string;
    accessRoleId: AccessRoleIds;
    grantedBy: string;
  }): Promise<unknown>;
  /** Holds the library's management capability: may list, open and unpublish any item. */
  canManage(user: IUser): Promise<boolean>;
}

type Refusal = { code: LibraryErrorCode; maxBytes?: number };
type Checked<T> = { ok: true; value: T } | { ok: false; error: Refusal };

const STATUS: Record<LibraryErrorCode, number> = {
  [LibraryErrorCodes.invalidRequest]: 400,
  [LibraryErrorCodes.titleRequired]: 400,
  [LibraryErrorCodes.messageNotFound]: 404,
  [LibraryErrorCodes.temporaryChat]: 400,
  [LibraryErrorCodes.artifactNotFound]: 404,
  [LibraryErrorCodes.unsupportedType]: 400,
  [LibraryErrorCodes.incomplete]: 400,
  [LibraryErrorCodes.empty]: 400,
  [LibraryErrorCodes.tooLarge]: 413,
  [LibraryErrorCodes.itemNotFound]: 404,
  [LibraryErrorCodes.forbidden]: 403,
};

/** Short English fallbacks; the client shows its own localized message for each code. */
const MESSAGES: Record<LibraryErrorCode, string> = {
  [LibraryErrorCodes.invalidRequest]: 'Invalid request',
  [LibraryErrorCodes.titleRequired]: 'A title is required',
  [LibraryErrorCodes.messageNotFound]: 'Message not found',
  [LibraryErrorCodes.temporaryChat]: 'Artifacts from a temporary chat cannot be published',
  [LibraryErrorCodes.artifactNotFound]: 'Artifact not found in this message',
  [LibraryErrorCodes.unsupportedType]: 'This kind of artifact cannot be published',
  [LibraryErrorCodes.incomplete]: 'The artifact is incomplete',
  [LibraryErrorCodes.empty]: 'The artifact is empty',
  [LibraryErrorCodes.tooLarge]: 'The artifact is too large',
  [LibraryErrorCodes.itemNotFound]: 'Item not found',
  [LibraryErrorCodes.forbidden]: 'Forbidden',
};

const SEARCH_MAX_LENGTH = 200;
const SELECTOR_MAX_LENGTH = 500;

function refuse(res: Response, refusal: Refusal) {
  const body: LibraryErrorResponse = {
    code: refusal.code,
    error: MESSAGES[refusal.code],
    ...(refusal.maxBytes != null ? { maxBytes: refusal.maxBytes } : {}),
  };
  return res.status(STATUS[refusal.code]).json(body);
}

/** The largest artifact an item may hold, from `interface.artifactLibrary.maxBytes`. */
export function getLibraryMaxBytes(config?: AppConfig | null): number {
  const setting = config?.interfaceConfig?.artifactLibrary;
  return typeof setting === 'object' && setting?.maxBytes != null
    ? setting.maxBytes
    : LIBRARY_DEFAULT_MAX_BYTES;
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/g;
// eslint-disable-next-line no-control-regex
const CONTROL_BUT_LINE_FEED = /[\u0000-\u0009\u000b-\u001f\u007f]/g;

/** One line of plain text: control characters out, whitespace collapsed. */
const cleanLine = (value: string): string =>
  value.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();

/** Free text that keeps its line breaks. */
const cleanText = (value: string): string =>
  value.replace(/\r\n?/g, '\n').replace(CONTROL_BUT_LINE_FEED, '').trim();

interface PublishBody {
  messageId: string;
  selector: ArtifactSelector;
  title: string;
  description: string;
}

/** Checks the request body; the content itself is never read from it. */
export function readPublishBody(body: unknown): Checked<PublishBody> {
  const invalid: Checked<PublishBody> = {
    ok: false,
    error: { code: LibraryErrorCodes.invalidRequest },
  };
  if (typeof body !== 'object' || body == null) {
    return invalid;
  }
  const { messageId, artifact, title, description } = body as Record<string, unknown>;
  if (typeof messageId !== 'string' || messageId.length === 0 || messageId.length > 200) {
    return invalid;
  }
  if (typeof artifact !== 'object' || artifact == null) {
    return invalid;
  }
  const selector = artifact as Record<string, unknown>;
  const fields = ['identifier', 'type', 'title'] as const;
  if (
    fields.some(
      (field) =>
        typeof selector[field] !== 'string' ||
        (selector[field] as string).length > SELECTOR_MAX_LENGTH,
    )
  ) {
    return invalid;
  }
  if (typeof title !== 'string' || cleanLine(title).length === 0) {
    return { ok: false, error: { code: LibraryErrorCodes.titleRequired } };
  }
  if (description != null && typeof description !== 'string') {
    return invalid;
  }
  const cleanTitle = cleanLine(title);
  const cleanDescription = typeof description === 'string' ? cleanText(description) : '';
  if (
    cleanTitle.length > LIBRARY_TITLE_MAX_LENGTH ||
    cleanDescription.length > LIBRARY_DESCRIPTION_MAX_LENGTH
  ) {
    return invalid;
  }
  return {
    ok: true,
    value: {
      messageId,
      selector: {
        identifier: selector.identifier as string,
        type: selector.type as string,
        title: selector.title as string,
      },
      title: cleanTitle,
      description: cleanDescription,
    },
  };
}

interface ReadArtifact {
  message: LibraryMessage;
  type: LibraryArtifactType;
  content: string;
  size: number;
  identifier?: string;
  title?: string;
}

/**
 * Reads the artifact the panel showed from the requester's own stored message and refuses what
 * may not be published: a message that is not theirs, a temporary chat, a kind the library does
 * not take, an artifact the reply cut off, an empty or oversized one.
 */
export async function readPublishedContent(
  deps: Pick<LibraryDeps, 'getMessage'>,
  params: { userId: string; messageId: string; selector: ArtifactSelector; maxBytes: number },
): Promise<Checked<ReadArtifact>> {
  const message = await deps.getMessage({ user: params.userId, messageId: params.messageId });
  if (message == null) {
    return { ok: false, error: { code: LibraryErrorCodes.messageNotFound } };
  }
  if (message.isTemporary === true) {
    return { ok: false, error: { code: LibraryErrorCodes.temporaryChat } };
  }
  const artifact = selectArtifact(message, params.selector);
  if (artifact == null) {
    return { ok: false, error: { code: LibraryErrorCodes.artifactNotFound } };
  }
  if (artifact.type == null) {
    return { ok: false, error: { code: LibraryErrorCodes.unsupportedType } };
  }
  if (!artifact.complete) {
    return { ok: false, error: { code: LibraryErrorCodes.incomplete } };
  }
  const size = Buffer.byteLength(artifact.content, 'utf8');
  if (artifact.content.trim().length === 0) {
    return { ok: false, error: { code: LibraryErrorCodes.empty } };
  }
  if (size > params.maxBytes) {
    return {
      ok: false,
      error: { code: LibraryErrorCodes.tooLarge, maxBytes: params.maxBytes },
    };
  }
  return {
    ok: true,
    value: {
      message,
      type: artifact.type,
      content: artifact.content,
      size,
      identifier: artifact.identifier,
      title: artifact.title,
    },
  };
}

function toSummary(item: PublishedArtifactItem, userId: string): PublishedArtifact {
  return {
    id: item.id,
    title: item.title,
    ...(item.description ? { description: item.description } : {}),
    type: item.type as LibraryArtifactType,
    authorName: item.authorName,
    isOwner: item.author === userId,
    size: item.size,
    createdAt: item.createdAt.toISOString(),
    updatedAt: item.updatedAt.toISOString(),
  };
}

function toDetail(
  item: PublishedArtifactItem,
  version: Pick<PublishedArtifactVersion, 'content' | 'identifier'>,
  { userId, canUnpublish }: { userId: string; canUnpublish: boolean },
): PublishedArtifactDetail {
  const summary = toSummary(item, userId);
  return {
    ...summary,
    content: version.content,
    ...(version.identifier ? { identifier: version.identifier } : {}),
    canUnpublish,
    ...(summary.isOwner
      ? {
          source: {
            conversationId: item.source.conversationId,
            messageId: item.source.messageId,
          },
        }
      : {}),
  };
}

const queryString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;

type Handler = (req: ServerRequest, res: Response) => Promise<unknown>;

export interface LibraryHandlers {
  list: Handler;
  get: Handler;
  publish: Handler;
  remove: Handler;
}

/**
 * The artifact library's routes. The host checks sign-in and the `ARTIFACT_LIBRARY` role
 * permissions, and the item's access entry (`VIEW` to open, `DELETE` to unpublish) before
 * `get` and `remove` run.
 */
export function createLibraryHandlers(deps: LibraryDeps): LibraryHandlers {
  async function list(req: ServerRequest, res: Response) {
    const user = req.user;
    if (!user?.id) {
      return refuse(res, { code: LibraryErrorCodes.forbidden });
    }
    try {
      const query = req.query as Record<string, unknown>;
      const scope: LibraryScope = query.scope === 'all' ? 'all' : 'mine';
      const rawType = queryString(query.type);
      const type = rawType ? toLibraryArtifactType(rawType) : undefined;
      if (type === null) {
        return refuse(res, { code: LibraryErrorCodes.invalidRequest });
      }
      const limit = Number.parseInt(queryString(query.limit) ?? '', 10);
      const options: ListPublishedArtifactsOptions = {
        type,
        search: queryString(query.search)?.slice(0, SEARCH_MAX_LENGTH),
        cursor: queryString(query.cursor) ?? null,
        limit: Number.isFinite(limit) ? limit : undefined,
      };
      const canListAll = await deps.canManage(user);
      if (scope === 'all' && !canListAll) {
        return refuse(res, { code: LibraryErrorCodes.forbidden });
      }
      const result = await deps.listPublishedArtifacts(
        scope === 'all' ? options : { ...options, author: user.id },
      );
      const page: PublishedArtifactsPage = {
        artifacts: result.artifacts.map((item) => toSummary(item, user.id)),
        nextCursor: result.nextCursor,
        canListAll,
      };
      return res.json(page);
    } catch (error) {
      logger.error('[artifactLibrary] Error listing items', getSafeErrorMetadata(error));
      return res.status(500).json({ error: 'Error listing the library' });
    }
  }

  async function get(req: ServerRequest, res: Response) {
    const user = req.user;
    const { id } = req.params as { id?: string };
    if (!user?.id || !id) {
      return refuse(res, { code: LibraryErrorCodes.itemNotFound });
    }
    try {
      const [item, version] = await Promise.all([
        deps.getPublishedArtifact(id),
        deps.getPublishedArtifactVersion(id),
      ]);
      if (item == null || version == null) {
        return refuse(res, { code: LibraryErrorCodes.itemNotFound });
      }
      const canUnpublish = item.author === user.id || (await deps.canManage(user));
      return res.json(toDetail(item, version, { userId: user.id, canUnpublish }));
    } catch (error) {
      logger.error('[artifactLibrary] Error reading an item', getSafeErrorMetadata(error));
      return res.status(500).json({ error: 'Error reading the item' });
    }
  }

  async function publish(req: ServerRequest, res: Response) {
    const user = req.user;
    if (!user?.id) {
      return refuse(res, { code: LibraryErrorCodes.forbidden });
    }
    const body = readPublishBody(req.body);
    if (!body.ok) {
      return refuse(res, body.error);
    }
    try {
      const read = await readPublishedContent(deps, {
        userId: user.id,
        messageId: body.value.messageId,
        selector: body.value.selector,
        maxBytes: getLibraryMaxBytes(req.config),
      });
      if (!read.ok) {
        return refuse(res, read.error);
      }
      const { message, type, content, size, identifier, title } = read.value;
      const item = await deps.createPublishedArtifact({
        title: body.value.title,
        description: body.value.description,
        type,
        author: user.id,
        authorName: user.name || user.username || '',
        tenantId: user.tenantId,
        content,
        contentHash: hashArtifactContent(content),
        size,
        artifactTitle: title ?? body.value.title,
        identifier,
        conversationId: message.conversationId,
        messageId: message.messageId,
      });
      try {
        await deps.grantPermission({
          principalType: PrincipalType.USER,
          principalId: user.id,
          resourceType: ResourceType.PUBLISHED_ARTIFACT,
          resourceId: item.id,
          accessRoleId: AccessRoleIds.PUBLISHED_ARTIFACT_OWNER,
          grantedBy: user.id,
        });
      } catch (error) {
        /** An item its author cannot open is of no use to anyone: take it back out. */
        await deps.deletePublishedArtifact(item.id);
        throw error;
      }
      logger.info(`[artifactLibrary] User ${user.id} published ${item.id} (${type}, ${size} B)`);
      return res
        .status(201)
        .json(toDetail(item, { content, identifier }, { userId: user.id, canUnpublish: true }));
    } catch (error) {
      logger.error('[artifactLibrary] Error publishing an artifact', getSafeErrorMetadata(error));
      return res.status(500).json({ error: 'Error publishing the artifact' });
    }
  }

  async function remove(req: ServerRequest, res: Response) {
    const user = req.user;
    const { id } = req.params as { id?: string };
    if (!user?.id || !id) {
      return refuse(res, { code: LibraryErrorCodes.itemNotFound });
    }
    try {
      if (!(await deps.deletePublishedArtifact(id))) {
        return refuse(res, { code: LibraryErrorCodes.itemNotFound });
      }
      logger.info(`[artifactLibrary] User ${user.id} unpublished ${id}`);
      return res.json({ id });
    } catch (error) {
      logger.error('[artifactLibrary] Error unpublishing an item', getSafeErrorMetadata(error));
      return res.status(500).json({ error: 'Error unpublishing the item' });
    }
  }

  return { list, get, publish, remove };
}
