import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { ArtifactNoteMark, IArtifact, IArtifactNote } from '~/types/exhibit';
import { runAsSystem, tenantStorage } from '~/config/tenantContext';
import { createMethods } from '~/methods';
import { createModels } from '~/models';
import logger from '~/config/winston';

const me = new mongoose.Types.ObjectId().toString();
const other = new mongoose.Types.ObjectId().toString();
const mark: ArtifactNoteMark = {
  type: 'pin',
  points: [[500, 250]],
  scroll: 96,
  note: 'Bigger',
};

let server: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;
let Artifact: mongoose.Model<IArtifact>;
let Note: mongoose.Model<IArtifactNote>;

beforeAll(async () => {
  logger.silent = true;
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  ({ Artifact, ArtifactNote: Note } = createModels(mongoose));
  methods = createMethods(mongoose);
  await Promise.all([Artifact.init(), Note.init()]);
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

afterEach(async () => {
  jest.restoreAllMocks();
  await Promise.all([Artifact, Note].map((model) => model.collection.deleteMany({})));
});

async function publish(): Promise<string> {
  const artifactId = `artifact_${randomUUID()}`;
  await Artifact.create({
    artifactId,
    author: other,
    title: 'Sales',
    kind: 'html',
    currentVersion: 1,
  });
  return artifactId;
}
const limits = { all: 500, each: 100 };
const about = { number: 2, size: [800, 600], limits };
const keep = (artifactId: string, user = me, marks = [mark], isNamed = true) =>
  methods.keepArtifactNotes({ ...about, artifactId, user, isNamed, marks });
const notedAt = async (artifactId: string) =>
  (await Artifact.findOne({ artifactId }).lean<IArtifact>())?.notedAt;

it('keeps notes in their order, and says on the artifact that there are some', async () => {
  const id = await publish();
  const before = await Artifact.findOne({ artifactId: id }).lean<IArtifact>();
  expect(await keep(id, me, [mark, { ...mark, note: 'Red' }])).toBe('kept');
  expect(await keep(id, other, [{ ...mark, note: 'Blue' }])).toBe('kept');
  const notes = await methods.listArtifactNotes(id);
  expect(notes.map(({ note }) => note)).toEqual(['Bigger', 'Red', 'Blue']);
  expect(notes[0]).toMatchObject({ number: 2, size: [800, 600], ...mark });
  const after = await Artifact.findOne({ artifactId: id }).lean<IArtifact>();
  expect(after?.notedAt).toEqual(expect.any(Date));
  /** Nobody has changed the artifact, so it stays where it is in the library. */
  expect(after?.updatedAt).toEqual(before?.updatedAt);
  expect(after?.revision).toBe(before?.revision);
});

it('says so no longer once the last one is deleted', async () => {
  const id = await publish();
  await keep(id, me, [mark, mark]);
  const [first, second] = await methods.listArtifactNotes(id);
  expect(await methods.deleteArtifactNote({ artifactId: id, noteId: first.noteId })).toBe(true);
  expect(await notedAt(id)).toBeDefined();
  expect(await methods.deleteArtifactNote({ artifactId: id, noteId: second.noteId })).toBe(true);
  expect(await notedAt(id)).toBeUndefined();
});

it('leaves the time of a note that is kept while the last one is deleted', async () => {
  const id = await publish();
  await keep(id);
  const [last] = await methods.listArtifactNotes(id);
  const exists = Note.exists.bind(Note);
  jest.spyOn(Note, 'exists').mockImplementationOnce((filter) => {
    const none = exists(filter);
    return Object.assign(none, {
      then: (done: (found: null) => void) =>
        exists(filter)
          .then(() => new Promise((resolve) => setTimeout(resolve, 5)))
          .then(() => keep(id, other))
          .then(() => done(null)),
    });
  });
  await methods.deleteArtifactNote({ artifactId: id, noteId: last.noteId });
  expect(await notedAt(id)).toBeDefined();
  expect(await methods.listArtifactNotes(id)).toHaveLength(1);
});

it('deletes a note only on its own artifact, and with a user only one of theirs', async () => {
  const [id, another] = [await publish(), await publish()];
  await keep(id);
  const [{ noteId }] = await methods.listArtifactNotes(id);
  const attempts = [
    { artifactId: another, noteId },
    { artifactId: id, noteId, user: other },
    { artifactId: id, noteId: 'nt_0000000000000000' },
  ];
  for (const key of attempts) {
    expect(await methods.deleteArtifactNote(key)).toBe(false);
  }
  expect(await methods.deleteArtifactNote({ artifactId: id, noteId, user: me })).toBe(true);
});

it('keeps none of them where there would be too many', async () => {
  const [id, another] = [await publish(), await publish()];
  const many = Array.from({ length: 100 }, () => mark);
  expect(await keep(id, me, many)).toBe('kept');
  expect(await keep(id)).toBe('full');
  expect(await keep(another)).toBe('kept');
  for (let i = 0; i < 4; i++) {
    expect(await keep(id, new mongoose.Types.ObjectId().toString(), many)).toBe('kept');
  }
  expect(await keep(id, other)).toBe('full');
  expect(await methods.listArtifactNotes(id)).toHaveLength(500);
});

it('gives a person one number on an artifact, and only where the name is not shown', async () => {
  const [id, second] = [await publish(), await publish()];
  await keep(id);
  await keep(id, other, [mark, mark], false);
  await keep(id, me, [mark], false);
  await keep(id, other, [mark], false);
  await keep(second, me, [mark], false);
  const readers = async (artifactId: string) =>
    (await methods.listArtifactNotes(artifactId)).map(({ isNamed, reader }) => [isNamed, reader]);
  expect(await readers(id)).toEqual([
    [true, undefined],
    [false, 1],
    [false, 1],
    [false, 2],
    [false, 1],
  ]);
  expect(await readers(second)).toEqual([[false, 1]]);
});

it('takes as many as the caller allows', async () => {
  const id = await publish();
  const input = { ...about, artifactId: id, isNamed: true, marks: [mark, mark] };
  const few = (user: string) =>
    methods.keepArtifactNotes({ ...input, user, limits: { all: 3, each: 2 } });
  expect([await few(me), await few(me), await few(other)]).toEqual(['kept', 'full', 'full']);
  expect(await methods.listArtifactNotes(id)).toHaveLength(2);
});

it('gives a person one number who keeps the first notes from many tabs at once', async () => {
  const id = await publish();
  await keep(id, other, [mark], false);
  await Promise.all(Array.from({ length: 8 }, () => keep(id, me, [mark], false)));
  const notes = await methods.listArtifactNotes(id);
  const readersOf = (user: string) =>
    new Set(notes.filter((note) => String(note.user) === user).map(({ reader }) => reader));
  expect([notes.length, readersOf(me).size, readersOf(other).size]).toEqual([9, 1, 1]);
  expect(readersOf(me)).not.toEqual(readersOf(other));
});

it('gives nobody the number of somebody whose notes are gone', async () => {
  const id = await publish();
  await keep(id, other, [mark], false);
  await Note.deleteMany({ artifactId: id });
  await keep(id, me, [mark], false);
  expect((await methods.listArtifactNotes(id))[0].reader).toBe(2);
});

it('turns names off and on without changing a note, and without an edit', async () => {
  const id = await publish();
  await keep(id);
  const before = await Artifact.findOne({ artifactId: id }).lean<IArtifact>();
  const notes = await methods.listArtifactNotes(id);
  expect((await methods.nameArtifactNotes(id, false))?.hidesNames).toBe(true);
  const after = await methods.nameArtifactNotes(id, true);
  expect(after).not.toHaveProperty('hidesNames');
  expect([after?.revision, after?.updatedAt]).toEqual([before?.revision, before?.updatedAt]);
  expect(await methods.listArtifactNotes(id)).toEqual(notes);
  await Artifact.updateOne({ artifactId: id }, { deletingAt: new Date() });
  expect(await methods.nameArtifactNotes(id, false)).toBeNull();
});

it('keeps nothing on an artifact that is deleted meanwhile', async () => {
  const id = await publish();
  await Artifact.updateOne({ artifactId: id }, { $set: { deletingAt: new Date() } });
  expect(await keep(id)).toBe('gone');
  expect(await Note.countDocuments({})).toBe(0);
});

it('goes with the artifact, and with the account of its author', async () => {
  const [id, another] = [await publish(), await publish()];
  await keep(id);
  await keep(another);
  await keep(another, other);
  const deleted = await methods.tombstoneArtifact(id);
  await methods.purgeArtifact(deleted!);
  expect(await methods.listArtifactNotes(id)).toEqual([]);
  await methods.deleteUserArtifacts(me);
  const left = await methods.listArtifactNotes(another);
  expect(left.map(({ user }) => String(user))).toEqual([other]);
  /** Once those of everybody are gone, the next who looks corrects what the artifact says. */
  await methods.deleteUserArtifacts(other);
  expect(await methods.listArtifactNotes(another)).toEqual([]);
  expect(await notedAt(another)).toBeUndefined();
});

it('keeps tenants apart', async () => {
  const id = `artifact_${randomUUID()}`;
  const inTenant = <T>(tenantId: string, run: () => Promise<T>) =>
    tenantStorage.run({ tenantId }, run);
  for (const tenant of ['a', 'b']) {
    await inTenant(tenant, () =>
      Artifact.create({ artifactId: id, author: other, title: tenant, kind: 'html' }),
    );
  }
  await inTenant('a', () => keep(id));
  expect(await inTenant('a', () => methods.listArtifactNotes(id))).toHaveLength(1);
  expect(await inTenant('b', () => methods.listArtifactNotes(id))).toEqual([]);
  const [{ noteId }] = await inTenant('a', () => methods.listArtifactNotes(id));
  expect(await inTenant('b', () => methods.deleteArtifactNote({ artifactId: id, noteId }))).toBe(
    false,
  );
  const rows = await runAsSystem(() => Note.find({}).lean<IArtifactNote[]>());
  expect(rows.map(({ tenantId }) => tenantId)).toEqual(['a']);
});
