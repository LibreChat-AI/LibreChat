import { randomBytes } from 'crypto';
import type { Model } from 'mongoose';
import type {
  IArtifact,
  IArtifactNote,
  LeanArtifactNote,
  KeepArtifactNotesInput,
} from '~/types/exhibit';
import { tenantPartitionFilter } from '~/models/plugins/tenantIsolation';

/** On one artifact. Two people at the same moment can go over it a little. */
const MAX_NOTES = 500;
const MAX_NOTES_EACH = 100;

export interface ExhibitNoteMethods {
  /** Keeps all of them or none. The caller has checked the access. */
  keepArtifactNotes: (input: KeepArtifactNotesInput) => Promise<'kept' | 'full' | 'gone'>;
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

  async function keepArtifactNotes({
    marks,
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
    if (all + marks.length > MAX_NOTES || own + marks.length > MAX_NOTES_EACH) {
      return 'full';
    }
    const notes = marks.map((mark) => ({
      ...mark,
      ...about,
      noteId: `nt_${randomBytes(8).toString('hex')}`,
    }));
    await Note.insertMany(notes);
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

  return { keepArtifactNotes, listArtifactNotes, deleteArtifactNote };
}
