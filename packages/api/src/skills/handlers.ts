import { logger } from '@librechat/data-schemas';
import {
  ResourceType,
  AccessRoleIds,
  PrincipalType,
  EModelEndpoint,
  PermissionBits,
  SKILL_NAME_CONFLICT,
  SKILL_SUGGESTION_STALE,
  resolveSkillLearningConfig,
  SKILL_LEARNING_AUTHOR_ONLY,
  isUserEditableSkillSource,
} from 'librechat-data-provider';
import type {
  TSkill,
  TSkillFile,
  TSkillSummary,
  TSkillWarning,
  TCreateSkill,
  TSkillRevision,
  TUpdateSkillPayload,
  TSkillSuggestion,
  TSkillRevisionSummary,
  TSkillSuggestionRecord,
  TSkillRevisionsResponse,
  TSkillSuggestionsResponse,
  TSkillSuggestionStaleResponse,
  TListSkillFilesResponse,
  TDeleteSkillResponse,
  TSkillNameConflictResponse,
  TDeleteSkillFileResponse,
  TSkillConflictResponse,
  TSkillFileContentResponse,
} from 'librechat-data-provider';
import type {
  ISkill,
  ISkillFile,
  ISkillSummary,
  CreateSkillInput,
  CreateSkillResult,
  UpdateSkillInput,
  SkillRevisionRecord,
  SkillRevisionMethods,
  SkillRevisionSummary,
  SkillSuggestionRecord,
  SkillSuggestionSummary,
  ISkillRevisionPreImage,
  ListSkillsByAccessResult,
  ListSkillsByAccessParams,
  UpdateSkillResult,
  ValidationIssue,
} from '@librechat/data-schemas';
import type { Response } from 'express';
import type { Types } from 'mongoose';
import type { ServerRequest, StrategyFunctions } from '~/types';
import type { LegacySkillDeletionResult } from './cleanup';
import type { SkillDeletionProgress } from './deletion';
import type { SkillRevisionDeps } from './revisions';
import { extractSkillContent, inspectContentWithTraversal } from '~/protection';
import { contentFilterBlockResponse } from '~/middleware/contentFilter';
import { withSkillRevision, recoverSkillRevision } from './revisions';
import { isStorageNotFoundError } from '~/files/encode/utils';
import { getSafeErrorMetadata } from '~/utils/errors';
import { getDeploymentSkillIds } from './deployment';
import { resolveDownloadPath } from '~/storage/path';
import { resolveSkillFilePathParam } from './path';
import { deleteSkillWithRetry } from './cleanup';
import { isDuplicateKeyError } from './errors';
import { parseSkillMarkdown } from './parse';
import { isBinaryBuffer } from './binary';

/** Thin error shape the skill methods throw on validation failure. */
type SkillValidationError = Error & { code?: string; issues?: ValidationIssue[] };

/** Only authorized, loaded SkillFile records may select another storage owner. */
function skillFileDeletionRequest(req: ServerRequest, file: ISkillFile): ServerRequest {
  const ownerId = file.author?.toString();
  if (!ownerId || !req.user) throw new Error('Skill file has no storage owner');
  return { ...req, user: { ...req.user, id: ownerId, _id: file.author } } as ServerRequest;
}

/**
 * All dependencies required to serve skill HTTP requests. Every dep is resolved
 * from the legacy api layer (`~/models`, `PermissionService`) so the TS handlers
 * stay pure — no direct imports of mongoose, no direct filesystem I/O.
 */
export interface SkillsHandlersDeps
  extends SkillRevisionDeps,
    Pick<
      SkillRevisionMethods,
      | 'listSkillRevisions'
      | 'getSkillRevision'
      | 'deleteSkillRevision'
      | 'listSkillSuggestions'
      | 'getSkillSuggestion'
      | 'claimSkillSuggestion'
      | 'releaseSkillSuggestion'
      | 'deleteSkillSuggestion'
    > {
  /** Skill CRUD — from `@librechat/data-schemas` `createMethods` output. */
  createSkill: (data: CreateSkillInput) => Promise<CreateSkillResult>;
  getSkillById: (id: string | Types.ObjectId) => Promise<(ISkill & { _id: Types.ObjectId }) | null>;
  listSkillsByAccess: (params: ListSkillsByAccessParams) => Promise<ListSkillsByAccessResult>;
  updateSkill: (params: {
    id: string;
    expectedVersion: number;
    update: UpdateSkillInput;
  }) => Promise<UpdateSkillResult>;
  deleteSkill: (id: string) => Promise<LegacySkillDeletionResult>;
  deleteSkillById: (id: string) => Promise<SkillDeletionProgress>;
  listSkillFiles: (
    skillId: string | Types.ObjectId,
  ) => Promise<Array<ISkillFile & { _id: Types.ObjectId }>>;
  reconcileSkillFiles?: (skillId: string) => Promise<void>;
  deleteSkillFile: (
    skillId: string | Types.ObjectId,
    relativePath: string,
    expectedFileId?: string,
  ) => Promise<{ deleted: boolean }>;

  /** Access-control primitives from PermissionService. */
  findAccessibleResources: (params: {
    userId: string;
    role?: string | null;
    resourceType: string;
    requiredPermissions: number;
  }) => Promise<Types.ObjectId[]>;
  findPubliclyAccessibleResources: (params: {
    resourceType: string;
    requiredPermissions: number;
  }) => Promise<Types.ObjectId[]>;
  hasPublicPermission: (params: {
    resourceType: string;
    resourceId: string | Types.ObjectId;
    requiredPermissions: number;
  }) => Promise<boolean>;
  grantPermission: (params: {
    principalType: string;
    principalId: string | Types.ObjectId;
    resourceType: string;
    resourceId: string | Types.ObjectId;
    accessRoleId: string;
    grantedBy: string | Types.ObjectId;
  }) => Promise<unknown>;

  /** Single-file lookup + cache update for the download handler. */
  getSkillFileByPath: (
    skillId: string | Types.ObjectId,
    relativePath: string,
  ) => Promise<(ISkillFile & { _id: Types.ObjectId; content?: string; isBinary?: boolean }) | null>;
  updateSkillFileContent: (
    skillId: string | Types.ObjectId,
    relativePath: string,
    update: { content?: string; isBinary?: boolean },
    expectedFileId?: string,
  ) => Promise<void>;

  /** Storage strategy resolver — returns stream/URL helpers keyed by source. */
  getStrategyFunctions: (source: string) => Partial<StrategyFunctions>;

  /** Builds a `Content-Disposition` value that is valid for a file name in any script. */
  getContentDisposition: (filename: string, disposition: 'inline' | 'attachment') => string;

  /** ObjectId validation helper from data-schemas. */
  isValidObjectIdString: (value: unknown) => boolean;
}

/**
 * Narrow an opaque `Record<string, unknown>` frontmatter (as stored in Mongoose
 * `Mixed`) to the wire type. Returns `undefined` for empty/missing frontmatter
 * so clients see a clear absence instead of an empty `{}`.
 */
function serializeFrontmatter(
  frontmatter: Record<string, unknown> | undefined,
): TSkill['frontmatter'] {
  if (!frontmatter || typeof frontmatter !== 'object' || Object.keys(frontmatter).length === 0) {
    return undefined;
  }
  return frontmatter as TSkill['frontmatter'];
}

function serializeSourceMetadata(
  metadata: Record<string, unknown> | undefined,
): TSkill['sourceMetadata'] {
  if (!metadata || typeof metadata !== 'object' || Object.keys(metadata).length === 0) {
    return undefined;
  }
  return metadata as TSkill['sourceMetadata'];
}

/** Converts a skill document to the wire format returned by the API. */
function serializeSkill(
  skill: ISkill & { _id: Types.ObjectId },
  isPublic: boolean | Set<string>,
): TSkill {
  const pub = typeof isPublic === 'boolean' ? isPublic : isPublic.has(skill._id.toString());
  return {
    _id: skill._id.toString(),
    name: skill.name,
    displayTitle: skill.displayTitle,
    description: skill.description,
    body: skill.body,
    frontmatter: serializeFrontmatter(skill.frontmatter),
    category: skill.category,
    disableModelInvocation: skill.disableModelInvocation,
    userInvocable: skill.userInvocable,
    allowedTools: skill.allowedTools,
    author: skill.author.toString(),
    authorName: skill.authorName,
    version: skill.version,
    source: skill.source ?? 'inline',
    sourceMetadata: serializeSourceMetadata(skill.sourceMetadata),
    fileCount: skill.fileCount,
    alwaysApply: skill.alwaysApply,
    learning: skill.learning,
    isPublic: pub,
    tenantId: skill.tenantId,
    createdAt: (skill.createdAt ?? new Date()).toISOString(),
    updatedAt: (skill.updatedAt ?? new Date()).toISOString(),
  };
}

function serializeSkillSummary(
  skill: ISkillSummary & { _id: Types.ObjectId },
  isPublic: boolean | Set<string>,
): TSkillSummary {
  const pub = typeof isPublic === 'boolean' ? isPublic : isPublic.has(skill._id.toString());
  return {
    _id: skill._id.toString(),
    name: skill.name,
    displayTitle: skill.displayTitle,
    description: skill.description,
    category: skill.category,
    disableModelInvocation: skill.disableModelInvocation,
    userInvocable: skill.userInvocable,
    allowedTools: skill.allowedTools,
    author: skill.author.toString(),
    authorName: skill.authorName,
    version: skill.version,
    source: skill.source ?? 'inline',
    sourceMetadata: serializeSourceMetadata(skill.sourceMetadata),
    fileCount: skill.fileCount,
    alwaysApply: skill.alwaysApply,
    learning: skill.learning,
    isPublic: pub,
    tenantId: skill.tenantId,
    createdAt: (skill.createdAt ?? new Date()).toISOString(),
    updatedAt: (skill.updatedAt ?? new Date()).toISOString(),
  };
}

/**
 * A revision as the author sees it. The conversation of an edit someone else made (a
 * collaborator's approved write) is theirs, so its ids are left out.
 */
function serializeRevisionSummary(
  row: SkillRevisionSummary,
  viewer?: string,
): TSkillRevisionSummary {
  /** A row whose user was erased has no owner to show it to. */
  const own = row.userId != null && row.userId === viewer;
  return {
    _id: row.id,
    skillId: row.skillId,
    fromVersion: row.fromVersion,
    toVersion: row.toVersion,
    actor: row.actor,
    mode: row.mode,
    userId: row.userId,
    conversationId: own ? row.conversationId : undefined,
    messageId: own ? row.messageId : undefined,
    agentId: row.agentId,
    reason: row.reason,
    title: row.title,
    held: row.held,
    createdAt: row.createdAt.toISOString(),
  };
}

function serializePreImage(preImage: ISkillRevisionPreImage): TSkillRevision['preImage'] {
  return {
    name: preImage.name,
    description: preImage.description,
    body: preImage.body,
    frontmatter: serializeFrontmatter(preImage.frontmatter),
    alwaysApply: preImage.alwaysApply,
  };
}

function serializeRevision(row: SkillRevisionRecord, viewer?: string): TSkillRevision {
  return { ...serializeRevisionSummary(row, viewer), preImage: serializePreImage(row.preImage) };
}

/** A suggestion as the author sees it. An edit a collaborator's run queued came from their
 *  conversation, so its ids are left out, as on a revision. */
function serializeSuggestion(row: SkillSuggestionSummary, viewer?: string): TSkillSuggestion {
  const own = row.userId != null && row.userId === viewer;
  return {
    _id: row.id,
    skillId: row.skillId,
    fromVersion: row.fromVersion,
    userId: row.userId,
    conversationId: own ? row.conversationId : undefined,
    messageId: own ? row.messageId : undefined,
    agentId: row.agentId,
    reason: row.reason,
    title: row.title,
    held: row.held,
    createdAt: row.createdAt.toISOString(),
  };
}

function serializeSuggestionRecord(
  row: SkillSuggestionRecord,
  viewer?: string,
): TSkillSuggestionRecord {
  return { ...serializeSuggestion(row, viewer), proposed: serializePreImage(row.proposed) };
}

function serializeSkillFile(file: ISkillFile & { _id: Types.ObjectId }): TSkillFile {
  return {
    _id: file._id.toString(),
    skillId: file.skillId.toString(),
    relativePath: file.relativePath,
    file_id: file.file_id,
    filename: file.filename,
    filepath: file.filepath,
    storageKey: file.storageKey,
    storageRegion: file.storageRegion,
    source: file.source as TSkillFile['source'],
    sourceMetadata: file.sourceMetadata as TSkillFile['sourceMetadata'],
    mimeType: file.mimeType,
    bytes: file.bytes,
    category: file.category,
    isExecutable: file.isExecutable,
    author: file.author.toString(),
    tenantId: file.tenantId,
    createdAt: (file.createdAt ?? new Date()).toISOString(),
    updatedAt: (file.updatedAt ?? new Date()).toISOString(),
  };
}

/**
 * Attach non-blocking coaching warnings to a serialized skill response.
 * Called from `createHandler` and `patchHandler` so clients can show inline
 * feedback (e.g. "description too short") without the write being rejected.
 * Only warning-severity issues come through here — errors are thrown by
 * `createSkill`/`updateSkill` before we reach this point.
 */
function attachWarnings(skill: TSkill, warnings: ValidationIssue[]): TSkill {
  if (!warnings || warnings.length === 0) {
    return skill;
  }
  return {
    ...skill,
    warnings: warnings.map((w) => ({
      field: w.field,
      code: w.code,
      message: w.message,
      severity: 'warning' as const,
    })) satisfies TSkillWarning[],
  };
}

function isValidationError(error: unknown): error is SkillValidationError {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  return code === 'SKILL_VALIDATION_FAILED' || code === 'SKILL_FILE_VALIDATION_FAILED';
}

function parseLimit(raw: unknown): number {
  const parsed = parseInt(String(raw ?? '20'), 10);
  if (Number.isNaN(parsed)) {
    return 20;
  }
  return Math.min(Math.max(1, parsed), 100);
}

function blockFilteredSkillContent(
  req: ServerRequest,
  res: Response,
  input: TCreateSkill | TUpdateSkillPayload,
): boolean {
  if (req.config?.filters == null) {
    return false;
  }
  const inlineFrontmatter =
    typeof input.body === 'string' ? parseSkillMarkdown(input.body).frontmatter : undefined;
  const { finding, traversalError } = inspectContentWithTraversal(
    () =>
      extractSkillContent({
        name: input.name,
        displayTitle: input.displayTitle,
        description: input.description,
        body: input.body,
        frontmatter: {
          ...inlineFrontmatter,
          ...(input.frontmatter as Record<string, unknown> | undefined),
        },
        category: input.category,
      }),
    { filters: req.config?.filters },
  );
  if (finding != null) {
    res.status(400).json(contentFilterBlockResponse(finding));
    return true;
  }
  if (traversalError != null) {
    res.status(traversalError.statusCode).json(traversalError.body);
    return true;
  }
  return false;
}

/**
 * A skill's learning mode is its author's call. EDIT access and `canManageSkills` do not stand
 * in for it, so the author must match in the same tenant.
 */
function isSkillAuthor(skill: ISkill, user: ServerRequest['user']): boolean {
  return (
    user?.id != null &&
    skill.author.toString() === user.id &&
    (skill.tenantId || null) === (user.tenantId || null)
  );
}

type SkillResponseOptions = { includePublicStatus?: boolean };

type SkillListOptions = Pick<ListSkillsByAccessParams, 'manageTenantId' | 'limit' | 'cursor'>;

/**
 * Factory for the typed Express handlers served at `/api/skills`.
 * The legacy `api/server/routes/skills.js` imports this, passes in concrete
 * deps from `~/models` + `PermissionService`, and wires the returned handlers
 * onto the Express router.
 */
export function createSkillsHandlers(deps: SkillsHandlersDeps): {
  list: (req: ServerRequest, res: Response, options?: SkillListOptions) => Promise<Response>;
  create: (req: ServerRequest, res: Response) => Promise<Response>;
  get: (req: ServerRequest, res: Response, options?: SkillResponseOptions) => Promise<Response>;
  patch: (req: ServerRequest, res: Response, options?: SkillResponseOptions) => Promise<Response>;
  delete: (req: ServerRequest, res: Response) => Promise<Response>;
  listFiles: (req: ServerRequest, res: Response) => Promise<Response>;
  downloadFile: (req: ServerRequest, res: Response) => Promise<Response | undefined>;
  deleteFile: (req: ServerRequest, res: Response) => Promise<Response>;
  listRevisions: (req: ServerRequest, res: Response) => Promise<Response>;
  getRevision: (req: ServerRequest, res: Response) => Promise<Response>;
  restoreRevision: (req: ServerRequest, res: Response) => Promise<Response>;
  deleteRevision: (req: ServerRequest, res: Response) => Promise<Response>;
  listSuggestions: (req: ServerRequest, res: Response) => Promise<Response>;
  getSuggestion: (req: ServerRequest, res: Response) => Promise<Response>;
  approveSuggestion: (req: ServerRequest, res: Response) => Promise<Response>;
  dismissSuggestion: (req: ServerRequest, res: Response) => Promise<Response>;
} {
  const {
    createSkill,
    getSkillById,
    listSkillsByAccess,
    updateSkill,
    deleteSkill,
    deleteSkillById,
    listSkillFiles,
    deleteSkillFile,
    getSkillFileByPath,
    updateSkillFileContent,
    getStrategyFunctions,
    findAccessibleResources,
    findPubliclyAccessibleResources,
    hasPublicPermission,
    grantPermission,
    isValidObjectIdString,
    listSkillRevisions,
    getSkillRevision,
    deleteSkillRevision,
    listSkillSuggestions,
    getSkillSuggestion,
    claimSkillSuggestion,
    releaseSkillSuggestion,
    deleteSkillSuggestion,
  } = deps;

  /** O(1) public check for a single skill (avoids fetching all public IDs). */
  async function isSkillPublic(skillId: string | Types.ObjectId): Promise<boolean> {
    try {
      return await hasPublicPermission({
        resourceType: ResourceType.SKILL,
        resourceId: skillId,
        requiredPermissions: PermissionBits.VIEW,
      });
    } catch {
      return false;
    }
  }

  async function listHandler(req: ServerRequest, res: Response, options?: SkillListOptions) {
    try {
      const user = req.user;
      if (!user || !user.id) {
        return res.status(401).json({ error: 'Authentication required' });
      }
      const { category, search, limit, cursor } = req.query as {
        category?: string;
        search?: string;
        limit?: string;
        cursor?: string;
      };
      const parsedLimit = parseLimit(limit);

      const [accessibleIds, publicIds] = options?.manageTenantId
        ? [getDeploymentSkillIds(), []]
        : await Promise.all([
            findAccessibleResources({
              userId: user.id,
              role: user.role,
              resourceType: ResourceType.SKILL,
              requiredPermissions: PermissionBits.VIEW,
            }),
            findPubliclyAccessibleResources({
              resourceType: ResourceType.SKILL,
              requiredPermissions: PermissionBits.VIEW,
            }),
          ]);

      const mergedIds = Array.from(
        new Map([...accessibleIds, ...publicIds].map((id) => [id.toString(), id])).values(),
      );

      const result = await listSkillsByAccess({
        accessibleIds: mergedIds,
        category: typeof category === 'string' && category.length > 0 ? category : undefined,
        search: typeof search === 'string' && search.length > 0 ? search : undefined,
        manageTenantId: options?.manageTenantId,
        limit: options?.limit ?? parsedLimit,
        cursor:
          options?.cursor ?? (typeof cursor === 'string' && cursor.length > 0 ? cursor : null),
      });

      const publicSet = new Set(publicIds.map((id) => id.toString()));
      const skills = result.skills.map((s) => serializeSkillSummary(s, publicSet));

      return res.status(200).json({
        skills,
        has_more: result.has_more,
        after: result.after,
      });
    } catch (error) {
      logger.error('[GET /skills] Error listing skills', error);
      return res.status(500).json({ error: 'Error listing skills' });
    }
  }

  async function createHandler(req: ServerRequest, res: Response) {
    try {
      const user = req.user;
      if (!user || !user.id) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      const body = (req.body ?? {}) as TCreateSkill;

      if (!body.name || typeof body.name !== 'string') {
        return res.status(400).json({ error: 'Skill name is required' });
      }
      if (!body.description || typeof body.description !== 'string') {
        return res.status(400).json({ error: 'Skill description is required' });
      }
      if (blockFilteredSkillContent(req, res, body)) {
        return res;
      }

      const authorId = (user._id ?? user.id) as unknown as Types.ObjectId;
      const authorName = user.name ?? user.username ?? 'Unknown';

      let createResult: CreateSkillResult;
      try {
        createResult = await createSkill({
          name: body.name,
          displayTitle: body.displayTitle,
          description: body.description,
          body: body.body,
          frontmatter: body.frontmatter as Record<string, unknown> | undefined,
          category: body.category,
          alwaysApply: body.alwaysApply,
          author: authorId,
          authorName,
          tenantId: user.tenantId,
        });
      } catch (error) {
        if (isValidationError(error)) {
          return res.status(400).json({ error: 'Validation failed', issues: error.issues });
        }
        if (isDuplicateKeyError(error)) {
          return res.status(409).json({ error: 'A skill with this name already exists' });
        }
        throw error;
      }

      const { skill, warnings } = createResult;

      try {
        await grantPermission({
          principalType: PrincipalType.USER,
          principalId: user.id,
          resourceType: ResourceType.SKILL,
          resourceId: skill._id,
          accessRoleId: AccessRoleIds.SKILL_OWNER,
          grantedBy: user.id,
        });
      } catch (permissionError) {
        logger.error(
          `[POST /skills] Failed to grant owner permission for skill ${skill._id.toString()}, rolling back:`,
          permissionError,
        );
        try {
          const deletion = await deleteSkillWithRetry(deleteSkill, skill._id.toString());
          if (!deletion.cleanupComplete && !deletion.cleanupDeferred) {
            logger.error(
              `[POST /skills] Compensating delete incomplete for orphaned skill ${skill._id.toString()}: ${deletion.failedCleanupSteps.join(', ') || 'pending'}`,
            );
          }
        } catch (rollbackError) {
          logger.error(
            `[POST /skills] Compensating delete failed for orphaned skill ${skill._id.toString()}:`,
            rollbackError,
          );
        }
        return res.status(500).json({ error: 'Failed to initialize skill permissions' });
      }

      // A freshly created skill has no PUBLIC ACL entry, so `isPublic` is
      // always false. Skip the DB round-trip.
      return res
        .status(201)
        .json(attachWarnings(serializeSkill(skill, new Set<string>()), warnings));
    } catch (error) {
      logger.error('[POST /skills] Error creating skill', error);
      return res.status(500).json({ error: 'Error creating skill' });
    }
  }

  async function getHandler(req: ServerRequest, res: Response, options?: SkillResponseOptions) {
    try {
      const { id } = req.params as { id: string };
      // The canAccessSkillResource middleware already resolved the skill via
      // getSkillById as its idResolver and stashed it on req.resourceAccess.resourceInfo.
      // Reuse it to avoid a second DB round-trip.
      const resolved = (
        req as ServerRequest & {
          resourceAccess?: { resourceInfo?: ISkill & { _id: Types.ObjectId } };
        }
      ).resourceAccess?.resourceInfo;
      const skill = resolved ?? (await getSkillById(id));
      if (!skill) {
        return res.status(404).json({ error: 'Skill not found' });
      }
      const pub = options?.includePublicStatus === false ? false : await isSkillPublic(skill._id);
      return res.status(200).json(serializeSkill(skill, pub));
    } catch (error) {
      logger.error('[GET /skills/:id] Error fetching skill', error);
      return res.status(500).json({ error: 'Error fetching skill' });
    }
  }

  /** The response a compare-and-swap skill write earns, shared by PATCH and a revision restore. */
  async function respondWithUpdate(
    res: Response,
    id: string,
    result: UpdateSkillResult,
    options?: SkillResponseOptions,
  ) {
    if (result.status === 'not_found') {
      return res.status(404).json({ error: 'Skill not found' });
    }
    const pub = options?.includePublicStatus === false ? false : await isSkillPublic(id);
    if (result.status === 'conflict') {
      const conflict: TSkillConflictResponse = {
        error: 'skill_version_conflict',
        current: serializeSkill(result.current, pub),
      };
      return res.status(409).json(conflict);
    }
    return res.status(200).json(attachWarnings(serializeSkill(result.skill, pub), result.warnings));
  }

  async function patchHandler(req: ServerRequest, res: Response, options?: SkillResponseOptions) {
    try {
      const { id } = req.params as { id: string };
      const body = (req.body ?? {}) as TUpdateSkillPayload & { expectedVersion?: number };
      const { expectedVersion, ...rest } = body;
      // `typeof NaN === 'number'` is true, so we need the stricter isFinite/isInteger
      // checks below to avoid NaN passing through and triggering a misleading 409
      // (MongoDB's `{ version: NaN }` never matches, so the handler would fall
      // through to the conflict branch and leak the current skill state).
      if (
        typeof expectedVersion !== 'number' ||
        !Number.isFinite(expectedVersion) ||
        !Number.isInteger(expectedVersion) ||
        expectedVersion < 1
      ) {
        return res
          .status(400)
          .json({ error: 'expectedVersion is required and must be a positive integer' });
      }

      const resolved = (
        req as ServerRequest & {
          resourceAccess?: { resourceInfo?: ISkill & { _id: Types.ObjectId } };
        }
      ).resourceAccess?.resourceInfo;
      const current = resolved ?? (await getSkillById(id));
      if (current && !isUserEditableSkillSource(current.source)) {
        return res.status(403).json({ error: 'Externally managed skills are read-only' });
      }

      const update: UpdateSkillInput = {};
      if (rest.name !== undefined) update.name = rest.name;
      if (rest.displayTitle !== undefined) update.displayTitle = rest.displayTitle;
      if (rest.description !== undefined) update.description = rest.description;
      if (rest.body !== undefined) update.body = rest.body;
      if (rest.frontmatter !== undefined) {
        update.frontmatter = rest.frontmatter as Record<string, unknown>;
      }
      if (rest.category !== undefined) update.category = rest.category;
      if (rest.alwaysApply !== undefined) update.alwaysApply = rest.alwaysApply;
      if (rest.learning !== undefined) {
        // The middleware already loaded the skill; fall back to a read when the handler is
        // called without it.
        const skill =
          (
            req as ServerRequest & {
              resourceAccess?: { resourceInfo?: ISkill & { _id: Types.ObjectId } };
            }
          ).resourceAccess?.resourceInfo ?? (await getSkillById(id));
        if (!skill) {
          return res.status(404).json({ error: 'Skill not found' });
        }
        if (!isSkillAuthor(skill, req.user)) {
          return res.status(403).json({
            error: 'Only the author of a skill can change its learning mode',
            code: SKILL_LEARNING_AUTHOR_ONLY,
          });
        }
        update.learning = rest.learning;
      }

      if (Object.keys(update).length === 0) {
        return res.status(400).json({ error: 'At least one field must be provided for update' });
      }
      if (blockFilteredSkillContent(req, res, rest)) {
        return res;
      }

      let result: UpdateSkillResult;
      try {
        result = await updateSkill({ id, expectedVersion, update });
      } catch (error) {
        if (isValidationError(error)) {
          return res.status(400).json({ error: 'Validation failed', issues: error.issues });
        }
        if (isDuplicateKeyError(error)) {
          return res.status(409).json({ error: 'A skill with this name already exists' });
        }
        throw error;
      }

      return await respondWithUpdate(res, id, result, options);
    } catch (error) {
      logger.error('[PATCH /skills/:id] Error updating skill', error);
      return res.status(500).json({ error: 'Error updating skill' });
    }
  }

  /**
   * Revisions are the author's: anyone else, EDIT access or not, gets the answer a missing skill
   * gets. Responds itself and returns `undefined` when the caller may not go on.
   */
  async function authoredSkill(req: ServerRequest, res: Response, id: string) {
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ error: 'Authentication required' });
      return undefined;
    }
    /** The access middleware in front of these routes already loaded the skill. */
    const loaded = (
      req as ServerRequest & {
        resourceAccess?: { resourceInfo?: ISkill & { _id: Types.ObjectId } };
      }
    ).resourceAccess?.resourceInfo;
    let skill: (ISkill & { _id: Types.ObjectId }) | null = null;
    if (loaded != null && loaded._id?.toString() === id) {
      skill = loaded;
    } else if (isValidObjectIdString(id)) {
      skill = await getSkillById(id);
    }
    if (skill == null || !isSkillAuthor(skill, req.user)) {
      res.status(404).json({ error: 'Skill not found' });
      return undefined;
    }
    return { skill, userId };
  }

  async function listRevisionsHandler(req: ServerRequest, res: Response) {
    try {
      const { id } = req.params as { id: string };
      const authored = await authoredSkill(req, res, id);
      if (authored == null) {
        return res;
      }
      await recoverSkillRevision(deps, authored.skill);
      const rows = await listSkillRevisions({ skillId: id });
      const response: TSkillRevisionsResponse = {
        revisions: rows.map((row) => serializeRevisionSummary(row, authored.userId)),
      };
      return res.status(200).json(response);
    } catch (error) {
      logger.error('[GET /skills/:id/revisions] Error', getSafeErrorMetadata(error));
      return res.status(500).json({ error: 'Error listing skill revisions' });
    }
  }

  async function getRevisionHandler(req: ServerRequest, res: Response) {
    try {
      const { id, revisionId } = req.params as { id: string; revisionId: string };
      const authored = await authoredSkill(req, res, id);
      if (authored == null) {
        return res;
      }
      const row = await getSkillRevision({ skillId: id, revisionId });
      if (row == null) {
        return res.status(404).json({ error: 'Revision not found' });
      }
      return res.status(200).json(serializeRevision(row, authored.userId));
    } catch (error) {
      logger.error('[GET /skills/:id/revisions/:revisionId] Error', getSafeErrorMetadata(error));
      return res.status(500).json({ error: 'Error fetching skill revision' });
    }
  }

  /**
   * Writes a revision's pre-image back through the same compare-and-swap PATCH uses, and records
   * what it replaced as a revision of its own, so a restore can be undone like any other edit. The
   * skill's learning mode is not part of a revision and stays as it is.
   */
  async function restoreRevisionHandler(req: ServerRequest, res: Response) {
    try {
      const { id, revisionId } = req.params as { id: string; revisionId: string };
      const authored = await authoredSkill(req, res, id);
      if (authored == null) {
        return res;
      }
      const { skill, userId } = authored;
      if (!isUserEditableSkillSource(skill.source)) {
        return res.status(403).json({ error: 'Externally managed skills are read-only' });
      }
      const { expectedVersion } = (req.body ?? {}) as { expectedVersion?: unknown };
      if (
        typeof expectedVersion !== 'number' ||
        !Number.isInteger(expectedVersion) ||
        expectedVersion < 1
      ) {
        return res
          .status(400)
          .json({ error: 'expectedVersion is required and must be a positive integer' });
      }
      const revision = await getSkillRevision({ skillId: id, revisionId });
      if (revision == null) {
        return res.status(404).json({ error: 'Revision not found' });
      }
      const { preImage } = revision;
      const update: UpdateSkillInput = {
        name: preImage.name,
        description: preImage.description,
        body: preImage.body,
        frontmatter: preImage.frontmatter ?? {},
      };
      update.alwaysApply = preImage.alwaysApply ?? false;
      if (
        blockFilteredSkillContent(req, res, {
          name: preImage.name,
          description: preImage.description,
          body: preImage.body,
          frontmatter: serializeFrontmatter(preImage.frontmatter),
        })
      ) {
        return res;
      }
      if (skill.version !== expectedVersion) {
        return await respondWithUpdate(res, id, { status: 'conflict', current: skill });
      }

      const { revisions } = resolveSkillLearningConfig(
        req.config?.endpoints?.[EModelEndpoint.agents]?.skills?.learning,
      );
      let result: UpdateSkillResult;
      try {
        result = await withSkillRevision(
          deps,
          {
            skill: {
              _id: skill._id.toString(),
              author: skill.author.toString(),
              tenantId: skill.tenantId,
              version: skill.version,
              name: skill.name,
              description: skill.description,
              body: skill.body,
              frontmatter: skill.frontmatter,
              alwaysApply: skill.alwaysApply,
              revisionAttempt: skill.revisionAttempt,
            },
            context: { actor: 'restore', userId, mode: skill.learning ?? 'off' },
            revisions,
          },
          (revisionAttempt) =>
            updateSkill({ id, expectedVersion, update: { ...update, revisionAttempt } }),
        );
      } catch (error) {
        if (isValidationError(error)) {
          return res.status(400).json({ error: 'Validation failed', issues: error.issues });
        }
        if (isDuplicateKeyError(error)) {
          const conflict: TSkillNameConflictResponse = {
            error: 'A skill with this name already exists',
            code: SKILL_NAME_CONFLICT,
          };
          return res.status(409).json(conflict);
        }
        throw error;
      }
      return await respondWithUpdate(res, id, result);
    } catch (error) {
      logger.error(
        '[POST /skills/:id/revisions/:revisionId/restore] Error',
        getSafeErrorMetadata(error),
      );
      return res.status(500).json({ error: 'Error restoring skill revision' });
    }
  }

  async function deleteRevisionHandler(req: ServerRequest, res: Response) {
    try {
      const { id, revisionId } = req.params as { id: string; revisionId: string };
      if ((await authoredSkill(req, res, id)) == null) {
        return res;
      }
      if (!(await deleteSkillRevision({ skillId: id, revisionId }))) {
        return res.status(404).json({ error: 'Revision not found' });
      }
      return res.status(204).end();
    } catch (error) {
      logger.error('[DELETE /skills/:id/revisions/:revisionId] Error', getSafeErrorMetadata(error));
      return res.status(500).json({ error: 'Error deleting skill revision' });
    }
  }

  async function listSuggestionsHandler(req: ServerRequest, res: Response) {
    try {
      const { id } = req.params as { id: string };
      const authored = await authoredSkill(req, res, id);
      if (authored == null) {
        return res;
      }
      /** An approval that wrote the skill but never committed leaves the queue here. */
      await recoverSkillRevision(deps, authored.skill);
      const rows = await listSkillSuggestions({ skillId: id });
      const response: TSkillSuggestionsResponse = {
        suggestions: rows.map((row) => serializeSuggestion(row, authored.userId)),
      };
      return res.status(200).json(response);
    } catch (error) {
      logger.error('[GET /skills/:id/suggestions] Error', getSafeErrorMetadata(error));
      return res.status(500).json({ error: 'Error listing skill suggestions' });
    }
  }

  async function getSuggestionHandler(req: ServerRequest, res: Response) {
    try {
      const { id, suggestionId } = req.params as { id: string; suggestionId: string };
      const authored = await authoredSkill(req, res, id);
      if (authored == null) {
        return res;
      }
      const row = await getSkillSuggestion({ skillId: id, suggestionId });
      if (row == null) {
        return res.status(404).json({ error: 'Suggestion not found' });
      }
      return res.status(200).json(serializeSuggestionRecord(row, authored.userId));
    } catch (error) {
      logger.error(
        '[GET /skills/:id/suggestions/:suggestionId] Error',
        getSafeErrorMetadata(error),
      );
      return res.status(500).json({ error: 'Error fetching skill suggestion' });
    }
  }

  /**
   * Applies a suggestion through the compare-and-swap PATCH uses, against the version the
   * suggestion was written for. A skill that moved on since discards the suggestion instead, so
   * an edit the author never saw against the current text cannot go live. The write records its
   * own revision the way every reviewed write does (the pre-image row and the attempt id stamped
   * in the same write, recovered on the next write or listing), so an applied edit always has a
   * revision and Undo, even when its suggestion expired or was dismissed meanwhile. The claim only
   * keeps a second approval or a dismissal from taking the suggestion while this one runs.
   */
  async function approveSuggestionHandler(req: ServerRequest, res: Response) {
    try {
      const { id, suggestionId } = req.params as { id: string; suggestionId: string };
      const authored = await authoredSkill(req, res, id);
      if (authored == null) {
        return res;
      }
      const { skill, userId } = authored;
      if (!isUserEditableSkillSource(skill.source)) {
        return res.status(403).json({ error: 'Externally managed skills are read-only' });
      }
      const { revisions } = resolveSkillLearningConfig(
        req.config?.endpoints?.[EModelEndpoint.agents]?.skills?.learning,
      );
      const suggestion = await claimSkillSuggestion({ skillId: id, suggestionId });
      if (suggestion == null) {
        return res.status(404).json({ error: 'Suggestion not found' });
      }
      const { claim } = suggestion;
      let settled = false;
      const release = async (discard: boolean) => {
        settled = true;
        await releaseSkillSuggestion({ skillId: id, suggestionId, claim, discard });
      };
      let result: UpdateSkillResult;
      try {
        const { proposed, fromVersion } = suggestion;
        const blocked = blockFilteredSkillContent(req, res, {
          name: proposed.name,
          description: proposed.description,
          body: proposed.body,
          frontmatter: serializeFrontmatter(proposed.frontmatter),
        });
        if (blocked) {
          await release(false);
          return res;
        }
        const stale = async () => {
          await release(true);
          const response: TSkillSuggestionStaleResponse = {
            error: 'The skill changed since this suggestion was made',
            code: SKILL_SUGGESTION_STALE,
          };
          return res.status(409).json(response);
        };
        if (skill.version !== fromVersion) {
          return await stale();
        }
        /** The edit came from its editor's conversation, which goes with it only when the
         *  approver is that editor; the revision is credited to the approver. */
        const own = suggestion.userId === userId;
        const update: UpdateSkillInput = {
          description: proposed.description,
          body: proposed.body,
          ...(proposed.frontmatter !== undefined ? { frontmatter: proposed.frontmatter } : {}),
          ...(proposed.alwaysApply !== undefined ? { alwaysApply: proposed.alwaysApply } : {}),
        };
        try {
          result = await withSkillRevision(
            deps,
            {
              skill: {
                _id: skill._id.toString(),
                author: skill.author.toString(),
                tenantId: skill.tenantId,
                version: skill.version,
                name: skill.name,
                description: skill.description,
                body: skill.body,
                frontmatter: skill.frontmatter,
                alwaysApply: skill.alwaysApply,
                revisionAttempt: skill.revisionAttempt,
              },
              context: {
                actor: 'agent',
                userId,
                mode: 'automatic',
                verdict: 'review',
                agentId: suggestion.agentId,
                reason: suggestion.reason,
                title: suggestion.title,
                held: suggestion.held,
                ...(own && {
                  conversationId: suggestion.conversationId,
                  messageId: suggestion.messageId,
                }),
              },
              revisions,
            },
            (revisionAttempt) =>
              updateSkill({
                id,
                expectedVersion: fromVersion,
                update: { ...update, revisionAttempt },
              }),
          );
        } catch (error) {
          if (isValidationError(error)) {
            await release(false);
            return res.status(400).json({ error: 'Validation failed', issues: error.issues });
          }
          if (isDuplicateKeyError(error)) {
            await release(false);
            const conflict: TSkillNameConflictResponse = {
              error: 'A skill with this name already exists',
              code: SKILL_NAME_CONFLICT,
            };
            return res.status(409).json(conflict);
          }
          throw error;
        }
        if (result.status === 'conflict') {
          return await stale();
        }
        /** Written or gone either way: the suggestion leaves the queue. */
        await release(true);
      } finally {
        /** An unexpected failure before the write leaves the suggestion in the queue. */
        if (!settled) {
          await releaseSkillSuggestion({ skillId: id, suggestionId, claim, discard: false }).catch(
            () => undefined,
          );
        }
      }
      return await respondWithUpdate(res, id, result);
    } catch (error) {
      logger.error(
        '[POST /skills/:id/suggestions/:suggestionId/approve] Error',
        getSafeErrorMetadata(error),
      );
      return res.status(500).json({ error: 'Error approving skill suggestion' });
    }
  }

  async function dismissSuggestionHandler(req: ServerRequest, res: Response) {
    try {
      const { id, suggestionId } = req.params as { id: string; suggestionId: string };
      if ((await authoredSkill(req, res, id)) == null) {
        return res;
      }
      if (!(await deleteSkillSuggestion({ skillId: id, suggestionId }))) {
        return res.status(404).json({ error: 'Suggestion not found' });
      }
      return res.status(204).end();
    } catch (error) {
      logger.error(
        '[DELETE /skills/:id/suggestions/:suggestionId] Error',
        getSafeErrorMetadata(error),
      );
      return res.status(500).json({ error: 'Error dismissing skill suggestion' });
    }
  }

  async function deleteHandler(req: ServerRequest, res: Response) {
    try {
      const { id } = req.params as { id: string };
      if (!isValidObjectIdString(id)) {
        return res.status(400).json({ error: 'Invalid skill id' });
      }

      const progress = await deleteSkillById(id);
      if (!progress.found) {
        return res.status(404).json({ error: 'Skill not found' });
      }
      const response: TDeleteSkillResponse = {
        id,
        deleted: true,
        cleanupComplete: progress.cleanupComplete,
        ...(progress.cleanupDeferred && { cleanupDeferred: true }),
      };
      return res.status(200).json(response);
    } catch (error) {
      logger.error('[DELETE /skills/:id] Error deleting skill', getSafeErrorMetadata(error));
      return res.status(500).json({ error: 'Error deleting skill' });
    }
  }

  async function listFilesHandler(req: ServerRequest, res: Response) {
    try {
      const { id } = req.params as { id: string };
      const rows = await listSkillFiles(id);
      const response: TListSkillFilesResponse = { files: rows.map(serializeSkillFile) };
      return res.status(200).json(response);
    } catch (error) {
      logger.error('[GET /skills/:id/files] Error listing skill files', error);
      return res.status(500).json({ error: 'Error listing skill files' });
    }
  }

  const SAFE_INLINE_MIMES = new Set([
    'image/png',
    'image/jpeg',
    'image/gif',
    'image/webp',
    'image/avif',
    'image/bmp',
  ]);
  const MAX_TEXT_CACHE_BYTES = 512 * 1024;
  const MAX_JSON_CONTENT_BYTES = 1024 * 1024;

  async function downloadFileHandler(req: ServerRequest, res: Response) {
    try {
      const { id } = req.params as { id: string };
      const decodedPath = resolveSkillFilePathParam(
        (req.params as { relativePath?: string | string[] }).relativePath,
      );
      if (decodedPath == null) {
        return res.status(404).json({ error: 'Skill file not found' });
      }

      // SKILL.md is the skill body itself, not a SkillFile document
      if (decodedPath === 'SKILL.md') {
        const resolved = (
          req as ServerRequest & {
            resourceAccess?: { resourceInfo?: ISkill & { _id: Types.ObjectId } };
          }
        ).resourceAccess?.resourceInfo;
        const skill = resolved ?? (await getSkillById(id));
        if (!skill) {
          return res.status(404).json({ error: 'Skill not found' });
        }
        const response: TSkillFileContentResponse = {
          content: skill.body,
          mimeType: 'text/markdown',
          isBinary: false,
          relativePath: 'SKILL.md',
          filename: 'SKILL.md',
          bytes: Buffer.byteLength(skill.body, 'utf-8'),
        };
        return res.status(200).json(response);
      }

      const file = await getSkillFileByPath(id, decodedPath);
      if (!file) {
        return res.status(404).json({ error: 'Skill file not found' });
      }

      const strategy = getStrategyFunctions(file.source);
      if (!strategy.getDownloadStream) {
        return res.status(501).json({ error: 'Download not supported for this storage backend' });
      }

      // Raw mode: stream the file with its Content-Type (for images / downloads).
      // Non-image files use Content-Disposition: attachment to prevent stored XSS
      // (an uploaded .html served inline from this origin would execute scripts
      // with access to the user's session). Images stay inline for <img> rendering.
      if (req.query.raw === 'true') {
        const isImageMime = SAFE_INLINE_MIMES.has(file.mimeType);
        const stream = await strategy.getDownloadStream(req, resolveDownloadPath(file));
        res.setHeader('Content-Type', file.mimeType);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader(
          'Content-Disposition',
          deps.getContentDisposition(file.filename, isImageMime ? 'inline' : 'attachment'),
        );
        stream.on('error', (err: Error) => {
          if (!res.headersSent) {
            res.removeHeader('Content-Type');
            res.removeHeader('Content-Disposition');
            if (isStorageNotFoundError(err)) {
              logger.warn('[downloadFile] Stored skill file missing:', getSafeErrorMetadata(err));
              res.status(404).json({ error: 'Skill file not found' });
              return;
            }
            logger.error('[downloadFile] Stream error:', getSafeErrorMetadata(err));
            res.status(500).json({ error: 'Error streaming file' });
          } else {
            logger.error(
              '[downloadFile] Stream error after headers sent:',
              getSafeErrorMetadata(err),
            );
            res.destroy();
          }
        });
        /** Release the upstream when the client leaves before the body is flushed. */
        res.once('close', () => {
          if ('destroy' in stream && typeof stream.destroy === 'function') {
            stream.destroy();
          }
        });
        stream.pipe(res);
        return;
      }

      const base: Omit<TSkillFileContentResponse, 'content' | 'isBinary'> = {
        fileId: file.file_id,
        mimeType: file.mimeType,
        relativePath: file.relativePath,
        filename: file.filename,
        bytes: file.bytes,
      };

      // Already flagged binary — skip storage entirely
      if (file.isBinary === true) {
        return res.status(200).json({ ...base, isBinary: true });
      }

      // Text content already cached in DB
      if (file.content != null) {
        return res.status(200).json({ ...base, isBinary: false, content: file.content });
      }

      // Single-loop stream read: check binary after 8 KB, then either
      // destroy (binary) or continue reading (text) in the same iteration.
      // N.B. breaking out of `for await...of` destroys the stream via
      // iterator.return(), so we must NOT use break + a second loop.
      const stream = await strategy.getDownloadStream(req, resolveDownloadPath(file));
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let binaryChecked = false;

      for await (const raw of stream) {
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        chunks.push(chunk);
        totalBytes += chunk.length;

        if (!binaryChecked && totalBytes >= 8192) {
          binaryChecked = true;
          if (isBinaryBuffer(Buffer.concat(chunks))) {
            updateSkillFileContent(id, decodedPath, { isBinary: true }, file.file_id).catch((e) =>
              logger.error('[downloadFile] Cache write failed:', e),
            );
            if ('destroy' in stream && typeof stream.destroy === 'function') {
              stream.destroy();
            }
            return res.status(200).json({ ...base, isBinary: true });
          }
        }

        // Cap JSON response size — files beyond this must use ?raw=true.
        // No cache write here: { isBinary: false } without content provides
        // no fast-path on subsequent reads, so we skip the DB round-trip.
        if (totalBytes > MAX_JSON_CONTENT_BYTES) {
          if ('destroy' in stream && typeof stream.destroy === 'function') {
            stream.destroy();
          }
          return res.status(200).json({ ...base, isBinary: false });
        }
      }

      const buffer = Buffer.concat(chunks);
      if (isBinaryBuffer(buffer)) {
        updateSkillFileContent(id, decodedPath, { isBinary: true }, file.file_id).catch((e) =>
          logger.error('[downloadFile] Cache write failed:', e),
        );
        return res.status(200).json({ ...base, isBinary: true });
      }

      const text = buffer.toString('utf-8');
      if (buffer.length <= MAX_TEXT_CACHE_BYTES) {
        updateSkillFileContent(
          id,
          decodedPath,
          { content: text, isBinary: false },
          file.file_id,
        ).catch((e) => logger.error('[downloadFile] Cache write failed:', e));
      }
      return res.status(200).json({ ...base, isBinary: false, content: text });
    } catch (error) {
      if (isStorageNotFoundError(error)) {
        logger.warn(
          '[GET /skills/:id/files/*relativePath] Stored skill file missing',
          getSafeErrorMetadata(error),
        );
        return res.status(404).json({ error: 'Skill file not found' });
      }
      logger.error('[GET /skills/:id/files/*relativePath] Error', getSafeErrorMetadata(error));
      return res.status(500).json({ error: 'Error downloading skill file' });
    }
  }

  async function deleteFileHandler(req: ServerRequest, res: Response) {
    try {
      const { id } = req.params as { id: string };
      const decodedPath = resolveSkillFilePathParam(
        (req.params as { relativePath?: string | string[] }).relativePath,
      );
      if (decodedPath == null) {
        return res.status(404).json({ error: 'Skill file not found' });
      }

      const resolvedSkill = (
        req as ServerRequest & {
          resourceAccess?: { resourceInfo?: ISkill & { _id: Types.ObjectId } };
        }
      ).resourceAccess?.resourceInfo;
      // Load the skill and the file together, but touch no storage until the source is checked.
      const [skill, file] = await Promise.all([
        resolvedSkill ?? getSkillById(id),
        getSkillFileByPath(id, decodedPath),
      ]);
      if (!skill) {
        return res.status(404).json({ error: 'Skill not found' });
      }
      if (!isUserEditableSkillSource(skill.source)) {
        return res.status(403).json({ error: 'Externally managed skill files are read-only' });
      }
      if (!file) {
        // A previous delete may have stopped between the row and its parent.
        await deps.reconcileSkillFiles?.(id);
        return res.status(404).json({ error: 'Skill file not found' });
      }

      const { deleteFile: deleteBlob } = getStrategyFunctions(file.source);
      if (!deleteBlob) {
        logger.error(`[deleteFile] No delete strategy for ${file.source}`);
        return res.status(500).json({ error: 'Error deleting skill file' });
      }
      await deleteBlob(skillFileDeletionRequest(req, file), {
        filepath: file.filepath,
        storageKey: file.storageKey,
        storageRegion: file.storageRegion,
        user: file.author?.toString?.(),
        tenantId: file.tenantId?.toString?.(),
      });

      const result = await deleteSkillFile(id, decodedPath, file.file_id);
      if (!result.deleted) {
        return res.status(409).json({ error: 'Skill file changed while it was being deleted' });
      }

      const response: TDeleteSkillFileResponse = {
        skillId: id,
        relativePath: decodedPath,
        deleted: true,
      };
      return res.status(200).json(response);
    } catch (error) {
      if ((error as { code?: unknown })?.code === 'SKILL_DELETING') {
        return res.status(409).json({ error: 'SKILL_DELETING' });
      }
      logger.error('[DELETE /skills/:id/files/*relativePath] Error', getSafeErrorMetadata(error));
      return res.status(500).json({ error: 'Error deleting skill file' });
    }
  }

  return {
    list: listHandler,
    create: createHandler,
    get: getHandler,
    patch: patchHandler,
    delete: deleteHandler,
    listFiles: listFilesHandler,
    downloadFile: downloadFileHandler,
    deleteFile: deleteFileHandler,
    listRevisions: listRevisionsHandler,
    getRevision: getRevisionHandler,
    restoreRevision: restoreRevisionHandler,
    deleteRevision: deleteRevisionHandler,
    listSuggestions: listSuggestionsHandler,
    getSuggestion: getSuggestionHandler,
    approveSuggestion: approveSuggestionHandler,
    dismissSuggestion: dismissSuggestionHandler,
  };
}

export type SkillsHandlers = ReturnType<typeof createSkillsHandlers>;
