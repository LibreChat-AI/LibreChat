import type { Model } from 'mongoose';
import type {
  IClipProject,
  ClipProjectPatch,
  ClipProjectRecord,
  ClipProjectCreateData,
  ClipProjectSaveResult,
  ClipProjectPartUpdate,
  ClipProjectCreateResult,
} from '~/types';
import { CLIP_PROJECT_MAX_PER_USER, CLIP_PROJECT_TTL_DAYS } from '~/types';
import { isValidObjectIdString } from '~/utils/objectId';

export interface ClipProjectMethods {
  /** The user's live projects, newest first, without storyboards. */
  listClipProjects: (userId: string, now?: Date) => Promise<ClipProjectRecord[]>;
  /** How many live projects the user has. */
  countClipProjects: (userId: string, now?: Date) => Promise<number>;
  /** Creates a project unless the user already has the most allowed. */
  createClipProject: (
    userId: string,
    data: ClipProjectCreateData,
    now?: Date,
  ) => Promise<ClipProjectCreateResult>;
  /** The project when it is live and belongs to `userId`; null otherwise, so ids cannot be probed. */
  findClipProjectForUser: (
    id: string,
    userId: string,
    now?: Date,
  ) => Promise<ClipProjectRecord | null>;
  /**
   * Saves a change made from `version`. A project saved since then answers `conflict` with the
   * stored one; a project that is not the user's (or expired) answers `not_found`.
   */
  saveClipProject: (
    id: string,
    userId: string,
    version: number,
    patch: ClipProjectPatch,
    now?: Date,
  ) => Promise<ClipProjectSaveResult>;
  /** Records a draft or a render on one part. The version stays, so an open editor can still save. */
  updateClipProjectPart: (
    id: string,
    userId: string,
    index: number,
    update: ClipProjectPartUpdate,
    continuity?: string,
    now?: Date,
  ) => Promise<ClipProjectRecord | null>;
  /** Removes the user's project; false when it is not theirs. */
  deleteClipProject: (id: string, userId: string) => Promise<boolean>;
}

const expiryFrom = (now: Date): Date =>
  new Date(now.getTime() + CLIP_PROJECT_TTL_DAYS * 24 * 60 * 60 * 1000);

function toRecord(doc: unknown): ClipProjectRecord {
  const raw = doc as Record<string, unknown> & { _id: { toString(): string } };
  const { _id, user, __v: _v, tenantId: _tenant, ...rest } = raw;
  return {
    ...(rest as Omit<ClipProjectRecord, 'id' | 'user'>),
    id: _id.toString(),
    user: String(user),
  };
}

export function createClipProjectMethods(mongoose: typeof import('mongoose')): ClipProjectMethods {
  const projects = (): Model<IClipProject> => mongoose.models.ClipProject as Model<IClipProject>;
  const live = (id: string, userId: string, now: Date) => ({
    _id: id,
    user: userId,
    expiresAt: { $gt: now },
  });

  async function countClipProjects(userId: string, now: Date = new Date()): Promise<number> {
    if (!isValidObjectIdString(userId)) {
      return 0;
    }
    return projects().countDocuments({ user: userId, expiresAt: { $gt: now } });
  }

  async function listClipProjects(
    userId: string,
    now: Date = new Date(),
  ): Promise<ClipProjectRecord[]> {
    if (!isValidObjectIdString(userId)) {
      return [];
    }
    const docs = await projects()
      .find({ user: userId, expiresAt: { $gt: now } }, { 'parts.storyboard': 0 })
      .sort({ updatedAt: -1 })
      .limit(CLIP_PROJECT_MAX_PER_USER)
      .lean();
    return docs.map(toRecord);
  }

  async function createClipProject(
    userId: string,
    data: ClipProjectCreateData,
    now: Date = new Date(),
  ): Promise<ClipProjectCreateResult> {
    if (!isValidObjectIdString(userId)) {
      return { ok: false, reason: 'limit' };
    }
    if ((await countClipProjects(userId, now)) >= CLIP_PROJECT_MAX_PER_USER) {
      return { ok: false, reason: 'limit' };
    }
    const doc = await projects().create({
      ...data,
      user: userId,
      version: 1,
      expiresAt: expiryFrom(now),
    });
    /** Two requests can pass the check together: the one that finds itself over the limit backs out */
    if ((await countClipProjects(userId, now)) > CLIP_PROJECT_MAX_PER_USER) {
      await projects().deleteOne({ _id: doc._id, user: userId });
      return { ok: false, reason: 'limit' };
    }
    return { ok: true, project: toRecord(doc.toObject()) };
  }

  async function findClipProjectForUser(
    id: string,
    userId: string,
    now: Date = new Date(),
  ): Promise<ClipProjectRecord | null> {
    if (!isValidObjectIdString(id) || !isValidObjectIdString(userId)) {
      return null;
    }
    const doc = await projects()
      .findOne(live(id, userId, now))
      .lean();
    return doc ? toRecord(doc) : null;
  }

  async function saveClipProject(
    id: string,
    userId: string,
    version: number,
    patch: ClipProjectPatch,
    now: Date = new Date(),
  ): Promise<ClipProjectSaveResult> {
    if (!isValidObjectIdString(id) || !isValidObjectIdString(userId)) {
      return { ok: false, reason: 'not_found' };
    }
    const set: Record<string, unknown> = { expiresAt: expiryFrom(now) };
    if (patch.title !== undefined) {
      set.title = patch.title;
    }
    if (patch.source !== undefined) {
      set.source = patch.source;
    }
    if (patch.settings !== undefined) {
      set.settings = patch.settings;
    }
    const partFilter: Record<string, unknown> = {};
    const options: { new: true; arrayFilters?: Record<string, unknown>[] } = { new: true };
    if (patch.part) {
      set['parts.$[part].storyboard'] = patch.part.storyboard;
      if (patch.part.title !== undefined) {
        set['parts.$[part].title'] = patch.part.title;
      }
      options.arrayFilters = [{ 'part.index': patch.part.index }];
      partFilter['parts.index'] = patch.part.index;
    }
    const updated = await projects()
      .findOneAndUpdate(
        { ...live(id, userId, now), version, ...partFilter },
        { $set: set, $inc: { version: 1 } },
        options,
      )
      .lean();
    if (updated) {
      if (patch.part) {
        /** A part that had no storyboard now has one; render state is never touched here */
        await projects().updateOne(
          { _id: id, user: userId },
          { $set: { 'parts.$[part].status': 'drafted' } },
          { arrayFilters: [{ 'part.index': patch.part.index, 'part.status': 'empty' }] },
        );
        const fresh = await findClipProjectForUser(id, userId, now);
        return { ok: true, project: fresh ?? toRecord(updated) };
      }
      return { ok: true, project: toRecord(updated) };
    }
    const current = await findClipProjectForUser(id, userId, now);
    /** Same version yet nothing changed: the part to save into does not exist */
    if (!current || current.version === version) {
      return { ok: false, reason: 'not_found' };
    }
    return { ok: false, reason: 'conflict', project: current };
  }

  async function updateClipProjectPart(
    id: string,
    userId: string,
    index: number,
    update: ClipProjectPartUpdate,
    continuity?: string,
    now: Date = new Date(),
  ): Promise<ClipProjectRecord | null> {
    if (!isValidObjectIdString(id) || !isValidObjectIdString(userId)) {
      return null;
    }
    const set: Record<string, unknown> = { expiresAt: expiryFrom(now) };
    for (const [key, value] of Object.entries(update)) {
      if (value !== undefined) {
        set[`parts.$[part].${key}`] = value;
      }
    }
    if (continuity !== undefined) {
      set.continuity = continuity;
    }
    const updated = await projects()
      .findOneAndUpdate(
        { ...live(id, userId, now), 'parts.index': index },
        { $set: set },
        { new: true, arrayFilters: [{ 'part.index': index }] },
      )
      .lean();
    return updated ? toRecord(updated) : null;
  }

  async function deleteClipProject(id: string, userId: string): Promise<boolean> {
    if (!isValidObjectIdString(id) || !isValidObjectIdString(userId)) {
      return false;
    }
    const result = await projects().deleteOne({ _id: id, user: userId });
    return result.deletedCount > 0;
  }

  return {
    listClipProjects,
    countClipProjects,
    createClipProject,
    findClipProjectForUser,
    saveClipProject,
    updateClipProjectPart,
    deleteClipProject,
  };
}
