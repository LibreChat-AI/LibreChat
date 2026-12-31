import { randomBytes } from 'crypto';
import type { Model, QueryFilter } from 'mongoose';
import type { SaveArtifactMarkupInput, LeanArtifactMarkup, IArtifactMarkup } from '~/types/exhibit';
import type { IConversation } from '~/types';
import { tenantPartitionFilter, tenantRows } from '~/models/plugins/tenantIsolation';
import { tenantSafeBulkWrite } from '~/utils/tenantBulkWrite';

const DAY_MS = 86_400_000;
/** For a drawing that was put into the composer and never sent. */
const UNSENT_MS = DAY_MS;
/** How often the chats of a drawing are looked for, unless one of them ends sooner. */
const RECHECK_MS = 30 * DAY_MS;

const MARKER = 'mk_';
const ID = /\bmk_[0-9a-f]{16}\b/g;

type Text = { text?: unknown; content?: unknown };
/** A chat, whose it is, and the drawings that a text stored in it names. */
export interface MarkupMention {
  user: unknown;
  conversationId: unknown;
  /** When the text ends by itself. */
  expiredAt?: unknown;
  ids: string[];
}

export interface ExhibitMarkupMethods {
  /** Resolves with the id that the person's message names. */
  saveArtifactMarkup: (input: SaveArtifactMarkupInput) => Promise<string>;
  /** Only for the person who drew it. The caller has checked that they may see the artifact now. */
  getArtifactMarkup: (key: {
    markupId: string;
    user: string;
  }) => Promise<LeanArtifactMarkup | null>;
  /** Drawings whose chats may have ended without being deleted. */
  listDueArtifactMarkup: (limit: number) => Promise<LeanArtifactMarkup[]>;
  /** Deletes the drawing if none of the chats it was sent in is left. */
  checkArtifactMarkup: (markup: LeanArtifactMarkup | LeanArtifactMarkup[]) => Promise<void>;
}

/** The drawings a message names: in its text, and in what was steered into an answer. */
export function mentionedMarkup({ text, content }: Text): string[] {
  const parts: { steer?: unknown }[] = Array.isArray(content) ? content : [];
  const ids = [text, ...parts.map((part) => part?.steer)].flatMap((value) =>
    typeof value === 'string' && value.includes(MARKER) ? (value.match(ID) ?? []) : [],
  );
  return ids.length > 1 ? [...new Set(ids)] : ids;
}

/**
 * Keeps the drawings that a chat names for as long as the chat. Goes before the text is stored, so
 * that a drawing never ends while a message in a chat names it. Only drawings of the same person.
 */
export async function keepMarkup(
  mongoose: typeof import('mongoose'),
  mentions: MarkupMention[],
): Promise<void> {
  for (const { user, conversationId, expiredAt, ids } of mentions) {
    if (ids.length === 0 || typeof conversationId !== 'string' || !conversationId) {
      continue;
    }
    if (!mongoose.isObjectIdOrHexString(user)) {
      continue;
    }
    const now = new Date();
    const filter: QueryFilter<IArtifactMarkup> = {
      $and: [
        { $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] },
        { $or: [{ endsAt: null }, { endsAt: { $gt: now } }] },
      ],
      markupId: { $in: ids },
      user: String(user),
    };
    const next = now.getTime() + RECHECK_MS;
    const ends = expiredAt instanceof Date ? expiredAt.getTime() : NaN;
    const Markup: Model<IArtifactMarkup> | undefined = mongoose.models.ArtifactMarkup;
    await Markup?.updateMany(
      filter,
      {
        $addToSet: { chats: conversationId },
        $min: { checkAt: new Date(ends < next ? ends : next) },
        $unset: { expiresAt: 1 },
      },
      { timestamps: false },
    );
  }
}

/** Older writers recorded at most twenty chats. Look for omitted copies before deleting. */
async function releaseMarkup(
  mongoose: typeof import('mongoose'),
  rows: LeanArtifactMarkup[],
): Promise<void> {
  const Markup: Model<IArtifactMarkup> = mongoose.models.ArtifactMarkup;
  const Conversation: Model<IConversation> = mongoose.models.Conversation;
  const { user, tenantId } = rows[0];
  const owner = { user: String(user), ...tenantRows(tenantId) };
  const references = new Map(rows.map(({ markupId }) => [markupId, new Set<string>()]));
  const candidates = new Set<string>();
  const pattern =
    rows.length === 1 && /^mk_[0-9a-f]{16}$/.test(rows[0].markupId)
      ? new RegExp(rows[0].markupId)
      : /mk_/;
  const collect = (message: Text & { conversationId: string }) => {
    for (const id of mentionedMarkup(message)) {
      const chats = references.get(id);
      if (!chats) continue;
      chats.add(message.conversationId);
      candidates.add(message.conversationId);
    }
  };

  // Read the queue first so a turn moving into messages cannot fall between reads.
  const Queue = mongoose.models.AgentQueuedTurn;
  if (Queue) {
    const queued = Queue.find({
      ...owner,
      text: pattern,
      status: { $nin: ['dead', 'cancelled'] },
    })
      .read('primary')
      .select('conversationId text')
      .lean<{ conversationId: string; text: string }[]>()
      .cursor();
    for await (const turn of queued) collect(turn);
  }
  const messages = mongoose.models.Message.find({
    ...owner,
    $and: [{ $or: [{ text: pattern }, { 'content.steer': pattern }] }],
  })
    .read('primary')
    .select('conversationId text content.steer')
    .lean<(Text & { conversationId: string })[]>()
    .cursor();
  for await (const message of messages) collect(message);

  const now = new Date();
  const live = candidates.size
    ? await Conversation.find({
        ...owner,
        conversationId: { $in: [...candidates] },
        $and: [{ $or: [{ expiredAt: null }, { expiredAt: { $gt: now } }] }],
      })
        .read('primary')
        .select('conversationId expiredAt')
        .lean<Pick<IConversation, 'conversationId' | 'expiredAt'>[]>()
    : [];
  const ends = new Map(
    live.map((row) => [row.conversationId, row.expiredAt?.getTime() ?? Infinity]),
  );
  const writes = rows.map(({ _id, markupId, chats, checkAt }) => {
    const filter = { _id, checkAt, chats };
    const kept = [...(references.get(markupId) ?? [])].filter((id) => ends.has(id));
    if (!kept.length) return { deleteOne: { filter } };
    const next = kept.reduce(
      (end, id) => Math.min(end, ends.get(id) ?? Infinity),
      now.getTime() + RECHECK_MS,
    );
    const update = { $set: { chats: kept, checkAt: new Date(next) } };
    return { updateOne: { filter, update, timestamps: false } };
  });
  await tenantSafeBulkWrite(Markup, writes, { ordered: false });
}

/** Deletes the drawings that were sent in these chats and in no other. */
export async function dropMarkup(
  mongoose: typeof import('mongoose'),
  user: string,
  conversationIds: string[],
): Promise<void> {
  const Markup: Model<IArtifactMarkup> | undefined = mongoose.models.ArtifactMarkup;
  if (!Markup || !mongoose.isObjectIdOrHexString(user)) {
    return;
  }
  const { modifiedCount } = await Markup.updateMany(
    { user, chats: { $in: conversationIds } },
    { $pull: { chats: { $in: conversationIds } } },
    { timestamps: false },
  );
  if (modifiedCount > 0) {
    /** One that was not sent yet has no chat either, but an end of its own. */
    const empty = await Markup.find({ user, chats: { $size: 0 }, expiresAt: { $exists: false } })
      .read('primary')
      .select('markupId user tenantId chats checkAt')
      .lean<LeanArtifactMarkup[]>();
    const groups = new Map<string | undefined, LeanArtifactMarkup[]>();
    for (const row of empty) {
      const group = groups.get(row.tenantId);
      if (group) group.push(row);
      else groups.set(row.tenantId, [row]);
    }
    await Promise.all([...groups.values()].map((rows) => releaseMarkup(mongoose, rows)));
  }
}

export function createExhibitMarkupMethods(
  mongoose: typeof import('mongoose'),
): ExhibitMarkupMethods {
  async function saveArtifactMarkup(input: SaveArtifactMarkupInput): Promise<string> {
    const Markup: Model<IArtifactMarkup> = mongoose.models.ArtifactMarkup;
    const markupId = `${MARKER}${randomBytes(8).toString('hex')}`;
    const expiresAt = new Date(Date.now() + UNSENT_MS);
    await Markup.create({ ...input, markupId, expiresAt, chats: [] });
    return markupId;
  }

  async function getArtifactMarkup({
    markupId,
    user,
  }: {
    markupId: string;
    user: string;
  }): Promise<LeanArtifactMarkup | null> {
    const Markup: Model<IArtifactMarkup> = mongoose.models.ArtifactMarkup;
    const found = await Markup.findOne({
      ...tenantPartitionFilter('getArtifactMarkup'),
      markupId,
      user,
    }).lean<LeanArtifactMarkup>();
    /** The database removes an ended row with a delay. */
    const now = new Date();
    const hasEnded = [found?.expiresAt, found?.endsAt].some((end) => end && end <= now);
    return hasEnded ? null : found;
  }

  async function listDueArtifactMarkup(limit: number): Promise<LeanArtifactMarkup[]> {
    const Markup: Model<IArtifactMarkup> = mongoose.models.ArtifactMarkup;
    return Markup.find({ checkAt: { $lte: new Date() } })
      .sort({ checkAt: 1 })
      .limit(limit)
      .select('markupId user tenantId chats checkAt')
      .lean<LeanArtifactMarkup[]>();
  }

  /**
   * Chats that end by themselves are removed by the database, which tells nobody. A chat that has
   * been added meanwhile changes `chats`, so neither write below finds the row.
   */
  async function checkArtifactMarkup(
    markup: LeanArtifactMarkup | LeanArtifactMarkup[],
  ): Promise<void> {
    const rows = Array.isArray(markup) ? markup : [markup];
    if (!rows.length) return;
    const { user, tenantId } = rows[0];
    if (rows.some((row) => String(row.user) !== String(user) || row.tenantId !== tenantId)) {
      throw new Error('Drawing check requires a single owner and tenant');
    }
    const Markup: Model<IArtifactMarkup> = mongoose.models.ArtifactMarkup;
    const Conversation: Model<IConversation> = mongoose.models.Conversation;
    const now = Date.now();
    const found = await Conversation.find({
      user: String(user),
      ...tenantRows(tenantId),
      conversationId: { $in: rows.flatMap((row) => row.chats) },
    })
      .read('primary')
      .select('conversationId expiredAt')
      .lean<Pick<IConversation, 'conversationId' | 'expiredAt'>[]>();
    const ends = new Map(
      found.map((row) => [row.conversationId, row.expiredAt?.getTime() ?? Infinity]),
    );
    const missing: LeanArtifactMarkup[] = [];
    const renewals = [];
    for (const row of rows) {
      const { _id, checkAt, chats } = row;
      const last = chats.reduce((latest, id) => Math.max(latest, ends.get(id) ?? 0), 0);
      if (last <= now) {
        missing.push(row);
        continue;
      }
      const next = new Date(Math.min(last, now + RECHECK_MS));
      renewals.push({
        updateOne: {
          filter: { _id, checkAt, chats },
          update: { $set: { checkAt: next } },
          timestamps: false,
        },
      });
    }
    if (renewals.length) await tenantSafeBulkWrite(Markup, renewals, { ordered: false });
    if (missing.length) await releaseMarkup(mongoose, missing);
  }

  return { saveArtifactMarkup, getArtifactMarkup, listDueArtifactMarkup, checkArtifactMarkup };
}
