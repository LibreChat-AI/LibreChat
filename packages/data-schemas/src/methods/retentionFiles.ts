import type { ClientSession, Model } from 'mongoose';
import type {
  IAgent,
  IAgentQueuedTurn,
  IMessage,
  IMongoFile,
  IConversation,
  ISharedLink,
  IScheduleDocument,
  IChatProjectDocument,
} from '~/types';
import type { FileReferences as References } from './fileReferences';
import { referencedFileIds as fileIds } from './fileReferences';
import { RECHECK_MS, UNHELD_CONTEXTS } from './fileHolds';
import { TOOL_RESOURCE_KEYS } from './agent';
import { bucket } from '~/utils/bucket';

export type Reach = {
  tenantId: string | null;
  /** Only holders that end after this moment, or never, can keep a file. */
  after: Date;
  exclude?: { user: string; conversationId: string };
};
type Due = Pick<
  IMongoFile,
  '_id' | 'file_id' | 'tenantId' | 'expiredAt' | 'retentionHold' | 'queuedUploadHold'
>;

/** Most file IDs one holder lookup carries, which bounds the size of Mongo's `$in` predicate. */
export const BATCH = 256;
export type ReleaseResult = { examined: number; released: number };

const ACTIVE_QUEUED_TURN_STATUSES = ['reserving', 'queued', 'claimed'] as const;

/**
 * Calls `visit` for everything that still references one of `ids`: the conversations, messages,
 * waiting queued turns and shared links that outlast `after` or never end, and the chat projects,
 * schedules and agents, which never end.
 *
 * Not every record that carries a file ID is a holder:
 * - A settled queued turn (`admitted`, `cancelled`, `dead`) is not read: an admitted turn hands
 *   ownership to its saved message, and a cancelled or failed turn stops holding its files.
 * - A waiting queued turn (`reserving`, `queued`, `claimed`) holds its files for as long as its
 *   conversation lives, using that conversation's `expiredAt`.
 * - Skill files are not read. A skill's `file_id` names its own stored blob, written under context
 *   `skill_file`, which `UNHELD_CONTEXTS` keeps out of every hold and conversion, so retention
 *   never marks one.
 * - A shared link is read through its `fileSnapshots`, except the links of the chat being converted
 *   (`exclude`). Those follow that chat's deadline, which the conversion gives them, and its
 *   delete routes.
 *
 * Deleting an expired upload detaches it from the chat projects and agents that name it
 * (`detachFilesFromProjects`, `removeAgentResourceFilesFromAllAgents`) without telling their
 * owners. That is intended: a marked upload stays while either holds it, and a dated one is swept
 * as before.
 *
 * The lookups are independent, so they start together unless a transaction session is supplied,
 * which runs one operation at a time.
 */
export async function scan(
  mongoose: typeof import('mongoose'),
  ids: string[],
  { tenantId, after, exclude }: Reach,
  visit: (ids: string[], expiredAt?: Date | null) => void,
  session?: ClientSession,
): Promise<void> {
  const Conversation = mongoose.models.Conversation as Model<IConversation>;
  const Message = mongoose.models.Message as Model<IMessage>;
  const AgentQueuedTurn = mongoose.models.AgentQueuedTurn as Model<IAgentQueuedTurn> | undefined;
  const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument> | undefined;
  const Schedule = mongoose.models.Schedule as Model<IScheduleDocument> | undefined;
  const Agent = mongoose.models.Agent as Model<IAgent> | undefined;
  const SharedLink = mongoose.models.SharedLink as Model<ISharedLink> | undefined;
  const others = {
    tenantId,
    $and: [{ $or: [{ expiredAt: null }, { expiredAt: { $gt: after } }] }],
    ...(exclude && { $nor: [exclude] }),
  };
  const found = { $in: ids };
  const paths = ['files', 'attachments', 'content.file', 'content.image_file', 'content.files'];
  const reads = [
    async () => {
      const cursor = Conversation.find({ ...others, files: found })
        .select('files expiredAt')
        .session(session ?? null)
        .lean<Pick<IConversation, 'files' | 'expiredAt'>[]>()
        .cursor();
      for await (const row of cursor) visit(row.files ?? [], row.expiredAt);
    },
    async () => {
      const cursor = Message.find({
        ...others,
        $or: [
          ...paths.map((path) => ({ [`${path}.file_id`]: found })),
          { 'content.file_id': found },
        ],
      })
        .select(
          [...paths.map((path) => `${path}.file_id`), 'content.file_id', 'expiredAt'].join(' '),
        )
        .session(session ?? null)
        .lean<(References & { expiredAt?: Date })[]>()
        .cursor();
      for await (const row of cursor) visit(fileIds(row), row.expiredAt);
    },
    async () => {
      const cursor = SharedLink?.find({ ...others, 'fileSnapshots.file_id': found })
        .select('fileSnapshots.file_id expiredAt')
        .session(session ?? null)
        .lean<Pick<ISharedLink, 'fileSnapshots' | 'expiredAt'>[]>()
        .cursor();
      for await (const row of cursor ?? []) {
        visit(
          (row.fileSnapshots ?? []).map((snapshot) => snapshot.file_id),
          row.expiredAt,
        );
      }
    },
    async () => {
      const cursor = ChatProject?.find({ tenantId, file_ids: found })
        .select('file_ids')
        .session(session ?? null)
        .lean<Pick<IChatProjectDocument, 'file_ids'>[]>()
        .cursor();
      for await (const row of cursor ?? []) visit(row.file_ids ?? []);
    },
    async () => {
      const cursor = Schedule?.find({ tenantId, file_ids: found })
        .select('file_ids')
        .session(session ?? null)
        .lean<Pick<IScheduleDocument, 'file_ids'>[]>()
        .cursor();
      for await (const row of cursor ?? []) visit(row.file_ids ?? []);
    },
    async () => {
      const resources = TOOL_RESOURCE_KEYS.map((key) => `tool_resources.${key}.file_ids`);
      const cursor = Agent?.find({
        tenantId,
        $or: resources.map((path) => ({ [path]: found })),
      })
        .select(resources.join(' '))
        .session(session ?? null)
        .lean<Pick<IAgent, 'tool_resources'>[]>()
        .cursor();
      for await (const row of cursor ?? []) {
        for (const key of TOOL_RESOURCE_KEYS) visit(row.tool_resources?.[key]?.file_ids ?? []);
      }
    },
    async () => {
      if (!AgentQueuedTurn) return;
      const rows = await AgentQueuedTurn.find({
        tenantId,
        'files.0': { $exists: true },
        'files.file_id': found,
        status: { $in: ACTIVE_QUEUED_TURN_STATUSES },
        ...(exclude &&
          mongoose.isObjectIdOrHexString(exclude.user) && {
            $nor: [
              {
                user: new mongoose.Types.ObjectId(exclude.user),
                conversationId: exclude.conversationId,
              },
            ],
          }),
      })
        .select('user conversationId files.file_id')
        .session(session ?? null)
        .lean<Pick<IAgentQueuedTurn, 'user' | 'conversationId' | 'files'>[]>();
      if (!rows.length) return;
      const scopes = [
        ...new Map(
          rows.map((r) => [
            `${String(r.user)}\0${r.conversationId}`,
            { user: String(r.user), conversationId: r.conversationId },
          ]),
        ).values(),
      ];
      const live = new Map<string, Date | null | undefined>();
      for (let start = 0; start < scopes.length; start += BATCH) {
        const convos = await Conversation.find({
          tenantId,
          $and: [{ $or: [{ expiredAt: null }, { expiredAt: { $gt: after } }] }],
          $or: scopes.slice(start, start + BATCH),
        })
          .select('user conversationId expiredAt')
          .session(session ?? null)
          .lean<Pick<IConversation, 'user' | 'conversationId' | 'expiredAt'>[]>();
        for (const convo of convos) {
          live.set(`${String(convo.user)}\0${convo.conversationId}`, convo.expiredAt);
        }
      }
      for (const row of rows) {
        const key = `${String(row.user)}\0${row.conversationId}`;
        if (live.has(key))
          visit(
            (row.files ?? []).map((f) => f.file_id),
            live.get(key),
          );
      }
    },
  ];
  if (session) {
    for (const read of reads) await read();
    return;
  }
  await Promise.all(reads.map((read) => read()));
}

/**
 * A fork reuses the original file IDs. Check permanent holders before expiring file bytes.
 *
 * A file a permanent holder keeps loses its deadline and records the one retention selected for it
 * in `retentionHold`, so `releaseHeldFiles` can apply it once no permanent holder remains.
 */
export async function retainConversationFiles(
  mongoose: typeof import('mongoose'),
  scope: { user: string; tenantId: string | null; conversationId: string },
  expiredAt: Date,
  session?: ClientSession,
): Promise<void> {
  if (!mongoose.isObjectIdOrHexString(scope.user)) return;
  const Conversation = mongoose.models.Conversation as Model<IConversation>;
  const Message = mongoose.models.Message as Model<IMessage>;
  const File = mongoose.models.File as Model<IMongoFile>;
  const owner = { user: scope.user, tenantId: scope.tenantId };
  const reach = {
    tenantId: scope.tenantId,
    after: expiredAt,
    exclude: { user: scope.user, conversationId: scope.conversationId },
  };
  const eligible = {
    ...owner,
    context: { $nin: UNHELD_CONTEXTS },
  };
  const pending = new Set<string>();
  const flush = async () => {
    if (!pending.size) return;
    const ids = [...pending];
    const deadlines = new Map(ids.map((id) => [id, expiredAt.getTime()]));
    const kept = new Set<string>();
    await scan(
      mongoose,
      ids,
      reach,
      (found, until) => {
        for (const id of found) {
          const current = deadlines.get(id);
          if (current == null) continue;
          if (until == null) kept.add(id);
          else deadlines.set(id, Math.max(current, until.getTime()));
        }
      },
      session,
    );
    const deadline = (id: string) => deadlines.get(id) ?? 0;
    const dated = bucket(
      ids.filter((id) => !kept.has(id)),
      deadline,
    );
    const held = bucket(
      ids.filter((id) => kept.has(id)),
      deadline,
    );
    const options = { timestamps: false as const, session };
    // Conversion takes ownership of a provisional upload hold. If enqueue already
    // cleared it, the ordinary date or hold write below still applies.
    await File.updateMany(
      { ...eligible, file_id: { $in: ids }, queuedUploadHold: { $ne: null } },
      { $unset: { queuedUploadHold: 1 } },
      options,
    );
    for (const [time, group] of dated) {
      const date = new Date(time);
      /** A marked file is not dated here: a holder can have taken it since the scan above, and the
       *  mark is what keeps that hold, so only the release that reads the holders again clears one. */
      await File.updateMany(
        {
          ...eligible,
          file_id: { $in: group },
          expiredAt: { $ne: date },
          retentionHold: null,
        },
        { $set: { expiredAt: date } },
        options,
      );
    }
    for (const [time, group] of held) {
      const hold = new Date(time);
      await File.updateMany(
        {
          ...eligible,
          file_id: { $in: group },
          $or: [
            { expiredAt: { $ne: null } },
            { retentionHold: null },
            { retentionHold: { $lt: hold } },
          ],
        },
        { $unset: { expiredAt: 1 }, $max: { retentionHold: hold } },
        options,
      );
    }
    pending.clear();
  };
  // Limit the size of Mongo's $in predicate even on a large imported history.
  const add = async (ids: string[]) => {
    for (const id of ids) {
      pending.add(id);
      if (pending.size === BATCH) await flush();
    }
  };
  const parent = await Conversation.findOne(scope)
    .select('files')
    .session(session ?? null)
    .lean<Pick<IConversation, 'files'>>();
  await add(parent?.files ?? []);
  const messages = Message.find({
    ...scope,
    $or: [{ 'files.0': { $exists: true } }, { 'attachments.0': { $exists: true } }],
  })
    .select('files.file_id attachments.file_id')
    .session(session ?? null)
    .lean<References[]>()
    .cursor();
  for await (const row of messages) await add(fileIds(row));
  const owned = File.find(scope)
    .select('file_id')
    .session(session ?? null)
    .lean<Pick<IMongoFile, 'file_id'>[]>()
    .cursor();
  for await (const file of owned) await add([file.file_id]);
  const AgentQueuedTurn = mongoose.models.AgentQueuedTurn as Model<IAgentQueuedTurn> | undefined;
  if (AgentQueuedTurn && mongoose.isObjectIdOrHexString(scope.user)) {
    const turns = AgentQueuedTurn.find({
      user: new mongoose.Types.ObjectId(scope.user),
      tenantId: scope.tenantId,
      conversationId: scope.conversationId,
      'files.0': { $exists: true },
      status: { $in: ACTIVE_QUEUED_TURN_STATUSES },
    })
      .select('files.file_id')
      .session(session ?? null)
      .lean<Pick<IAgentQueuedTurn, 'files'>[]>()
      .cursor();
    for await (const turn of turns) await add((turn.files ?? []).map((file) => file.file_id));
  }
  await flush();
}

/** What the live holders of `ids` say: which are kept by a permanent one, and how long the rest are held. */
async function survey(
  mongoose: typeof import('mongoose'),
  ids: string[],
  reach: Reach,
): Promise<{ kept: Set<string>; until: Map<string, number> }> {
  const wanted = new Set(ids);
  const kept = new Set<string>();
  const until = new Map<string, number>();
  await scan(mongoose, ids, reach, (found, expiredAt) => {
    for (const id of found) {
      if (!wanted.has(id)) continue;
      if (expiredAt == null) kept.add(id);
      else until.set(id, Math.max(until.get(id) ?? 0, expiredAt.getTime()));
    }
  });
  return { kept, until };
}

/**
 * Dates every file a permanent holder was keeping once no permanent holder is left, so the file
 * sweep removes it as it would have without that holder.
 *
 * Only files `retainConversationFiles` marked with `retentionHold` are looked at, never a plain
 * upload, and at most `limit` per pass, oldest mark first. A mark is not looked at before the
 * deadline it carries, since the file would still be live without its holder. A file whose
 * permanent holder remains is looked at again a day later. Holders are searched in the file's own
 * tenant, whoever owns them, so a reference never has to be proven to be the owner's.
 *
 * The deadline is written with the mark still on, and the sweep leaves a marked file alone, so a
 * release stays provisional until the holders have been read again. That second read puts back a
 * file that a permanent attachment reached in between, extends one a dated chat attached, and only
 * then clears the mark. A pass that fails before that leaves the mark, and the next pass finishes
 * it. A write only applies to a file that is still marked and due, so a conversion that raised or
 * cleared the mark in the meantime wins.
 */
export async function releaseHeldFiles(
  mongoose: typeof import('mongoose'),
  { limit = 100, now = new Date() }: { limit?: number; now?: Date } = {},
): Promise<ReleaseResult> {
  const File = mongoose.models.File as Model<IMongoFile>;
  const options = { timestamps: false as const };
  const waiting = new Date(now.getTime() + RECHECK_MS);
  const ids = (files: Due[]) => [...new Set(files.map((file) => file.file_id))];
  const marked = (files: Due[]) => ({
    _id: { $in: files.map((file) => file._id) },
    retentionHold: { $lte: now },
  });
  /** The latest of the file's own deadline or mark and the dated holders that outlast it. */
  const until = (file: Due, dated: Map<string, number>) =>
    Math.max(
      file.expiredAt?.getTime() ?? file.retentionHold?.getTime() ?? 0,
      dated.get(file.file_id) ?? 0,
    );
  const keep = async (files: Due[]) => {
    if (!files.length) return;
    // A real reference may have landed after an interrupted enqueue. Finish
    // promotion instead of putting this upload on a recurring removal timer.
    if (files.some((file) => file.queuedUploadHold != null)) {
      await File.updateMany(
        {
          ...marked(files),
          queuedUploadHold: { $ne: null },
          $expr: { $eq: ['$retentionHold', '$queuedUploadHold'] },
        },
        { $unset: { expiredAt: 1, retentionHold: 1, queuedUploadHold: 1 } },
        options,
      );
    }
    await File.updateMany(
      marked(files),
      { $unset: { expiredAt: 1 }, $set: { retentionHold: waiting } },
      options,
    );
  };
  const settle = async (batch: Due[], tenantId: string | null): Promise<number> => {
    const reach = { tenantId, after: now };
    const first = await survey(mongoose, ids(batch), reach);
    const free = batch.filter((file) => !first.kept.has(file.file_id));
    const kept = batch.filter((file) => first.kept.has(file.file_id));
    await keep(kept);
    for (const [time, group] of bucket(free, (file) => until(file, first.until))) {
      await File.updateMany(
        {
          ...marked(group),
          $or: [{ expiredAt: null }, { expiredAt: { $lt: new Date(time) } }],
        },
        { $set: { expiredAt: new Date(time) } },
        options,
      );
    }
    if (!free.length) return 0;
    // An attachment can land between the first read and the write: read once more before the
    // release stops being provisional, so a permanent one takes the file back and a dated one
    // extends its deadline.
    const second = await survey(mongoose, ids(free), reach);
    const back = free.filter((file) => second.kept.has(file.file_id));
    await keep(back);
    const done = free.filter((file) => !second.kept.has(file.file_id));
    const extended = done.filter((file) => until(file, second.until) > until(file, first.until));
    for (const [time, group] of bucket(extended, (file) => until(file, second.until))) {
      await File.updateMany(
        { ...marked(group), expiredAt: { $lt: new Date(time) } },
        { $set: { expiredAt: new Date(time) } },
        options,
      );
    }
    const result = done.length
      ? await File.updateMany(
          { ...marked(done), expiredAt: { $ne: null } },
          { $unset: { retentionHold: 1, queuedUploadHold: 1 } },
          options,
        )
      : { modifiedCount: 0 };
    return result.modifiedCount;
  };

  const due = await File.find({ retentionHold: { $lte: now }, trashedAt: null })
    .select('+retentionHold +queuedUploadHold file_id tenantId expiredAt')
    .sort({ retentionHold: 1 })
    .limit(Math.max(1, limit))
    .lean<Due[]>();
  const tenants = new Map<string | null, Due[]>();
  for (const file of due) {
    const tenant = file.tenantId ?? null;
    const files = tenants.get(tenant);
    if (files) files.push(file);
    else tenants.set(tenant, [file]);
  }
  let released = 0;
  for (const [tenantId, files] of tenants) {
    for (let start = 0; start < files.length; start += BATCH) {
      released += await settle(files.slice(start, start + BATCH), tenantId);
    }
  }
  return { examined: due.length, released };
}
