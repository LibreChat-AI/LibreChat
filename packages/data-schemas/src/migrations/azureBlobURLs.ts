import type { AnyBulkWriteOperation, ObjectId } from 'mongodb';
import type { Connection } from 'mongoose';

type Row = { _id: ObjectId; [key: string]: unknown };
type Change = { path: string; old: string; value: string };
type Result = { pending: number; updated: number; skipped: number };

const fields: Record<string, string[]> = {
  files: ['filepath'],
  skillfiles: ['filepath'],
  users: ['avatar'],
  groups: ['avatar'],
  agents: ['avatar.filepath', 'versions[].avatar.filepath'],
  sharedlinks: ['fileSnapshots[].filepath'],
  messages: ['files[].filepath', 'attachments[].filepath', 'content[].files[].filepath'],
  agentqueuedturns: ['files[].filepath'],
};

function clean(value: string, avatar: boolean, source?: string, endpoint?: URL): string {
  if (!/[?#]/.test(value)) return value;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return value;
  }
  if (!['http:', 'https:'].includes(url.protocol)) return value;
  const matches =
    endpoint?.origin === url.origin &&
    (url.pathname === endpoint.pathname ||
      url.pathname.startsWith(`${endpoint.pathname.replace(/\/$/, '')}/`));
  const azure =
    source === 'azure_blob' ||
    (source == null && (matches || (!avatar && /\.blob\.core\.windows\.net$/i.test(url.hostname))));
  if (!azure) return value;
  const flags = avatar ? [...value.matchAll(/[?&]manual=(true|false)(?=[&#]|$)/g)] : [];
  const manual = flags[flags.length - 1]?.[1];
  url.search = '';
  url.hash = '';
  if (manual !== undefined) url.searchParams.set('manual', manual);
  return url.href;
}

function isRow(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function visit(
  value: unknown,
  parts: string[],
  path: string,
  changes: Change[],
  source?: string,
  endpoint?: URL,
): void {
  if (parts.length === 0) {
    if (typeof value !== 'string') return;
    const next = clean(
      value,
      path === 'avatar' || path === 'avatar.filepath' || path.endsWith('.avatar.filepath'),
      source,
      endpoint,
    );
    if (next !== value) changes.push({ path, old: value, value: next });
    return;
  }
  if (!isRow(value)) return;
  const [part, ...rest] = parts;
  if (part.endsWith('[]')) {
    const key = part.slice(0, -2);
    const items = value[key];
    if (!Array.isArray(items)) return;
    items.forEach((item, index) =>
      visit(item, rest, `${path}${path ? '.' : ''}${key}.${index}`, changes, source, endpoint),
    );
    return;
  }
  const nextSource = path === '' && part === 'avatar' ? source : value.source;
  visit(
    value[part],
    rest,
    `${path}${path ? '.' : ''}${part}`,
    changes,
    typeof nextSource === 'string' ? nextSource : source,
    endpoint,
  );
}

/** Remove signed Azure transport query strings from persisted file references. */
export async function migrateAzureBlobURLs(
  connection: Connection,
  options: { dryRun?: boolean; batchSize?: number; endpoint?: string } = {},
): Promise<Record<string, Result>> {
  const size = options.batchSize ?? 100;
  if (!Number.isSafeInteger(size) || size < 1) {
    throw new RangeError('batchSize must be a positive integer');
  }
  const endpoint = options.endpoint ? new URL(options.endpoint) : undefined;
  const result: Record<string, Result> = {};
  for (const [name, paths] of Object.entries(fields)) {
    const collection = connection.db!.collection<Row>(name);
    const stats: Result = { pending: 0, updated: 0, skipped: 0 };
    result[name] = stats;
    let batch: AnyBulkWriteOperation<Row>[] = [];
    const flush = async () => {
      if (!batch.length) return;
      // eslint-disable-next-line no-restricted-syntax -- offline migration must cover all tenants
      const written = await collection.bulkWrite(batch, { ordered: false });
      stats.updated += written.modifiedCount;
      stats.skipped += batch.length - written.modifiedCount;
      batch = [];
    };
    const projection = Object.fromEntries(
      paths.map((path) => [path.split('.')[0].replace('[]', ''), 1]),
    );
    projection.source = 1;
    for await (const row of collection.find({}, { projection }).batchSize(size)) {
      const changes: Change[] = [];
      const source = name === 'groups' || name === 'users' ? undefined : row.source;
      for (const path of paths) {
        visit(
          row,
          path.split('.'),
          '',
          changes,
          typeof source === 'string' ? source : undefined,
          endpoint,
        );
      }
      if (!changes.length) continue;
      stats.pending++;
      if (options.dryRun) continue;
      const guards: Record<string, unknown>[] = changes.map(({ path, old }) => ({ [path]: old }));
      for (const path of paths) {
        if (
          !path.includes('[]') ||
          !changes.some(({ path: changed }) => changed.startsWith(path.split('[]')[0]))
        )
          continue;
        const key = path.split('[]')[0];
        guards.push({ [key]: row[key] });
      }
      batch.push({
        updateOne: {
          filter: { _id: row._id, $and: guards },
          update: { $set: Object.fromEntries(changes.map(({ path, value }) => [path, value])) },
        },
      });
      if (batch.length >= size) await flush();
    }
    if (!options.dryRun) await flush();
  }
  return result;
}
