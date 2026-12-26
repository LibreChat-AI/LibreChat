import { randomBytes } from 'crypto';
import type { Model } from 'mongoose';
import type {
  IArtifact,
  LeanArtifact,
  IArtifactNote,
  LeanArtifactNote,
  KeepArtifactNotesInput,
} from '~/types/exhibit';
import { tenantPartitionFilter } from '~/models/plugins/tenantIsolation';
import { visibleArtifact } from './read';

export interface ExhibitNoteMethods {
  /** Keeps all of them or none. The caller has checked the access. */
  keepArtifactNotes: (input: KeepArtifactNotesInput) => Promise<'kept' | 'full' | 'gone'>;
  /** Null if the artifact is deleted. Changes no note, and is no edit of the artifact. */
  nameArtifactNotes: (artifactId: string, isNamed: boolean) => Promise<LeanArtifact | null>;
  /** Of all versions, in the order they were kept. */
  listArtifactNotes: (artifactId: string) => Promise<LeanArtifactNote[]>;
  /** With `user`, only one of that person. False if there is none. */
  deleteArtifactNote: (key: {
    artifactId: string;
    noteId: string;
    user?: string;
  }) => Promise<boolean>;
}

export function createExhibitNoteMethods(mongoose: typeof import('mongoose')): ExhibitNoteMethods {
  /** Names the partition, as a query without a tenant would find the rows of all tenants. */
  const keyOf = (artifactId: string, operation: string) => ({
    ...tenantPartitionFilter(operation),
    artifactId,
  });

  /** The number on the notes of a person here, if there are any without a name. */
  async function numberOf(artifactId: string, user: string): Promise<number | undefined> {
    const Note: Model<IArtifactNote> = mongoose.models.ArtifactNote;
    const key = keyOf(artifactId, 'numberOfArtifactReader');
    const lowest = await Note.findOne({ ...key, user, reader: { $exists: true } })
      .sort({ reader: 1 })
      .select('reader')
      .lean<Pick<IArtifactNote, 'reader'>>();
    return lowest?.reader;
  }

  /**
   * The number that stands for a person here: the one on their notes, or else the next. Somebody who
   * deletes all of theirs gets a new one, as nothing else says which one they had.
   */
  async function readerOf(artifactId: string, user: string): Promise<number | undefined> {
    const Artifact: Model<IArtifact> = mongoose.models.Artifact;
    const own = await numberOf(artifactId, user);
    if (own !== undefined) {
      return own;
    }
    const artifact = await Artifact.findOneAndUpdate(
      { ...visibleArtifact, ...keyOf(artifactId, 'readerOfArtifactNotes') },
      { $inc: { readerCount: 1 } },
      { returnDocument: 'after', timestamps: false },
    ).lean<LeanArtifact>();
    return artifact?.readerCount;
  }

  /**
   * Two first notes of one person at the same moment have got a number each. Whichever is stored last
   * finds the other here, so that the lower number stays for all of theirs.
   */
  async function joinReaders(artifactId: string, user: string): Promise<void> {
    const Note: Model<IArtifactNote> = mongoose.models.ArtifactNote;
    const lowest = await numberOf(artifactId, user);
    if (lowest === undefined) {
      return;
    }
    const key = keyOf(artifactId, 'joinArtifactReaders');
    await Note.updateMany({ ...key, user, reader: { $gt: lowest } }, { $set: { reader: lowest } });
  }

  async function nameArtifactNotes(
    artifactId: string,
    isNamed: boolean,
  ): Promise<LeanArtifact | null> {
    const Artifact: Model<IArtifact> = mongoose.models.Artifact;
    return Artifact.findOneAndUpdate(
      { ...visibleArtifact, ...keyOf(artifactId, 'nameArtifactNotes') },
      isNamed ? { $unset: { hidesNames: 1 } } : { $set: { hidesNames: true } },
      { returnDocument: 'after', timestamps: false },
    ).lean<LeanArtifact>();
  }

  async function keepArtifactNotes({
    marks,
    limits,
    ...about
  }: KeepArtifactNotesInput): Promise<'kept' | 'full' | 'gone'> {
    const Artifact: Model<IArtifact> = mongoose.models.Artifact;
    const Note: Model<IArtifactNote> = mongoose.models.ArtifactNote;
    const { artifactId, user } = about;
    const key = keyOf(artifactId, 'keepArtifactNotes');
    const [all, own] = await Promise.all([
      Note.countDocuments(key),
      Note.countDocuments({ ...key, user }),
    ]);
    if (all + marks.length > limits.all || own + marks.length > limits.each) {
      return 'full';
    }
    const reader = about.isNamed ? undefined : await readerOf(artifactId, user);
    if (!about.isNamed && reader === undefined) {
      return 'gone';
    }
    const notes = marks.map((mark) => ({
      ...mark,
      ...about,
      ...(reader !== undefined && { reader }),
      noteId: `nt_${randomBytes(8).toString('hex')}`,
    }));
    await Note.insertMany(notes);
    if (reader !== undefined) {
      await joinReaders(artifactId, user);
    }
    /** After the notes, so that `settle` never clears the time of ones it has not seen. */
    const { matchedCount } = await Artifact.updateOne(
      { ...key, deletingAt: { $exists: false } },
      { $set: { notedAt: new Date() } },
      { timestamps: false },
    );
    if (matchedCount === 1) {
      return 'kept';
    }
    /** Deleted since the caller looked, maybe with the notes it had then. */
    await Note.deleteMany({ ...key, noteId: { $in: notes.map(({ noteId }) => noteId) } });
    return 'gone';
  }

  /** Says on the artifact that the last note is gone. One that was kept meanwhile has another time. */
  async function settle(artifactId: string): Promise<void> {
    const Artifact: Model<IArtifact> = mongoose.models.Artifact;
    const Note: Model<IArtifactNote> = mongoose.models.ArtifactNote;
    const key = keyOf(artifactId, 'settleArtifactNotes');
    const artifact = await Artifact.findOne(key).select('notedAt').lean<IArtifact>();
    if (!artifact?.notedAt || (await Note.exists(key))) {
      return;
    }
    await Artifact.updateOne(
      { ...key, notedAt: artifact.notedAt },
      { $unset: { notedAt: 1 } },
      { timestamps: false },
    );
  }

  async function listArtifactNotes(artifactId: string): Promise<LeanArtifactNote[]> {
    const Note: Model<IArtifactNote> = mongoose.models.ArtifactNote;
    const notes = await Note.find(keyOf(artifactId, 'listArtifactNotes'))
      .sort({ _id: 1 })
      .lean<LeanArtifactNote[]>();
    if (notes.length === 0) {
      /** An account that was deleted takes its notes along and does not say so on each artifact. */
      await settle(artifactId);
    }
    return notes;
  }

  async function deleteArtifactNote({
    artifactId,
    noteId,
    user,
  }: {
    artifactId: string;
    noteId: string;
    user?: string;
  }): Promise<boolean> {
    const Note: Model<IArtifactNote> = mongoose.models.ArtifactNote;
    const { deletedCount } = await Note.deleteOne({
      ...keyOf(artifactId, 'deleteArtifactNote'),
      noteId,
      ...(user !== undefined && { user }),
    });
    if (deletedCount === 0) {
      return false;
    }
    await settle(artifactId);
    return true;
  }

  return { nameArtifactNotes, keepArtifactNotes, listArtifactNotes, deleteArtifactNote };
}
