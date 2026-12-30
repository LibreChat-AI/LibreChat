import fs from 'fs';
import path from 'path';
import yaml from 'js-yaml';
import crypto from 'crypto';
import { Types } from 'mongoose';
import { mergeCodeEnvRef, skillFrontmatterOpening } from 'librechat-data-provider';
import {
  logger,
  partitionIssues,
  validateSkillName,
  validateSkillBody,
  PACKAGE_PATH_CHARS,
  validateRelativePath,
  inferSkillFileCategory,
  validateSkillFrontmatter,
  validateSkillDescription,
  deriveStructuredFrontmatterFields,
  normalizeSkillFrontmatterKeys,
} from '@librechat/data-schemas';
import type { CodeEnvRef, CodeEnvRefMap } from 'librechat-data-provider';
import type { ValidationIssue } from '@librechat/data-schemas';
import { createConcurrencyLimiter } from '~/utils/promise';
import { parseFrontmatter, guessMimeType } from './import';

export const DEPLOYMENT_SKILLS_DIR_ENV = 'DEPLOYMENT_SKILLS_DIR';
export const DEFAULT_DEPLOYMENT_SKILLS_DIR = 'skill';
export const DEPLOYMENT_SKILL_SOURCE = 'deployment';
export const DEPLOYMENT_SKILL_FILE_SOURCE = 'deployment';

const SKILL_MD = 'SKILL.md';
const MAX_CACHED_TEXT_BYTES = 512 * 1024;

/**
 * Skill files read at once, across all skills. Each holds a file descriptor, and a process may be
 * limited to 1024 of them. File reads share a handful of threads, so more would not be faster.
 */
const limitReads = createConcurrencyLimiter(64);

let deploymentAuthorId: Types.ObjectId | undefined;

/** Constructed on demand so importing this module never depends on a live mongoose binding. */
function getDeploymentAuthorId(): Types.ObjectId {
  deploymentAuthorId ??= new Types.ObjectId('de9100000000000000000000');
  return deploymentAuthorId;
}

type SkillId = Types.ObjectId | string;

export type DeploymentSkillFile = {
  _id: Types.ObjectId;
  skillId: Types.ObjectId;
  relativePath: string;
  file_id: string;
  filename: string;
  filepath: string;
  source: string;
  mimeType: string;
  bytes: number;
  category: 'script' | 'reference' | 'asset' | 'other';
  isExecutable: boolean;
  author: Types.ObjectId;
  content?: string;
  isBinary?: boolean;
  codeEnvRef?: CodeEnvRef;
  codeEnvRefs?: CodeEnvRefMap;
  createdAt: Date;
  updatedAt: Date;
};

export type DeploymentSkill = {
  _id: Types.ObjectId;
  name: string;
  displayTitle?: string;
  description: string;
  body: string;
  frontmatter: Record<string, unknown>;
  category: string;
  disableModelInvocation?: boolean;
  userInvocable?: boolean;
  allowedTools?: string[];
  author: Types.ObjectId;
  authorName: string;
  version: number;
  source: string;
  sourceMetadata: { deployment?: true; directory: string; plugin?: string };
  fileCount: number;
  alwaysApply: boolean;
  isPublic: boolean;
  /** From the operator's folders: there for everybody, without an access check. */
  deployment: boolean;
  files: DeploymentSkillFile[];
  createdAt: Date;
  updatedAt: Date;
};

type SkillLookupOptions = {
  preferUserInvocable?: boolean;
  preferModelInvocable?: boolean;
  accept?: (skill: SkillDetailRow) => Promise<boolean>;
};

type SkillSummaryRow = {
  _id: Types.ObjectId;
  name: string;
  displayTitle?: string;
  description: string;
  category?: string;
  disableModelInvocation?: boolean;
  userInvocable?: boolean;
  allowedTools?: string[];
  author: Types.ObjectId;
  authorName?: string;
  version?: number;
  source?: string;
  sourceMetadata?: Record<string, unknown>;
  fileCount?: number;
  alwaysApply?: boolean;
  isPublic?: boolean;
  tenantId?: string;
  deployment?: boolean;
  createdAt?: Date;
  updatedAt?: Date;
};

type SkillDetailRow = SkillSummaryRow & {
  body: string;
  frontmatter?: Record<string, unknown>;
  version: number;
  fileCount: number;
};

type AlwaysApplySkillRow = {
  _id: Types.ObjectId;
  name: string;
  body: string;
  author: Types.ObjectId | string;
  source?: string;
  allowedTools?: string[];
  deployment?: boolean;
  updatedAt?: Date;
};

type ListSkillsByAccessParams = {
  accessibleIds: Types.ObjectId[];
  category?: string;
  search?: string;
  limit: number;
  cursor?: string | null;
  /** See `ListSkillsByAccessParams.listed` in data-schemas. */
  listed?: ListedSkills;
};

type ListedSkills = {
  author?: string;
  on: string[];
  off: string[];
  allOn: boolean;
  without?: string[];
};

type ListSkillsByAccessResult = {
  skills: SkillSummaryRow[];
  has_more?: boolean;
  after?: string | null;
};

type ListAlwaysApplyParams = {
  accessibleIds: Types.ObjectId[];
  limit: number;
  cursor?: string | null;
};

type ListAlwaysApplyResult = {
  skills: AlwaysApplySkillRow[];
  has_more?: boolean;
  after?: string | null;
};

type SkillFileRow = Omit<
  DeploymentSkillFile,
  'codeEnvRef' | 'codeEnvRefs' | 'content' | 'isBinary' | 'createdAt' | 'updatedAt'
> & {
  createdAt?: Date;
  updatedAt?: Date;
  storageKey?: string;
  storageRegion?: string;
  tenantId?: string;
};

type SkillFileContentRow = SkillFileRow & {
  codeEnvRef?: CodeEnvRef;
  codeEnvRefs?: CodeEnvRefMap;
  content?: string;
  isBinary?: boolean;
};

export type DeploymentSkillBaseMethods = {
  getSkillById?: (id: SkillId) => Promise<SkillDetailRow | null>;
  getSkillByName?: (
    name: string,
    accessibleIds: Types.ObjectId[],
    options?: SkillLookupOptions,
  ) => Promise<SkillDetailRow | null>;
  listSkillsByAccess?: (params: ListSkillsByAccessParams) => Promise<ListSkillsByAccessResult>;
  listAlwaysApplySkills?: (params: ListAlwaysApplyParams) => Promise<ListAlwaysApplyResult>;
  listSkillFiles?: (skillId: SkillId, version?: number) => Promise<SkillFileRow[]>;
  getSkillFileByPath?: (
    skillId: SkillId,
    relativePath: string,
    version?: number,
  ) => Promise<SkillFileContentRow | null>;
  updateSkillFileContent?: (
    skillId: SkillId,
    relativePath: string,
    update: { content?: string; isBinary?: boolean },
    expectedFileId?: string,
  ) => Promise<void>;
  updateSkillFileCodeEnvIds?: (
    updates: Array<{ skillId: SkillId; relativePath: string; codeEnvRef: CodeEnvRef }>,
  ) => Promise<{ matchedCount: number; modifiedCount: number } | void>;
};

type Cursor = { updatedAt: Date; _id: Types.ObjectId };
type CollisionFilterResult<T> = {
  rows: T[];
};

type LoadDeploymentSkillsOptions = {
  projectRoot?: string;
  env?: NodeJS.ProcessEnv;
  /** Skills contributed by Agent Plugins packages, which yield to the deployment directory on a name conflict. */
  additionalSkills?: DeploymentSkill[];
};

type DirectoryResolution = {
  directory: string;
  explicitlyConfigured: boolean;
};

export type LoadedSkillDirectory = {
  directory: string;
  relativeDirectory: string;
};

/**
 * How a source treats supporting files it cannot serve as they are. Without a policy one symlink or
 * one unsupported file name fails the skill; with one, only that path is left out.
 */
export type SkillFilePolicy = {
  /** Resolves a symlink to the path it may stand for, or `null` when it must not be read. */
  resolveLink: (link: string) => Promise<string | null>;
  /**
   * How many more files and folders may be read through symlinks. Shared by the skills of one
   * package, because folders that link to each other multiply.
   */
  allowance: { left: number };
  onSkip: (relativePath: string, reason: string) => void;
};

type SkillFilePath = {
  /** Path inside the skill, as its instructions refer to it. */
  relativePath: string;
  /** Path the content is read from; differs from the former when a symlink was followed. */
  filePath: string;
};

type SkillLink = SkillFilePath & {
  /** Resolved directories the link was reached through, to recognize one that leads back. */
  parents: readonly string[];
};

export type SkillIdentity = {
  /** Namespace for the deterministic skill and file ids; keeps same-named skills from different sources distinct. */
  idNamespace?: string;
  /**
   * Agent Plugins package that contributed the skill, when it came from one. Its skill may carry a
   * reserved word as name: the plugin registry gives such a skill another one.
   */
  plugin?: string;
  filePolicy?: SkillFilePolicy;
};

export class DeploymentSkillRegistry {
  private readonly skillsById = new Map<string, DeploymentSkill>();
  private readonly skillsByName = new Map<string, DeploymentSkill>();
  private readonly filesByPath = new Map<string, DeploymentSkillFile>();

  constructor(
    private readonly directory: string | null,
    skills: DeploymentSkill[],
    /** Names of skills that cannot be read now. No stored skill takes their place. */
    private readonly unreadable: ReadonlySet<string> = new Set(),
  ) {
    for (const skill of skills) {
      this.skillsById.set(skill._id.toString(), skill);
      this.skillsByName.set(skill.name, skill);
      for (const file of skill.files) {
        this.filesByPath.set(file.filepath, file);
      }
    }
  }

  getDirectory(): string | null {
    return this.directory;
  }

  list(): DeploymentSkill[] {
    return Array.from(this.skillsById.values());
  }

  ids(): Types.ObjectId[] {
    return this.list().map((skill) => skill._id);
  }

  idByName(name: string): string | undefined {
    return this.skillsByName.get(name)?._id.toString();
  }

  isUnreadable(name: string): boolean {
    return this.unreadable.has(name);
  }

  hasId(id: SkillId | undefined): boolean {
    return id != null && this.skillsById.has(id.toString());
  }

  getById(id: SkillId): DeploymentSkill | null {
    return this.skillsById.get(id.toString()) ?? null;
  }

  getByName(
    name: string,
    accessibleIds: Types.ObjectId[],
    _options?: SkillLookupOptions,
  ): DeploymentSkill | null {
    const skill = this.skillsByName.get(name);
    if (!skill) {
      return null;
    }
    if (!hasAccessibleId(accessibleIds, skill._id)) {
      return null;
    }
    return skill;
  }

  namesByAccess(accessibleIds: Types.ObjectId[]): Set<string> {
    const accessibleSet = new Set(accessibleIds.map((id) => id.toString()));
    const names = new Set(this.unreadable);
    for (const skill of this.list()) {
      if (accessibleSet.has(skill._id.toString())) {
        names.add(skill.name);
      }
    }
    return names;
  }

  listByAccess(params: ListSkillsByAccessParams): DeploymentSkill[] {
    const accessibleSet = new Set(params.accessibleIds.map((id) => id.toString()));
    const cursor = decodeCursor(params.cursor);
    const search = params.search?.toLowerCase();
    return this.list()
      .filter((skill) => accessibleSet.has(skill._id.toString()))
      .filter((skill) => !params.category || skill.category === params.category)
      .filter((skill) => {
        if (!search) {
          return true;
        }
        return (
          skill.name.toLowerCase().includes(search) ||
          skill.description.toLowerCase().includes(search) ||
          (skill.displayTitle?.toLowerCase().includes(search) ?? false)
        );
      })
      .filter((skill) => isAfterCursor(skill, cursor))
      .sort(
        params.listed
          ? (a, b) => Number(a.name > b.name) - Number(a.name < b.name)
          : compareBySkillCursor,
      );
  }

  listAlwaysApply(params: ListAlwaysApplyParams): DeploymentSkill[] {
    const accessibleSet = new Set(params.accessibleIds.map((id) => id.toString()));
    const cursor = decodeCursor(params.cursor);
    return this.list()
      .filter((skill) => skill.alwaysApply === true)
      .filter((skill) => accessibleSet.has(skill._id.toString()))
      .filter((skill) => isAfterCursor(skill, cursor))
      .sort(compareBySkillCursor);
  }

  listFiles(skillId: SkillId): DeploymentSkillFile[] | null {
    const skill = this.getById(skillId);
    return skill ? [...skill.files] : null;
  }

  getFileByPath(skillId: SkillId, relativePath: string): DeploymentSkillFile | null {
    const skill = this.getById(skillId);
    if (!skill) {
      return null;
    }
    return skill.files.find((file) => file.relativePath === relativePath) ?? null;
  }

  hasFilePath(filepath: string): boolean {
    return this.filesByPath.has(filepath);
  }

  updateFileCodeEnvRefs(
    updates: Array<{ skillId: SkillId; relativePath: string; codeEnvRef: CodeEnvRef }>,
  ): Array<{ skillId: SkillId; relativePath: string; codeEnvRef: CodeEnvRef }> {
    const dbUpdates: Array<{ skillId: SkillId; relativePath: string; codeEnvRef: CodeEnvRef }> = [];
    for (const update of updates) {
      const file = this.getFileByPath(update.skillId, update.relativePath);
      if (!file) {
        dbUpdates.push(update);
        continue;
      }
      Object.assign(file, mergeCodeEnvRef(file, update.codeEnvRef));
    }
    return dbUpdates;
  }
}

let registry = new DeploymentSkillRegistry(null, []);
const warnedDeploymentNameCollisions = new Set<string>();

export function getDeploymentSkillIds(): Types.ObjectId[] {
  return registry.ids();
}

export function mergeDeploymentSkillIds(ids: Array<SkillId>): Types.ObjectId[] {
  const seen = new Set<string>();
  const merged: Types.ObjectId[] = [];
  for (const id of [...ids, ...registry.ids()]) {
    const oid = typeof id === 'string' ? new Types.ObjectId(id) : id;
    const key = oid.toString();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    merged.push(oid);
  }
  return merged;
}

export function getDeploymentSkillIdByName(name: string): string | undefined {
  return registry.idByName(name);
}

export function isDeploymentSkillId(id: SkillId | undefined): boolean {
  return registry.hasId(id);
}

export function isDeploymentSkillFileSource(source: unknown): boolean {
  return source === DEPLOYMENT_SKILL_FILE_SOURCE;
}

export function getDeploymentSkillById(id: SkillId): DeploymentSkill | null {
  return registry.getById(id);
}

export async function getDeploymentSkillDownloadStream(
  filepath: string,
): Promise<NodeJS.ReadableStream> {
  if (!registry.hasFilePath(filepath)) {
    throw new Error('Deployment skill file is not registered');
  }
  /* The registry outlives the files it lists, and `fs.createReadStream` only reports a
   * missing path as a stream error once a consumer is reading. Opening first rejects here. */
  const handle = await fs.promises.open(filepath, 'r');
  return handle.createReadStream();
}

export function resolveDeploymentSkillDirectory(
  options: LoadDeploymentSkillsOptions = {},
): DirectoryResolution {
  const env = options.env ?? process.env;
  const projectRoot = options.projectRoot ?? process.cwd();
  const configured = env[DEPLOYMENT_SKILLS_DIR_ENV]?.trim();
  const rawDirectory =
    configured && configured.length > 0 ? configured : DEFAULT_DEPLOYMENT_SKILLS_DIR;
  return {
    directory: path.isAbsolute(rawDirectory)
      ? rawDirectory
      : path.resolve(projectRoot, rawDirectory),
    explicitlyConfigured: configured != null && configured.length > 0,
  };
}

export async function initializeDeploymentSkills(
  options: LoadDeploymentSkillsOptions = {},
): Promise<DeploymentSkillRegistry> {
  const resolved = resolveDeploymentSkillDirectory(options);
  registry = await loadDeploymentSkillsFromDirectory(resolved.directory, {
    projectRoot: options.projectRoot ?? process.cwd(),
    explicitlyConfigured: resolved.explicitlyConfigured,
    ...(options.additionalSkills !== undefined && { additionalSkills: options.additionalSkills }),
  });
  const count = registry.list().length;
  if (count > 0) {
    logger.info(
      `[deploymentSkills] Loaded ${count} deployment skill(s) from ${registry.getDirectory()}`,
    );
  } else {
    logger.debug(`[deploymentSkills] No deployment skills loaded from ${resolved.directory}`);
  }
  return registry;
}

/**
 * Plugin-contributed skills yield to the deployment directory on a name
 * conflict: the operator's own `skill/` tree is the more specific source, and a
 * conflict must not fail startup the way a duplicate inside that tree does.
 */
function appendPluginSkills(
  skills: DeploymentSkill[],
  additionalSkills: DeploymentSkill[],
): DeploymentSkill[] {
  const claimed = new Set(skills.map((skill) => skill.name));
  const accepted: DeploymentSkill[] = [];
  for (const skill of additionalSkills) {
    if (claimed.has(skill.name)) {
      logger.warn(
        `[deploymentSkills] Plugin skill "${skill.name}" conflicts with a deployment skill and was skipped`,
      );
      continue;
    }
    claimed.add(skill.name);
    accepted.push(skill);
  }
  return accepted;
}

export async function loadDeploymentSkillsFromDirectory(
  directory: string,
  options: {
    projectRoot?: string;
    explicitlyConfigured?: boolean;
    additionalSkills?: DeploymentSkill[];
  } = {},
): Promise<DeploymentSkillRegistry> {
  const additionalSkills = options.additionalSkills ?? [];
  let rootStat: fs.Stats;
  try {
    rootStat = await fs.promises.stat(directory);
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === 'ENOENT' &&
      options.explicitlyConfigured !== true
    ) {
      return new DeploymentSkillRegistry(directory, additionalSkills);
    }
    throw new Error(`Deployment skills directory not found: ${directory}`);
  }
  if (!rootStat.isDirectory()) {
    throw new Error(`Deployment skills path must be a directory: ${directory}`);
  }

  const skillDirectories = await findSkillDirectories(directory, options.projectRoot ?? directory);
  const skills = await Promise.all(
    skillDirectories.map((skillDirectory) => loadSkillFromDirectory(skillDirectory, directory)),
  );
  validateUniqueNames(skills);
  const merged = [...skills, ...appendPluginSkills(skills, additionalSkills)];
  return new DeploymentSkillRegistry(directory, merged.sort(compareBySkillCursor));
}

/** The methods that read stored skills know nothing of versions; with a layer they do. */
export type LayeredSkillMethods = Required<
  Pick<DeploymentSkillBaseMethods, 'getSkillById' | 'listSkillFiles' | 'getSkillFileByPath'>
>;

/** Skills that are not rows of the database, to be put in front of the ones that are. */
export interface SkillLayer {
  /** Whether an id is one of this layer's, which the stored skills are never asked for. */
  owns: (id: SkillId) => boolean;
  /** The skills with these ids, in one version if the caller already holds something of it. */
  open: (
    ids: readonly SkillId[],
    version?: number,
  ) => DeploymentSkillRegistry | Promise<DeploymentSkillRegistry>;
  /** Which skills the model may be offered. */
  select: (listed: ListedSkills) => (skill: DeploymentSkill) => boolean;
  /** Offer them after the stored ones, which matters where there are more than the model gets. */
  isLast?: boolean;
}

const deploymentLayer: SkillLayer = {
  owns: (id) => registry.hasId(id),
  open: () => registry,
  select: ({ off }) => {
    const hidden = new Set(off);
    return ({ _id }) => !hidden.has(_id.toString());
  },
};

export function createDeploymentSkillMethods<T extends DeploymentSkillBaseMethods>(
  base: T,
): T & LayeredSkillMethods {
  return layerSkillMethods(base, deploymentLayer);
}

export function layerSkillMethods<T extends DeploymentSkillBaseMethods>(
  base: T,
  layer: SkillLayer,
): T & LayeredSkillMethods {
  const strip = (ids: Types.ObjectId[]) => ids.filter((id) => !layer.owns(id));
  const openOne = async (id: SkillId, version?: number) =>
    layer.owns(id) ? layer.open([id], version) : null;
  const methods = {
    ...base,
    getSkillById: async (id: SkillId): Promise<SkillDetailRow | null> => {
      const own = await openOne(id);
      if (own) {
        const skill = own.getById(id);
        return skill && toSkillDetailRow(skill);
      }
      return base.getSkillById ? base.getSkillById(id) : null;
    },
    getSkillByName: async (
      name: string,
      accessibleIds: Types.ObjectId[],
      options?: SkillLookupOptions,
    ): Promise<SkillDetailRow | null> => {
      const own = await layer.open(accessibleIds);
      const deployment = own.getByName(name, accessibleIds, options);
      if (deployment) {
        const row = toSkillDetailRow(deployment);
        /* It keeps its name: one the user may not use does not hand it to a stored skill. */
        return !options?.accept || (await options.accept(row)) ? row : null;
      }
      if (own.isUnreadable(name)) {
        return null;
      }
      const dbSkill = base.getSkillByName
        ? await base.getSkillByName(name, strip(accessibleIds), options)
        : null;
      return dbSkill;
    },
    listSkillsByAccess: async (
      params: ListSkillsByAccessParams,
    ): Promise<ListSkillsByAccessResult> => {
      if (params.listed) {
        return listForModel(params, params.listed, layer, base.listSkillsByAccess);
      }
      const [own, dbResult] = await Promise.all([
        layer.open(params.accessibleIds),
        base.listSkillsByAccess?.({ ...params, accessibleIds: strip(params.accessibleIds) }) ??
          NO_SKILLS,
      ]);
      const deploymentNames = own.namesByAccess(params.accessibleIds);
      const filteredDb = filterDeploymentNameCollisions(dbResult.skills, deploymentNames, 'list');
      const dbPageBoundary = getDbPageBoundary(dbResult);
      const deploymentRows = limitRowsToDbPageBoundary(
        own.listByAccess(params).map(toSkillSummaryRow),
        dbPageBoundary,
      );
      return mergeSkillPage({
        dbResult: {
          ...dbResult,
          skills: filteredDb.rows,
        },
        dbPageBoundary,
        deploymentRows,
        limit: params.limit,
      });
    },
    listAlwaysApplySkills: async (
      params: ListAlwaysApplyParams,
    ): Promise<ListAlwaysApplyResult> => {
      const [own, dbResult] = await Promise.all([
        layer.open(params.accessibleIds),
        base.listAlwaysApplySkills?.({ ...params, accessibleIds: strip(params.accessibleIds) }) ??
          NO_SKILLS,
      ]);
      const deploymentNames = own.namesByAccess(params.accessibleIds);
      const filteredDb = filterDeploymentNameCollisions(
        dbResult.skills,
        deploymentNames,
        'always-apply',
      );
      const dbPageBoundary = getDbPageBoundary(dbResult);
      return mergeAlwaysApplyPage({
        dbResult: {
          ...dbResult,
          skills: filteredDb.rows,
        },
        dbPageBoundary,
        deploymentRows: limitRowsToDbPageBoundary(
          own.listAlwaysApply(params).map(toAlwaysApplyRow),
          dbPageBoundary,
        ),
        limit: params.limit,
      });
    },
    listSkillFiles: async (skillId: SkillId, version?: number): Promise<SkillFileRow[]> => {
      const own = await openOne(skillId, version);
      if (own) {
        return (own.listFiles(skillId) ?? []).map(toSkillFileRow);
      }
      return base.listSkillFiles ? base.listSkillFiles(skillId, version) : [];
    },
    getSkillFileByPath: async (
      skillId: SkillId,
      relativePath: string,
      version?: number,
    ): Promise<SkillFileContentRow | null> => {
      const own = await openOne(skillId, version);
      if (own) {
        const file = own.getFileByPath(skillId, relativePath);
        return file && toSkillFileContentRow(file);
      }
      return base.getSkillFileByPath
        ? base.getSkillFileByPath(skillId, relativePath, version)
        : null;
    },
    updateSkillFileContent: async (
      skillId: SkillId,
      relativePath: string,
      update: { content?: string; isBinary?: boolean },
      expectedFileId?: string,
    ): Promise<void> => {
      const own = await openOne(skillId);
      if (own) {
        const deploymentFile = own.getFileByPath(skillId, relativePath);
        /** What was read may belong to the version before this one. */
        if (!deploymentFile || (expectedFileId && deploymentFile.file_id !== expectedFileId)) {
          return;
        }
        if (update.content !== undefined) {
          deploymentFile.content = update.content;
        }
        if (update.isBinary !== undefined) {
          deploymentFile.isBinary = update.isBinary;
        }
        return;
      }
      if (base.updateSkillFileContent) {
        await base.updateSkillFileContent(skillId, relativePath, update, expectedFileId);
      }
    },
    updateSkillFileCodeEnvIds: async (
      updates: Array<{ skillId: SkillId; relativePath: string; codeEnvRef: CodeEnvRef }>,
    ): Promise<{ matchedCount: number; modifiedCount: number } | void> => {
      const own = updates.filter(({ skillId }) => layer.owns(skillId));
      for (const update of own) {
        const { skillId, codeEnvRef } = update;
        const version = codeEnvRef.kind === 'skill' ? codeEnvRef.version : undefined;
        (await layer.open([skillId], version)).updateFileCodeEnvRefs([update]);
      }
      const dbUpdates = updates.filter(({ skillId }) => !layer.owns(skillId));
      if (dbUpdates.length === 0) {
        return { matchedCount: updates.length, modifiedCount: updates.length };
      }
      return base.updateSkillFileCodeEnvIds
        ? base.updateSkillFileCodeEnvIds(dbUpdates)
        : { matchedCount: 0, modifiedCount: 0 };
    },
  };
  return methods as T & LayeredSkillMethods;
}

async function findSkillDirectories(
  directory: string,
  projectRoot: string,
): Promise<LoadedSkillDirectory[]> {
  const directories: LoadedSkillDirectory[] = [];
  if (await fileExists(path.join(directory, SKILL_MD))) {
    directories.push({
      directory,
      relativeDirectory: relativeToRoot(projectRoot, directory),
    });
  }

  const entries = await fs.promises.readdir(directory, { withFileTypes: true });
  const childDirectories = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(directory, entry.name));
  const childSkillChecks = await Promise.all(
    childDirectories.map(async (child) =>
      (await fileExists(path.join(child, SKILL_MD)))
        ? {
            directory: child,
            relativeDirectory: relativeToRoot(projectRoot, child),
          }
        : null,
    ),
  );
  for (const child of childSkillChecks) {
    if (child) {
      directories.push(child);
    }
  }
  return directories;
}

/**
 * Loads one `SKILL.md` directory into a deployment skill. Shared by the
 * deployment skills directory and Agent Plugins packages, which differ only in
 * how the skill is identified and attributed.
 */
export async function loadSkillFromDirectory(
  skillDirectory: LoadedSkillDirectory,
  rootDirectory: string,
  identity: SkillIdentity = {},
): Promise<DeploymentSkill> {
  const skillMdPath = path.join(skillDirectory.directory, SKILL_MD);
  const [content, stat] = await Promise.all([
    fs.promises.readFile(skillMdPath, 'utf8'),
    fs.promises.stat(skillMdPath),
  ]);
  const parsed = parseFrontmatter(content);
  const structured = parseStructuredFrontmatter(content);
  if ('error' in structured) {
    throw new Error(`${skillDirectory.relativeDirectory}/${SKILL_MD}: ${structured.error}`);
  }
  const frontmatter = structured.frontmatter ?? {};
  const description =
    typeof frontmatter.description === 'string' ? frontmatter.description : parsed.description;
  const name = typeof frontmatter.name === 'string' ? frontmatter.name : parsed.name;
  const issues: ValidationIssue[] = [
    ...validateSkillName(name),
    ...validateSkillDescription(description),
    ...validateSkillBody(content),
    ...validateSkillFrontmatter(frontmatter),
  ];
  if (parsed.invalidBooleans.length > 0) {
    issues.push(
      ...parsed.invalidBooleans.map((key) => ({
        field: `frontmatter.${key}`,
        code: 'INVALID_TYPE',
        message: `"${key}" must be a boolean (true or false)`,
      })),
    );
  }
  const { errors, warnings } = partitionIssues(
    identity.plugin === undefined
      ? issues
      : issues.filter((issue) => issue.code !== 'RESERVED_WORD'),
  );
  if (errors.length > 0) {
    throw new Error(
      `${skillDirectory.relativeDirectory}/${SKILL_MD}: ${errors
        .map((issue) => `${issue.field}: ${issue.message}`)
        .join('; ')}`,
    );
  }
  if (warnings.length > 0) {
    logger.warn(
      `[deploymentSkills] ${skillDirectory.relativeDirectory}/${SKILL_MD}: ${warnings
        .map((issue) => `${issue.field}: ${issue.message}`)
        .join('; ')}`,
    );
  }

  const derived = deriveStructuredFrontmatterFields(frontmatter);
  const skillId = stableObjectId(`${identity.idNamespace ?? 'deployment-skill'}:${name}`);
  const files = await loadDeploymentSkillFiles({
    skillId,
    skillName: name,
    skillDirectory: skillDirectory.directory,
    rootDirectory,
    filePolicy: identity.filePolicy,
    idNamespace: identity.idNamespace,
  });
  return {
    _id: skillId,
    name,
    description,
    body: content,
    frontmatter,
    category: '',
    author: getDeploymentAuthorId(),
    authorName: 'Deployment',
    version: 1,
    source: DEPLOYMENT_SKILL_SOURCE,
    sourceMetadata: {
      deployment: true,
      directory: skillDirectory.relativeDirectory,
      ...(identity.plugin !== undefined && { plugin: identity.plugin }),
    },
    fileCount: files.length,
    alwaysApply: parsed.alwaysApply ?? false,
    isPublic: true,
    deployment: true,
    files,
    createdAt: stat.birthtime,
    updatedAt: stat.mtime,
    ...derived,
  };
}

async function loadDeploymentSkillFiles({
  skillId,
  skillName,
  skillDirectory,
  rootDirectory,
  filePolicy,
  idNamespace = 'deployment-skill',
}: {
  skillId: Types.ObjectId;
  skillName: string;
  skillDirectory: string;
  rootDirectory: string;
  filePolicy?: SkillFilePolicy;
  idNamespace?: string;
}): Promise<DeploymentSkillFile[]> {
  const { files: collected, links } = await scanSkillDirectory(skillDirectory);
  if (filePolicy !== undefined) {
    collected.push(...(await followLinks(links, filePolicy)));
  } else if (links.length > 0) {
    throw new Error(`${links[0].relativePath}: symlinks are not allowed in deployment skills`);
  }
  const chars = filePolicy === undefined ? undefined : PACKAGE_PATH_CHARS;
  const files = collected.filter(({ relativePath, filePath }) => {
    const issues = validateRelativePath(relativePath, chars);
    if (issues.length === 0) {
      return true;
    }
    const reason = issues.map((issue) => `${issue.field}: ${issue.message}`).join('; ');
    if (filePolicy === undefined) {
      throw new Error(`${relativeToRoot(rootDirectory, filePath)}: ${reason}`);
    }
    filePolicy.onSkip(relativePath, reason);
    return false;
  });
  const rows = await Promise.all(
    files.map(({ relativePath, filePath }) =>
      limitReads(async () => {
        const stat = await fs.promises.stat(filePath);
        const mimeType = guessMimeType(relativePath);
        const cache = await readCachedFileContent(filePath, stat.size);
        return {
          _id: stableObjectId(`${idNamespace}-file:${skillName}:${relativePath}`),
          skillId,
          relativePath,
          file_id: stableObjectId(`${idNamespace}-file-id:${skillName}:${relativePath}`).toString(),
          filename: path.basename(relativePath),
          filepath: filePath,
          source: DEPLOYMENT_SKILL_FILE_SOURCE,
          mimeType,
          bytes: stat.size,
          category: inferSkillFileCategory(relativePath),
          isExecutable: false,
          author: getDeploymentAuthorId(),
          createdAt: stat.birthtime,
          updatedAt: stat.mtime,
          ...cache,
        } satisfies DeploymentSkillFile;
      }),
    ),
  );
  return rows.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

/** Lists the files of a skill, and separately the symlinks among them, which are not followed. */
async function scanSkillDirectory(
  directory: string,
  prefix = '',
  ancestors: readonly string[] = [],
): Promise<{ files: SkillFilePath[]; links: SkillLink[] }> {
  const parents = [...ancestors, await fs.promises.realpath(directory)];
  const entries = await fs.promises.readdir(directory, { withFileTypes: true });
  const files: SkillFilePath[] = [];
  const links: SkillLink[] = [];
  const nested: Promise<{ files: SkillFilePath[]; links: SkillLink[] }>[] = [];
  for (const entry of entries) {
    const filePath = path.join(directory, entry.name);
    const relativePath = `${prefix}${entry.name}`;
    if (relativePath === SKILL_MD) {
      continue;
    }
    if (entry.isSymbolicLink()) {
      links.push({ relativePath, filePath, parents });
    } else if (entry.isDirectory()) {
      nested.push(scanSkillDirectory(filePath, `${relativePath}/`, parents));
    } else if (entry.isFile()) {
      files.push({ relativePath, filePath });
    }
  }
  const children = await Promise.all(nested);
  return {
    files: files.concat(...children.map((child) => child.files)),
    links: links.concat(...children.map((child) => child.links)),
  };
}

/**
 * Collects what the symlinks of a skill stand for. A link that needs more than the remaining
 * allowance is left out as a whole, so a skill never sees half a folder. The order is fixed, so the
 * same package always loses the same links.
 */
async function followLinks(links: SkillLink[], policy: SkillFilePolicy): Promise<SkillFilePath[]> {
  const followed: SkillFilePath[] = [];
  const ordered = links.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  for (const link of ordered) {
    const files: SkillFilePath[] = [];
    if (await followLink(link, policy, files)) {
      for (const file of files) {
        followed.push(file);
      }
      continue;
    }
    policy.onSkip(link.relativePath, 'the symlinks of this package stand for too many files');
  }
  return followed;
}

function takeAllowance({ allowance }: SkillFilePolicy): boolean {
  if (allowance.left <= 0) {
    return false;
  }
  allowance.left -= 1;
  return true;
}

/** Adds the files one symlink stands for to `files`. Resolves to `false` once the allowance is used up. */
async function followLink(
  { relativePath, filePath, parents }: SkillLink,
  policy: SkillFilePolicy,
  files: SkillFilePath[],
): Promise<boolean> {
  if (!takeAllowance(policy)) {
    return false;
  }
  const target = await policy.resolveLink(filePath);
  if (target === null) {
    policy.onSkip(relativePath, 'the symlink leads outside the allowed directory');
    return true;
  }
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(target);
  } catch {
    policy.onSkip(relativePath, 'the symlink has no readable target');
    return true;
  }
  if (stat.isFile()) {
    files.push({ relativePath, filePath: target });
    return true;
  }
  if (!stat.isDirectory()) {
    return true;
  }
  if (parents.includes(target)) {
    policy.onSkip(relativePath, 'the symlink leads back to a directory that contains it');
    return true;
  }
  return collectLinkedDirectory(
    { relativePath, filePath: target, parents: [...parents, target] },
    policy,
    files,
  );
}

async function collectLinkedDirectory(
  { relativePath: directory, filePath: target, parents }: SkillLink,
  policy: SkillFilePolicy,
  files: SkillFilePath[],
): Promise<boolean> {
  const entries = await fs.promises.readdir(target, { withFileTypes: true });
  for (const entry of entries) {
    const filePath = path.join(target, entry.name);
    const relativePath = `${directory}/${entry.name}`;
    if (entry.isSymbolicLink()) {
      if (!(await followLink({ relativePath, filePath, parents }, policy, files))) {
        return false;
      }
      continue;
    }
    if (!takeAllowance(policy)) {
      return false;
    }
    if (entry.isFile()) {
      files.push({ relativePath, filePath });
      continue;
    }
    if (!entry.isDirectory()) {
      continue;
    }
    const nested = { relativePath, filePath, parents: [...parents, filePath] };
    if (!(await collectLinkedDirectory(nested, policy, files))) {
      return false;
    }
  }
  return true;
}

async function readCachedFileContent(
  filePath: string,
  bytes: number,
): Promise<Pick<DeploymentSkillFile, 'content' | 'isBinary'>> {
  const file = await fs.promises.open(filePath, 'r');
  try {
    const probe = Buffer.alloc(Math.min(bytes, 8192));
    if (probe.length > 0) {
      await file.read(probe, 0, probe.length, 0);
    }
    if (probe.includes(0)) {
      return { isBinary: true };
    }
  } finally {
    await file.close();
  }
  if (bytes > MAX_CACHED_TEXT_BYTES) {
    return { isBinary: false };
  }
  return {
    isBinary: false,
    content: await fs.promises.readFile(filePath, 'utf8'),
  };
}

function parseStructuredFrontmatter(
  content: string,
): { frontmatter?: Record<string, unknown>; error?: undefined } | { error: string } {
  const trimmed = content.trim();
  if (!skillFrontmatterOpening(trimmed)) {
    return { frontmatter: {} };
  }
  const after = trimmed.slice(3);
  const closingIdx = after.indexOf('\n---');
  if (closingIdx === -1) {
    return { error: `Invalid ${SKILL_MD} frontmatter: missing closing "---".` };
  }
  try {
    const parsed = yaml.load(after.slice(0, closingIdx));
    if (parsed == null) {
      return { frontmatter: {} };
    }
    if (typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { error: `${SKILL_MD} frontmatter must be a YAML mapping.` };
    }
    const normalized = normalizeSkillFrontmatterKeys(parsed as Record<string, unknown>);
    if ('error' in normalized) {
      return { error: `Invalid ${SKILL_MD} frontmatter: ${normalized.error}` };
    }
    return { frontmatter: normalized.frontmatter };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { error: `Invalid ${SKILL_MD} frontmatter: ${message}` };
  }
}

function validateUniqueNames(skills: DeploymentSkill[]): void {
  const seen = new Set<string>();
  for (const skill of skills) {
    if (seen.has(skill.name)) {
      throw new Error(`Duplicate deployment skill name "${skill.name}"`);
    }
    seen.add(skill.name);
  }
}

const NO_SKILLS = { skills: [], has_more: false, after: null };

/** The model's skill list with the layer's skills in it. */
async function listForModel(
  params: ListSkillsByAccessParams,
  listed: ListedSkills,
  layer: SkillLayer,
  listStored: DeploymentSkillBaseMethods['listSkillsByAccess'],
): Promise<ListSkillsByAccessResult> {
  const limit = Math.min(Math.max(1, params.limit || 20), 100);
  const own = await layer.open(params.accessibleIds);
  const outer = new Set(listed.without);
  const without = [...outer, ...own.namesByAccess(params.accessibleIds)];
  const stored = listStored
    ? await listStored({
        ...params,
        accessibleIds: params.accessibleIds.filter((id) => !layer.owns(id)),
        listed: { ...listed, without },
      })
    : NO_SKILLS;
  const isListed = layer.select(listed);
  const deployment = own
    .listByAccess(params)
    .filter((skill) => !outer.has(skill.name) && isListed(skill))
    .map(toSkillSummaryRow);
  const invocable = (skill: SkillSummaryRow) => skill.disableModelInvocation !== true;
  const rows = layer.isLast ? [...stored.skills, ...deployment] : [...deployment, ...stored.skills];
  const callable = rows.filter(invocable);
  return {
    skills: [...callable, ...rows.filter((skill) => !invocable(skill))].slice(0, limit),
    has_more: callable.length > limit || stored.has_more,
    after: null,
  };
}

function mergeSkillPage({
  dbResult,
  dbPageBoundary,
  deploymentRows,
  limit,
}: {
  dbResult: ListSkillsByAccessResult;
  dbPageBoundary?: Cursor | null;
  deploymentRows: SkillSummaryRow[];
  limit: number;
}): ListSkillsByAccessResult {
  const boundedLimit = Math.min(Math.max(1, limit || 20), 100);
  const merged = [...deploymentRows, ...dbResult.skills].sort(compareBySkillCursor);
  const sliced = merged.slice(0, boundedLimit);
  const hasMore = merged.length > boundedLimit || dbResult.has_more === true;
  const cursorRow = getMergedPageCursor(sliced, boundedLimit, dbPageBoundary);
  return {
    skills: sliced,
    has_more: hasMore,
    after: hasMore && cursorRow ? encodeCursor(cursorRow) : null,
  };
}

function mergeAlwaysApplyPage({
  dbResult,
  dbPageBoundary,
  deploymentRows,
  limit,
}: {
  dbResult: ListAlwaysApplyResult;
  dbPageBoundary?: Cursor | null;
  deploymentRows: AlwaysApplySkillRow[];
  limit: number;
}): ListAlwaysApplyResult {
  const boundedLimit = Math.min(Math.max(1, limit || 20), 100);
  const merged = [...deploymentRows, ...dbResult.skills].sort(compareBySkillCursor);
  const sliced = merged.slice(0, boundedLimit);
  const hasMore = merged.length > boundedLimit || dbResult.has_more === true;
  const cursorRow = getMergedPageCursor(sliced, boundedLimit, dbPageBoundary);
  return {
    skills: sliced,
    has_more: hasMore,
    after: hasMore && cursorRow ? encodeCursor(cursorRow) : null,
  };
}

function getMergedPageCursor<T extends Pick<SkillSummaryRow, '_id' | 'updatedAt'>>(
  sliced: T[],
  boundedLimit: number,
  dbPageBoundary?: Cursor | null,
): Pick<SkillSummaryRow, '_id' | 'updatedAt'> | null {
  const lastReturned = sliced.length > 0 ? sliced[sliced.length - 1] : null;
  if (sliced.length < boundedLimit && dbPageBoundary) {
    return dbPageBoundary;
  }
  return lastReturned;
}

function getDbPageBoundary<T extends Pick<SkillSummaryRow, '_id' | 'updatedAt'>>(dbResult: {
  skills: T[];
  has_more?: boolean;
  after?: string | null;
}): Cursor | null {
  if (dbResult.has_more !== true) {
    return null;
  }
  const last = dbResult.skills.length > 0 ? dbResult.skills[dbResult.skills.length - 1] : null;
  if (last?.updatedAt) {
    return { _id: last._id, updatedAt: last.updatedAt };
  }
  return decodeCursor(dbResult.after);
}

function limitRowsToDbPageBoundary<T extends Pick<SkillSummaryRow, '_id' | 'updatedAt'>>(
  rows: T[],
  dbPageBoundary: Cursor | null,
): T[] {
  if (!dbPageBoundary) {
    return rows;
  }
  return rows.filter((row) => compareBySkillCursor(row, dbPageBoundary) <= 0);
}

function toSkillSummaryRow(skill: DeploymentSkill): SkillSummaryRow {
  const { body: _body, frontmatter: _frontmatter, files: _files, ...row } = skill;
  return row;
}

function toSkillDetailRow(skill: DeploymentSkill): SkillDetailRow {
  const { files: _files, ...row } = skill;
  return row;
}

function toAlwaysApplyRow(skill: DeploymentSkill): AlwaysApplySkillRow {
  return {
    _id: skill._id,
    name: skill.name,
    body: skill.body,
    author: skill.author,
    source: skill.source,
    deployment: skill.deployment,
    updatedAt: skill.updatedAt,
    ...(skill.allowedTools !== undefined ? { allowedTools: skill.allowedTools } : {}),
  };
}

function toSkillFileRow(file: DeploymentSkillFile): SkillFileRow {
  const {
    codeEnvRef: _codeEnvRef,
    codeEnvRefs: _codeEnvRefs,
    content: _content,
    isBinary: _isBinary,
    ...row
  } = file;
  return row;
}

function toSkillFileContentRow(file: DeploymentSkillFile): SkillFileContentRow {
  return {
    ...toSkillFileRow(file),
    codeEnvRef: file.codeEnvRef,
    codeEnvRefs: file.codeEnvRefs,
    content: file.content,
    isBinary: file.isBinary,
  };
}

function hasAccessibleId(ids: Types.ObjectId[], skillId: Types.ObjectId): boolean {
  const key = skillId.toString();
  return ids.some((id) => id.toString() === key);
}

function filterDeploymentNameCollisions<
  T extends { name: string } & Pick<SkillSummaryRow, '_id' | 'updatedAt'>,
>(rows: T[], deploymentNames: Set<string>, context: string): CollisionFilterResult<T> {
  if (rows.length === 0 || deploymentNames.size === 0) {
    return { rows };
  }
  const hiddenNames = new Set<string>();
  const filtered = rows.filter((row) => {
    if (!deploymentNames.has(row.name)) {
      return true;
    }
    hiddenNames.add(row.name);
    return false;
  });
  if (hiddenNames.size > 0) {
    const unwarnedNames = Array.from(hiddenNames).filter((name) => {
      const key = `${context}:${name}`;
      if (warnedDeploymentNameCollisions.has(key)) {
        return false;
      }
      warnedDeploymentNameCollisions.add(key);
      return true;
    });
    if (unwarnedNames.length > 0) {
      logger.warn(
        `[deploymentSkills] Hid persisted ${context} skill row(s) shadowed by deployment skill name(s): ${unwarnedNames.join(', ')}`,
      );
    }
  }
  return { rows: filtered };
}

function compareBySkillCursor(
  a: Pick<SkillSummaryRow, '_id' | 'updatedAt'>,
  b: Pick<SkillSummaryRow, '_id' | 'updatedAt'>,
): number {
  const aTime = (a.updatedAt ?? new Date(0)).getTime();
  const bTime = (b.updatedAt ?? new Date(0)).getTime();
  if (aTime !== bTime) {
    return bTime - aTime;
  }
  return a._id.toString().localeCompare(b._id.toString());
}

function isAfterCursor(row: Pick<SkillSummaryRow, '_id' | 'updatedAt'>, cursor: Cursor | null) {
  if (!cursor) {
    return true;
  }
  const rowTime = (row.updatedAt ?? new Date(0)).getTime();
  const cursorTime = cursor.updatedAt.getTime();
  if (rowTime < cursorTime) {
    return true;
  }
  if (rowTime > cursorTime) {
    return false;
  }
  return row._id.toString() > cursor._id.toString();
}

function decodeCursor(cursor: string | null | undefined): Cursor | null {
  if (!cursor || cursor === 'undefined' || cursor === 'null') {
    return null;
  }
  try {
    const decoded = JSON.parse(Buffer.from(cursor, 'base64').toString('utf8')) as {
      updatedAt?: string;
      _id?: string;
    };
    if (!decoded.updatedAt || !decoded._id || !Types.ObjectId.isValid(decoded._id)) {
      return null;
    }
    const updatedAt = new Date(decoded.updatedAt);
    if (Number.isNaN(updatedAt.getTime())) {
      return null;
    }
    return { updatedAt, _id: new Types.ObjectId(decoded._id) };
  } catch {
    return null;
  }
}

function encodeCursor(row: Pick<SkillSummaryRow, '_id' | 'updatedAt'>): string {
  return Buffer.from(
    JSON.stringify({
      updatedAt: (row.updatedAt ?? new Date(0)).toISOString(),
      _id: row._id.toString(),
    }),
  ).toString('base64');
}

function stableObjectId(seed: string): Types.ObjectId {
  return new Types.ObjectId(crypto.createHash('sha1').update(seed).digest('hex').slice(0, 24));
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.promises.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

function normalizePath(value: string): string {
  return value.split(path.sep).join('/');
}

function relativeToRoot(root: string, target: string): string {
  const relative = normalizePath(path.relative(root, target));
  return relative.length > 0 ? relative : '.';
}
