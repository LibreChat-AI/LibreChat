import { randomBytes } from 'crypto';
import type { Model, QueryFilter } from 'mongoose';
import type { SaveArtifactMarkupInput, LeanArtifactMarkup, IArtifactMarkup } from '~/types/exhibit';
import type { IConversation } from '~/types';
import { tenantPartitionFilter } from '~/models/plugins/tenantIsolation';

const DAY_MS = 86_400_000;
/** For a drawing that was put into the composer and never sent. */
const UNSENT_MS = DAY_MS;
/** How often the chats of a drawing are looked for, unless one of them ends sooner. */
const RECHECK_MS = 30 * DAY_MS;
const MAX_CHATS = 20;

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
  checkArtifactMarkup: (markup: LeanArtifactMarkup) => Promise<void>;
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
      [`chats.${MAX_CHATS - 1}`]: { $exists: false },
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
    await Markup.deleteMany({ user, chats: { $size: 0 }, expiresAt: { $exists: false } });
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
      .select('user chats checkAt')
      .lean<LeanArtifactMarkup[]>();
  }

  /**
   * Chats that end by themselves are removed by the database, which tells nobody. A chat that has
   * been added meanwhile changes `chats`, so neither write below finds the row.
   */
  async function checkArtifactMarkup(markup: LeanArtifactMarkup): Promise<void> {
    const { _id, user, chats, checkAt } = markup;
    const Markup: Model<IArtifactMarkup> = mongoose.models.ArtifactMarkup;
    const Conversation: Model<IConversation> = mongoose.models.Conversation;
    const now = Date.now();
    const found = await Conversation.find({ user: String(user), conversationId: { $in: chats } })
      .select('expiredAt')
      .lean<Pick<IConversation, 'expiredAt'>[]>();
    const ends = found.map(({ expiredAt }) => expiredAt?.getTime() ?? Infinity);
    const last = Math.max(0, ...ends);
    if (last <= now) {
      await Markup.deleteOne({ _id, checkAt, chats });
      return;
    }
    const next = new Date(Math.min(last, now + RECHECK_MS));
    await Markup.updateOne(
      { _id, checkAt, chats },
      { $set: { checkAt: next } },
      { timestamps: false },
    );
  }

  return { saveArtifactMarkup, getArtifactMarkup, listDueArtifactMarkup, checkArtifactMarkup };
}
