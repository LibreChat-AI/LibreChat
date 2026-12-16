import {
  ResourceType,
  getMarketplaceConfig,
  PrincipalType,
  AccessRoleIds,
  ListingErrorCodes,
  SKILL_NAME_MAX_LENGTH,
} from 'librechat-data-provider';
import type { UpdateSkillInput } from '@librechat/data-schemas';
import type { MarketplaceInstaller, InstallContext, InstallOutcome } from './types';
import type { SkillPayload as ListedSkillPayload } from '../kinds/skill';
import type { AuthUserDocCacheStore } from '~/auth/userDocCache';
import type { ServerRequest, StrategyFunctions } from '~/types';
import type { PublishDeps } from '../publish';
import { extractSkillContent, inspectContentWithTraversal } from '~/protection';
import { assertSkillFileContentAllowed } from '~/skills/protection';
import { invalidateCachedAuthUserDoc } from '~/auth/userDocCache';
import { isContentFilterError } from '~/middleware/contentFilter';
import { MAX_SKILL_STATES } from '~/skills/skillStates';
import { mapWithConcurrency } from '~/utils/promise';
import { assertHeld } from './types';

/** A stored skill file row, as far as removal needs it. */
export interface SkillFileRef {
  skillId: unknown;
  relativePath: string;
  file_id: string;
  filepath: string;
  source: string;
  storageKey?: string | null;
  storageRegion?: string | null;
  author?: { toString(): string };
  tenantId?: { toString(): string } | string;
}

export interface SkillFileRemoverDeps {
  getStrategyFunctions: (source: string) => Partial<StrategyFunctions>;
  deleteSkillFile: (
    skillId: unknown,
    relativePath: string,
    expectedFileId: string,
  ) => Promise<{ deleted: boolean }>;
}

/** The normal skill file delete path: the storage blob goes first, then the row. */
export function createSkillFileRemover(deps: SkillFileRemoverDeps) {
  return async (req: ServerRequest, file: SkillFileRef): Promise<{ deleted: boolean }> => {
    const owner = file.author?.toString();
    const strategy = deps.getStrategyFunctions(file.source);
    if (!owner || !strategy.deleteFile) {
      throw new Error('Skill file cannot be deleted');
    }
    await strategy.deleteFile(
      { ...req, user: { ...req.user, id: owner, _id: file.author } } as ServerRequest,
      {
        filepath: file.filepath,
        storageKey: file.storageKey,
        storageRegion: file.storageRegion,
        user: owner,
        tenantId: file.tenantId?.toString(),
      },
    );
    return deps.deleteSkillFile(file.skillId, file.relativePath, file.file_id);
  };
}

/** The skill installer's cache hook: a new skill copy evicts its owner's cached auth user document. */
export function createSkillCacheHooks(store: AuthUserDocCacheStore): {
  invalidateUserDoc: (userId: string) => Promise<void>;
} {
  return {
    invalidateUserDoc: async (userId: string) => {
      await invalidateCachedAuthUserDoc(store, { userId });
    },
  };
}

/** A new skill copy, with plain string ids. */
export interface SkillCreate {
  _id?: string;
  name: string;
  description: string;
  body?: string;
  frontmatter?: Record<string, unknown>;
  alwaysApply?: boolean;
  author: string;
  authorName: string;
  source?: 'marketplace';
  sourceMetadata?: Record<string, unknown>;
  marketplace?: { listingId: string };
  tenantId?: string;
}

/** How a versioned skill update ended; the installer reads only the status. */
export interface SkillUpdateResult {
  status: 'updated' | 'conflict' | 'not_found';
}

export interface SkillInstallDeps {
  getSkillById: (
    id: string,
    readPrimary?: boolean,
  ) => Promise<{ version: number; name: string; author?: { toString(): string } } | null>;
  getExistingSkillIds: (ids: string[], readPrimary?: boolean) => Promise<string[]>;
  /** The deployment skill ids, which have no Skill document. */
  getDeploymentSkillIds: () => Array<{ toString(): string }>;
  getAuthorSkillByName: (params: {
    name: string;
    author: string;
    tenantId?: string | null;
  }) => Promise<unknown>;
  createSkill: (input: SkillCreate) => Promise<unknown>;
  updateSkill: (params: {
    id: string;
    expectedVersion: number;
    update: UpdateSkillInput;
  }) => Promise<SkillUpdateResult>;
  getSkillFileByPath: (skillId: string, relativePath: string) => Promise<unknown>;
  listSkillFiles: (skillId: string) => Promise<SkillFileRef[]>;
  /** Deletes a bundled file the way the skill file route does: its blob, then its row. */
  removeSkillFile: (req: ServerRequest, file: SkillFileRef) => Promise<{ deleted: boolean }>;
  /** Drops the cached auth user document, which carries the user's skill states. */
  invalidateUserDoc: (userId: string) => Promise<void>;
  saveSkillFile: (input: {
    req: ServerRequest;
    skillId: string;
    relativePath: string;
    content: string;
    mimeType: string;
    executable: boolean;
  }) => Promise<unknown>;
  getListingBlobs: (sha256s: string[]) => Promise<Map<string, string>>;
  /** The user's explicit active state for a skill; the copy starts off. */
  setSkillState: (
    userId: string,
    skillId: string,
    active: boolean,
    limit: number,
    keep?: (skillId: string) => boolean,
  ) => Promise<boolean>;
  /** Drops the user's override for a skill; a removed copy would otherwise keep a slot. */
  unsetSkillState: (userId: string, skillId: string) => Promise<void>;
  beginSkillDeletion: (id: string) => Promise<unknown>;
  deleteSkill: (id: string) => Promise<unknown>;
  grantPermission: PublishDeps['grantPermission'];
}

/** What the installer reads; `alwaysApply` is left out on purpose: a copy always starts with it off. */
type SkillPayload = Omit<ListedSkillPayload, 'alwaysApply'>;

/** Structured frontmatter the skill methods derive `allowedTools` and model invocation from. */
const frontmatterOf = (payload: SkillPayload): Record<string, unknown> => ({
  ...(payload.allowedTools.length > 0 && { 'allowed-tools': payload.allowedTools }),
  ...(payload.disableModelInvocation && { 'disable-model-invocation': true }),
});

/** Holds the version's skill text to the filters the skill routes apply to a new or edited skill. */
const blocked = ({ req, version }: InstallContext): boolean => {
  const payload = version.payload as SkillPayload;
  const { finding, traversalError } = inspectContentWithTraversal(
    () =>
      extractSkillContent({
        name: payload.name,
        description: payload.description,
        body: payload.body,
        frontmatter: frontmatterOf(payload),
      }),
    { filters: req.config?.filters },
  );
  return finding != null || traversalError != null;
};

/** The `n`th name tried for a copy: the version's name, then `-2`, `-3` and so on. */
const candidate = (name: string, n: number): string => {
  const suffix = n === 1 ? '' : `-${n}`;
  return `${name.slice(0, SKILL_NAME_MAX_LENGTH - suffix.length)}${suffix}`;
};

const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;

/**
 * A skill install is a new skill the installer owns, with `source: 'marketplace'`, its files
 * written from the version's snapshots through the normal file path. It is always written with
 * `alwaysApply: false` and an explicit inactive state, so nothing the author declared runs
 * until the installer turns the copy on.
 */
export function createSkillInstaller(deps: SkillInstallDeps): MarketplaceInstaller {
  /** Deployment skills have no Skill document, so their overrides are never orphans. */
  const isDeployment = (id: string): boolean =>
    deps.getDeploymentSkillIds().some((deployed) => deployed.toString() === id);
  async function writeFiles(
    context: InstallContext,
    replace: boolean,
    begin?: () => Promise<void>,
  ): Promise<InstallOutcome> {
    const executables = new Set(
      (context.version.payload as SkillPayload).files
        .filter((entry) => entry.executable)
        .map((entry) => entry.path),
    );
    /** Every file is read and held to the filters before the first is written, so a blocked one leaves the copy as it was. */
    const pending: Array<{ path: string; sha256: string; content: string }> = [];
    /** Existence checks run a few at a time; a file a resumed install already wrote is skipped. */
    const present = await mapWithConcurrency(
      context.version.files,
      getMarketplaceConfig(context.req.config?.config?.marketplace).skills.installReads,
      async (file) =>
        replace ? false : Boolean(await deps.getSkillFileByPath(context.targetId, file.path)),
    );
    const wanted = context.version.files.filter((_, index) => !present[index]);
    const blobs = await deps.getListingBlobs([...new Set(wanted.map((file) => file.sha256))]);
    for (const file of wanted) {
      const content = blobs.get(file.sha256);
      if (content == null) {
        return { ok: false, code: ListingErrorCodes.SOURCE_UNAVAILABLE };
      }
      try {
        assertSkillFileContentAllowed(context.req.config?.filters, {
          buffer: Buffer.from(content, 'utf8'),
          originalName: file.path,
          relativePath: file.path,
        });
      } catch (error) {
        if (!isContentFilterError(error)) {
          throw error;
        }
        return { ok: false, code: ListingErrorCodes.CONTENT_BLOCKED };
      }
      pending.push({ ...file, content });
    }
    if (pending.length > 0) {
      await begin?.();
    }
    for (const file of pending) {
      assertHeld(context);
      await deps.saveSkillFile({
        req: context.req,
        skillId: context.targetId,
        relativePath: file.path,
        content: file.content,
        mimeType: 'text/plain',
        executable: executables.has(file.path),
      });
    }
    return { ok: true };
  }

  async function createDoc(context: InstallContext): Promise<InstallOutcome> {
    const { user, targetId, listingId, version } = context;
    const payload = version.payload as SkillPayload;
    const base = {
      _id: targetId,
      description: payload.description,
      body: payload.body,
      frontmatter: frontmatterOf(payload),
      alwaysApply: false,
      author: user.id,
      authorName: user.name ?? 'Unknown',
      source: 'marketplace' as const,
      sourceMetadata: { listingId, versionId: version.id },
      marketplace: { listingId },
      tenantId: user.tenantId,
    };
    const attempts = getMarketplaceConfig(context.req.config?.config?.marketplace).skills
      .maxNameAttempts;
    for (let n = 1; n <= attempts; n += 1) {
      const name = candidate(payload.name, n);
      if (await deps.getAuthorSkillByName({ name, author: user.id, tenantId: user.tenantId })) {
        continue;
      }
      assertHeld(context);
      try {
        await deps.createSkill({ ...base, name });
        return { ok: true };
      } catch (error) {
        if (codeOf(error) === 11000) {
          continue;
        }
        if (codeOf(error) === 'SKILL_VALIDATION_FAILED') {
          return { ok: false, code: ListingErrorCodes.INVALID };
        }
        throw error;
      }
    }
    return { ok: false, code: ListingErrorCodes.NAME_CONFLICT };
  }

  /**
   * Makes an existing copy the context's version. The files go first and the body with its
   * `sourceMetadata` last, so the copy names the new version only once its files are in place;
   * an interrupted run leaves the old marker and a retry finishes it.
   */
  async function sync(context: InstallContext): Promise<InstallOutcome> {
    const { targetId, version } = context;
    const current = await deps.getSkillById(targetId, true);
    if (!current) {
      return { ok: false, code: ListingErrorCodes.NOT_FOUND };
    }
    const payload = version.payload as SkillPayload;
    const { user } = context;
    const attempts = getMarketplaceConfig(context.req.config?.config?.marketplace).skills
      .maxNameAttempts;
    /** The name is settled before any file moves, so a conflict leaves the old copy whole. */
    let first = 1;
    while (first <= attempts) {
      const name = candidate(payload.name, first);
      if (
        name === current.name ||
        !(await deps.getAuthorSkillByName({ name, author: user.id, tenantId: user.tenantId }))
      ) {
        break;
      }
      first += 1;
    }
    if (first > attempts) {
      return { ok: false, code: ListingErrorCodes.NAME_CONFLICT };
    }
    /** The update is recorded once, just before the first write, so a refused version leaves no marker. */
    let begun = false;
    const begin = async (): Promise<void> => {
      if (!begun) {
        begun = true;
        await context.begin?.();
      }
    };
    const written = await writeFiles(context, true, begin);
    if (!written.ok) {
      return written;
    }
    await begin();
    /** The copy is the version's files: any other file is gone from the version. */
    const kept = new Set(version.files.map((file) => file.path));
    for (const file of await deps.listSkillFiles(targetId)) {
      if (!kept.has(file.relativePath)) {
        assertHeld(context);
        /** A row that stayed means the copy still holds a file the version does not. */
        if (!(await deps.removeSkillFile(context.req, file)).deleted) {
          return { ok: false, code: ListingErrorCodes.INSTALL_CONFLICT };
        }
      }
    }
    /** Each file write bumps the copy's version, so the compare-and-set reads it after them. */
    const latest = await deps.getSkillById(targetId, true);
    if (!latest) {
      return { ok: false, code: ListingErrorCodes.NOT_FOUND };
    }
    for (let n = first; n <= attempts; n += 1) {
      const name = candidate(payload.name, n);
      /** The copy's own name is free, so a renamed skill moves and an unchanged one stays. */
      if (
        name !== current.name &&
        (await deps.getAuthorSkillByName({ name, author: user.id, tenantId: user.tenantId }))
      ) {
        continue;
      }
      assertHeld(context);
      try {
        const result = await deps.updateSkill({
          id: targetId,
          expectedVersion: latest.version,
          update: {
            name,
            description: payload.description,
            body: payload.body,
            frontmatter: frontmatterOf(payload),
            alwaysApply: false,
            sourceMetadata: { listingId: context.listingId, versionId: version.id },
          },
        });
        return result.status === 'updated'
          ? { ok: true }
          : { ok: false, code: ListingErrorCodes.INSTALL_CONFLICT };
      } catch (error) {
        if (codeOf(error) === 11000) {
          continue;
        }
        if (codeOf(error) === 'SKILL_VALIDATION_FAILED') {
          return { ok: false, code: ListingErrorCodes.INVALID };
        }
        throw error;
      }
    }
    return { ok: false, code: ListingErrorCodes.NAME_CONFLICT };
  }

  return {
    kind: 'skill',
    resourceType: ResourceType.SKILL,
    /** `sync` writes files before the body and is idempotent, so the repair sweep can repeat it. */
    resumable: true,
    async exists({ targetId }) {
      return (await deps.getSkillById(targetId, true)) != null;
    },
    async create(context) {
      if (blocked(context)) {
        return { ok: false, code: ListingErrorCodes.CONTENT_BLOCKED };
      }
      const { user, targetId } = context;
      const existing = await deps.getSkillById(targetId, true);
      if (!existing) {
        const created = await createDoc(context);
        if (!created.ok) {
          return created;
        }
      }
      /** The copy needs an override to start off; past the settings limit the user could not save the map, so the install fails. */
      assertHeld(context);
      const initial = await deps.setSkillState(
        user.id,
        targetId,
        false,
        MAX_SKILL_STATES,
        isDeployment,
      );
      /** Also on a refused write: reaching the limit may have pruned orphaned overrides first. */
      await deps.invalidateUserDoc(user.id);
      if (!initial) {
        return { ok: false, code: ListingErrorCodes.LIMIT_REACHED };
      }
      /** A copy an earlier attempt left may hold another version: make it this one. */
      const written = existing ? await sync(context) : await writeFiles(context, false);
      if (!written.ok) {
        return written;
      }
      /** The grant comes last: until it lands the copy is invisible to everyone, even half made. */
      assertHeld(context);
      if (!context.granted) {
        await deps.grantPermission({
          principalType: PrincipalType.USER,
          principalId: user.id,
          resourceType: ResourceType.SKILL,
          resourceId: targetId,
          accessRoleId: AccessRoleIds.SKILL_OWNER,
          grantedBy: user.id,
        });
        await context.recordGrant?.();
      }
      /**
       * A whole-map settings write while the copy had no grant may have pruned the override; restore
       * it. A copy that cannot be kept off fails like the first write, and the service removes it.
       */
      assertHeld(context);
      const off = await deps.setSkillState(
        user.id,
        targetId,
        false,
        MAX_SKILL_STATES,
        isDeployment,
      );
      await deps.invalidateUserDoc(user.id);
      if (!off) {
        return { ok: false, code: ListingErrorCodes.LIMIT_REACHED };
      }
      return { ok: true };
    },
    async update(context) {
      if (blocked(context)) {
        return { ok: false, code: ListingErrorCodes.CONTENT_BLOCKED };
      }
      if (!(await deps.getSkillById(context.targetId, true))) {
        return { ok: false, code: ListingErrorCodes.NOT_FOUND };
      }
      return sync(context);
    },
    removeWhenMissing: true,
    async remove({ targetId, userId }) {
      // Hide the skill before dropping its override. Finalization can untrack the install,
      // so use the row's user and finish cleanup before handing it to the deletion service.
      await deps.beginSkillDeletion(targetId);
      try {
        await deps.unsetSkillState(userId, targetId);
      } finally {
        await deps.invalidateUserDoc(userId);
      }
      await deps.deleteSkill(targetId);
    },
    async existing(targetIds) {
      return new Set(await deps.getExistingSkillIds(targetIds));
    },
  };
}
