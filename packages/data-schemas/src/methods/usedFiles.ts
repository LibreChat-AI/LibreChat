import type { Model } from 'mongoose';
import { BATCH, scan } from './retentionFiles';
import { TOOL_RESOURCE_KEYS } from './agent';

/**
 * The references retention has no reason to read: the saved versions an agent can be reverted to,
 * file search citations, direct tool calls, queued turns, presets, skill files and project
 * contributions. A prompt stores text only, so it cannot name a file.
 */
const PATHS: ReadonlyArray<readonly [model: string, paths: string[]]> = [
  [
    'Agent',
    TOOL_RESOURCE_KEYS.flatMap((key) => [
      `tool_resources.${key}.files.file_id`,
      `versions.tool_resources.${key}.file_ids`,
      `versions.tool_resources.${key}.files.file_id`,
    ]),
  ],
  ['Message', ['attachments.file_search.sources.fileId']],
  ['Conversation', ['file_ids']],
  ['ToolCall', ['attachments.file_id', 'attachments.file_search.sources.fileId']],
  ['AgentQueuedTurn', ['files.file_id']],
  ['Preset', ['file_ids']],
  ['SkillFile', ['file_id']],
  ['ChatProject', ['contributed.file_id']],
];

/** Every value at a dot path, through any arrays on the way. */
function values(node: unknown, path: string[]): unknown[] {
  if (Array.isArray(node)) return node.flatMap((item) => values(item, path));
  if (path.length === 0) return [node];
  if (node == null || typeof node !== 'object') return [];
  return values((node as Record<string, unknown>)[path[0]], path.slice(1));
}

/**
 * The ids among `ids` that anything in the tenant still references. A record counts whatever its
 * own deadline, apart from the chats and shared links retention already treats as gone.
 */
export async function findUsedFileIds(
  mongoose: typeof import('mongoose'),
  ids: string[],
  tenantId: string | null,
): Promise<string[]> {
  const wanted = new Set(ids);
  const used = new Set<string>();
  const visit = (found: unknown[]) => {
    for (const id of found) {
      if (typeof id === 'string' && wanted.has(id)) used.add(id);
    }
  };
  const read = async (batch: string[], name: string, paths: string[]) => {
    const model = mongoose.models[name] as Model<unknown> | undefined;
    const cursor = model
      ?.find({ tenantId, $or: paths.map((path) => ({ [path]: { $in: batch } })) })
      .select(paths.join(' '))
      .lean()
      .cursor();
    for await (const row of cursor ?? []) {
      for (const path of paths) visit(values(row, path.split('.')));
    }
  };

  for (let start = 0; start < ids.length; start += BATCH) {
    const batch = ids.slice(start, start + BATCH);
    await Promise.all([
      scan(mongoose, batch, { tenantId, after: new Date() }, visit),
      ...PATHS.map(([name, paths]) => read(batch, name, paths)),
    ]);
  }
  return [...used];
}
