import { isFileDeleting, projectFileRefs } from '@librechat/data-schemas';
import {
  FileSources,
  Permissions,
  projectFilesEnabled,
  resolveSandboxFilename,
} from 'librechat-data-provider';
import type { AllMethods, AppConfig, IMongoFile, ProjectFileRecord } from '@librechat/data-schemas';
import type { Readable } from 'node:stream';
import type {
  FileReference,
  ImportBudget,
  ImportedFile,
  ImportFault,
  ImportResult,
  ImportScope,
} from './types';
import type { ArtifactCaller } from '../service';
import { findChatProjectFile, getChatProjectFileAvailability } from '~/projects/resources';
import { assertModelBoundContent } from '~/middleware/modelBoundContent';
import { canUseProjects, checkProjectAccess } from '~/projects/access';
import { baseName, readBounded, roomOf, toContent } from './bytes';
import { reportLocatorTraversalFailure } from '~/app/metrics';
import { hasActiveFilePolicy } from '~/protection/files';
import { getSafeErrorMetadata } from '~/utils/errors';
import { resolveDownloadPath } from '~/storage/path';

/** Names that an answer lists. */
const MAX_NAMES = 20;

/** The part of a request the storage strategies read. */
interface StorageRequest {
  config?: AppConfig;
  user: { id: string; _id: string; tenantId?: string };
}

export interface AttachmentDeps {
  db: Pick<
    AllMethods,
    | 'getConvo'
    | 'getFiles'
    | 'getMessages'
    | 'getRoleByName'
    | 'getProjectFiles'
    | 'getChatProjectGrant'
  >;
  getStrategyFunctions: (source: string) => {
    getDownloadStream?: (req: StorageRequest, filepath: string) => Promise<Readable>;
  };
  logger: { warn: (...args: unknown[]) => void };
}

type StoredFile = IMongoFile | ProjectFileRecord;

/** A file that this person may copy, before anything of its content is read. */
interface Candidate {
  id: string;
  name: string;
  size: number;
  /** The whole record, asked for with the same check that found the file. */
  open: () => Promise<StoredFile | null>;
}

/** What is stored of a picture can have another type than its name says. */
const nameOf = ({ filename, type, source }: StoredFile): string => {
  const name = baseName(resolveSandboxFilename(filename, type));
  /** Of some documents only the text is kept, which is not what their name promises. */
  return source === FileSources.text && !/\.(?:txt|md)$/i.test(name) ? `${name}.txt` : name;
};

const candidate = (file: StoredFile, open: Candidate['open']): Candidate => ({
  id: file.file_id,
  name: nameOf(file),
  size: file.bytes,
  open,
});

/**
 * Finds and reads the files of a chat for the person who is asking. The chat's own files are
 * theirs, and those of its project are the ones that they could download there right now. Files
 * that only belong to the agent are not among them: its author gave them to it for answers.
 */
export function createAttachmentReader({ db, getStrategyFunctions, logger }: AttachmentDeps) {
  async function findOwn({ user }: ArtifactCaller, ids: string[]): Promise<Candidate[]> {
    if (ids.length === 0) {
      return [];
    }
    const owned = { user: user.id, ...(user.tenantId != null && { tenantId: user.tenantId }) };
    const files = (await db.getFiles({ ...owned, file_id: { $in: ids } })) ?? [];
    return files
      .filter((file) => !isFileDeleting(file))
      .map((file) =>
        candidate(file, async () => {
          const [whole] = (await db.getFiles({ ...owned, file_id: file.file_id }, null, {})) ?? [];
          return whole && !isFileDeleting(whole) ? whole : null;
        }),
      );
  }

  /** The same checks as for a download from the project's page, each made for this call. */
  async function findShared(
    { user, config }: ArtifactCaller,
    projectId: string | null | undefined,
  ): Promise<Candidate[]> {
    if (!projectId || !projectFilesEnabled(config.projects)) {
      return [];
    }
    const [isAllowed, access] = await Promise.all([
      canUseProjects(user, Permissions.USE, db),
      checkProjectAccess(user, projectId, 'content', db),
    ]);
    if (!isAllowed || !access.ok) {
      return [];
    }
    const { project } = access;
    const lookup = {
      files: projectFileRefs(project),
      tenantId: project.tenantId,
      getProjectFiles: db.getProjectFiles,
    };
    const files = lookup.files.length > 0 ? await db.getProjectFiles(lookup) : [];
    return files
      .filter((file) => getChatProjectFileAvailability(file) === 'ready')
      .map((file) =>
        candidate(file, () => findChatProjectFile({ ...lookup, fileId: file.file_id })),
      );
  }

  async function list(caller: ArtifactCaller, scope: ImportScope): Promise<Candidate[]> {
    const { conversationId } = scope;
    const { id } = caller.user;
    const [chat, messages] = conversationId
      ? await Promise.all([
          db.getConvo(id, conversationId, { omitMessages: true }),
          db.getMessages({ conversationId, user: id }, 'files attachments'),
        ])
      : [null, []];
    const ids = new Set([...scope.sentFileIds, ...(chat?.files ?? [])]);
    for (const { files = [], attachments = [] } of messages ?? []) {
      for (const file of [...(files ?? []), ...(attachments ?? [])]) {
        const { file_id: fileId }: { file_id?: unknown } = file ?? {};
        if (typeof fileId === 'string') {
          ids.add(fileId);
        }
      }
    }
    const [own, shared] = await Promise.all([
      findOwn(caller, [...ids]),
      findShared(caller, chat ? chat.chatProjectId : scope.projectId),
    ]);
    /** A file that the person has taken out of the chat is not there for the agent. */
    const hidden = new Set(chat?.excludedFiles);
    const found = new Map([...shared, ...own].map((file) => [file.id, file]));
    return [...found.values()].filter((file) => !hidden.has(file.id));
  }

  function choose(files: Candidate[], name: string): Candidate | ImportFault {
    const fault = { from: 'attachment', file: name } as const;
    const named = files.filter((file) => file.id === name);
    const matches = named.length > 0 ? named : files.filter((file) => file.name === name);
    if (matches.length === 1) {
      return matches[0];
    }
    if (matches.length === 0) {
      const available = files.slice(0, MAX_NAMES).map((file) => file.name);
      return { ...fault, code: 'file_not_found', available };
    }
    const choices = matches.slice(0, MAX_NAMES).map(({ open: _open, ...file }) => file);
    return { ...fault, code: 'file_ambiguous', choices };
  }

  async function load(
    { user, config }: ArtifactCaller,
    file: StoredFile,
    limit: number,
    signal?: AbortSignal,
  ): Promise<Buffer | null | undefined> {
    const source = file.source || FileSources.local;
    if (source === FileSources.text) {
      const text = file.text == null ? undefined : Buffer.from(file.text);
      return text && text.length > limit ? null : text;
    }
    const { getDownloadStream } = getStrategyFunctions(source);
    if (!getDownloadStream) {
      return undefined;
    }
    const { id, tenantId } = user;
    const request = { config, user: { id, _id: id, tenantId } };
    return readBounded(await getDownloadStream(request, resolveDownloadPath(file)), limit, signal);
  }

  async function read(
    caller: ArtifactCaller,
    { name, as }: FileReference,
    chosen: Candidate,
    budget: ImportBudget,
    signal?: AbortSignal,
  ): Promise<ImportedFile | ImportFault> {
    const fault = { from: 'attachment', file: name } as const;
    const { filters } = caller.config;
    const file = await chosen.open();
    if (!file) {
      return { ...fault, code: 'file_not_found' };
    }
    /** The artifact's own check sees the bytes. This one also sees the text kept of a document. */
    if (hasActiveFilePolicy(filters)) {
      const onTraversalFailure = reportLocatorTraversalFailure;
      assertModelBoundContent({ files: [file], filters, onTraversalFailure });
    }
    const { max, ...limit } = roomOf(budget);
    let bytes: Buffer | null | undefined;
    try {
      bytes = await load(caller, file, max, signal);
    } catch (error) {
      signal?.throwIfAborted();
      logger.warn('[exhibit] A file could not be copied', getSafeErrorMetadata(error));
      return { ...fault, code: 'unreadable' };
    }
    if (bytes === undefined) {
      return { ...fault, code: 'no_content' };
    }
    if (bytes === null) {
      return { ...fault, ...limit, size: file.bytes };
    }
    budget.left -= bytes.length;
    return { path: as ?? chosen.name, content: toContent(bytes) };
  }

  return async function readAttachments(
    caller: ArtifactCaller,
    scope: ImportScope,
    wanted: readonly FileReference[],
    budget: ImportBudget,
    signal?: AbortSignal,
  ): Promise<ImportResult> {
    const files = await list(caller, scope);
    const chosen = wanted.map((reference) => ({ reference, file: choose(files, reference.name) }));
    const missing = chosen.flatMap(({ file }) => ('code' in file ? [file] : []));
    if (missing.length > 0) {
      return { ok: false, faults: missing };
    }
    const copied: ImportedFile[] = [];
    const faults: ImportFault[] = [];
    /** One after the other, so that no more than the limit is ever in memory. */
    for (const { reference, file } of chosen) {
      if ('code' in file) {
        continue;
      }
      const result = await read(caller, reference, file, budget, signal);
      if ('code' in result) {
        faults.push(result);
      } else {
        copied.push(result);
      }
    }
    return faults.length > 0 ? { ok: false, faults } : { ok: true, files: copied };
  };
}
