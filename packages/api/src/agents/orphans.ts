import { logger } from '@librechat/data-schemas';
import { EToolResources } from 'librechat-data-provider';
import type { AgentToolResources } from 'librechat-data-provider';

import { convertOcrToContextInPlace } from './legacy';

export const TOOL_RESOURCE_KEYS: ReadonlyArray<keyof AgentToolResources> = [
  EToolResources.execute_code,
  EToolResources.file_search,
  EToolResources.image_edit,
  EToolResources.context,
  EToolResources.ocr,
];

/**
 * Collects every file_id referenced across all tool_resource categories.
 * Duplicates are de-duplicated across categories.
 */
export function collectToolResourceFileIds(
  tool_resources: AgentToolResources | undefined | null,
): string[] {
  if (!tool_resources) {
    return [];
  }
  const seen = new Set<string>();
  for (const key of TOOL_RESOURCE_KEYS) {
    const ids = tool_resources[key]?.file_ids;
    if (!Array.isArray(ids)) {
      continue;
    }
    for (const id of ids) {
      if (typeof id === 'string') {
        seen.add(id);
      }
    }
  }
  return Array.from(seen);
}

/**
 * Converts client-hydrated file objects into identifiers and removes the
 * untrusted object payloads. Runtime file records must always be reloaded from
 * canonical storage after the normal ownership checks.
 */
export function normalizeToolResourceFiles(
  tool_resources: AgentToolResources | undefined | null,
): AgentToolResources | undefined | null {
  if (!tool_resources) {
    return tool_resources;
  }
  for (const key of TOOL_RESOURCE_KEYS) {
    const resource = tool_resources[key];
    if (!resource) {
      continue;
    }
    const ids = new Set(Array.isArray(resource.file_ids) ? resource.file_ids : []);
    if (Array.isArray(resource.files)) {
      for (const file of resource.files) {
        if (typeof file?.file_id === 'string') {
          ids.add(file.file_id);
        }
      }
    }
    if (ids.size > 0 || Array.isArray(resource.file_ids)) {
      resource.file_ids = Array.from(ids);
    }
    delete resource.files;
  }
  return tool_resources;
}

/**
 * Removes the given file_ids from every tool_resource category on the provided
 * tool_resources object. Mutates in place and also returns the same reference
 * for convenience. Returns the count of removed references.
 */
export function stripFileIdsFromToolResources(
  tool_resources: AgentToolResources | undefined | null,
  idsToRemove: Iterable<string>,
): { tool_resources: AgentToolResources | undefined | null; removedCount: number } {
  if (!tool_resources) {
    return { tool_resources, removedCount: 0 };
  }
  const removeSet = idsToRemove instanceof Set ? idsToRemove : new Set(idsToRemove);
  if (removeSet.size === 0) {
    return { tool_resources, removedCount: 0 };
  }
  let removedCount = 0;
  for (const key of TOOL_RESOURCE_KEYS) {
    const resource = tool_resources[key];
    if (!resource || !Array.isArray(resource.file_ids)) {
      continue;
    }
    const before = resource.file_ids.length;
    resource.file_ids = resource.file_ids.filter((id) => !removeSet.has(id));
    removedCount += before - resource.file_ids.length;
  }
  return { tool_resources, removedCount };
}

type OwnedFileRecord = {
  file_id: string;
  user?: { toString(): string } | string | null;
};

/**
 * Removes file IDs from `tool_resources` unless they already exist on the agent
 * or are owned by an allowed uploader. Rejects on lookup failure so a transient
 * read error can never be mistaken for missing files.
 */
export async function pruneToolResourceFileIds({
  tool_resources,
  ownerIds,
  existingToolResources,
  logPrefix,
  getFiles,
}: {
  tool_resources: AgentToolResources | undefined | null;
  ownerIds: string | { toString(): string } | Array<string | { toString(): string }>;
  existingToolResources?: AgentToolResources | null;
  logPrefix: string;
  getFiles: (
    filter: { file_id: { $in: string[] } },
    sort: null,
    select: { file_id: 1; user: 1 },
  ) => Promise<OwnedFileRecord[] | null | undefined>;
}): Promise<number> {
  const referencedFileIds = collectToolResourceFileIds(tool_resources);
  if (referencedFileIds.length === 0) {
    return 0;
  }
  const ownerIdSet = new Set(
    (Array.isArray(ownerIds) ? ownerIds : [ownerIds])
      .filter(Boolean)
      .map((ownerId) => ownerId.toString()),
  );
  const existingFileIds = new Set(collectToolResourceFileIds(existingToolResources ?? {}));

  const files = await getFiles({ file_id: { $in: referencedFileIds } }, null, {
    file_id: 1,
    user: 1,
  });
  if (!Array.isArray(files)) {
    throw new Error('File ownership check returned an invalid result');
  }
  const allowedIds = new Set(
    files
      .filter((file) => {
        if (!file.user) {
          return false;
        }
        return existingFileIds.has(file.file_id) || ownerIdSet.has(file.user.toString());
      })
      .map((file) => file.file_id),
  );
  const disallowedIds = referencedFileIds.filter((id) => !allowedIds.has(id));
  if (disallowedIds.length > 0) {
    logger.warn(`${logPrefix} Pruning ${disallowedIds.length} invalid file reference(s)`);
    return stripFileIdsFromToolResources(tool_resources, disallowedIds).removedCount;
  }
  return 0;
}

/**
 * Builds the `tool_resources` an Agent copy starts from. Every agent-scoped
 * file partition the source holds is carried onto the duplicate, so Code
 * Interpreter, File Search and image-edit uploads survive the copy instead of
 * being dropped. Returns `undefined` when the source holds none, which leaves
 * the Agent schema default in place.
 *
 * Each partition is copied rather than aliased, so the ownership pruning the
 * duplicate path runs afterwards cannot reach back into the source document.
 * Ownership itself is decided there, not here.
 *
 * Legacy `ocr` uploads fold into `context` through the same converter the rest
 * of the Agent pipeline uses.
 */
export function resolveDuplicateToolResources(
  tool_resources: AgentToolResources | undefined | null,
): AgentToolResources | undefined {
  if (!tool_resources || typeof tool_resources !== 'object' || Array.isArray(tool_resources)) {
    return undefined;
  }
  const duplicate: AgentToolResources = {};
  for (const key of TOOL_RESOURCE_KEYS) {
    const resource = tool_resources[key];
    if (!resource || typeof resource !== 'object' || Array.isArray(resource)) {
      continue;
    }
    duplicate[key] = {
      ...resource,
      ...(Array.isArray(resource.file_ids) && { file_ids: [...resource.file_ids] }),
      ...(Array.isArray(resource.files) && { files: [...resource.files] }),
      ...('vector_store_ids' in resource &&
        Array.isArray(resource.vector_store_ids) && {
          vector_store_ids: [...resource.vector_store_ids],
        }),
    };
  }
  if (Object.keys(duplicate).length === 0) {
    return undefined;
  }
  convertOcrToContextInPlace({ tool_resources: duplicate });
  return duplicate;
}
