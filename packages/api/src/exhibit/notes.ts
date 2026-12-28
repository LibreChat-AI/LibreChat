import { z } from 'zod';
import { ARTIFACT_NOTE_DEPTH, ARTIFACT_NOTE_STEP, PermissionBits } from 'librechat-data-provider';
import type {
  TArtifact,
  TArtifactNote,
  TArtifactError,
  TArtifactNoteList,
  TKeepArtifactNotes,
} from 'librechat-data-provider';
import type { AllMethods, LeanArtifact, LeanArtifactNote } from '@librechat/data-schemas';
import type { ArtifactCaller, ArtifactFailed, ArtifactOutcome } from './outcome';
import type { ArtifactOperation, CheckArtifactAccess } from './access';
import type { Parsed } from './input';
import { MAX_BYTES, MAX_MARKS, UNSEEN, side, thousandth } from './marks';
import { assertArtifactAllowed } from './filter';
import { markupSettingsOf } from './markup';
import { toArtifact } from './view';

const MAX_NOTE = 500;
const MAX_POINTS = 2_000;

const point = z.tuple([thousandth, thousandth]);
/** Strict: a name or a text of the page has no place in what others get to see. */
const about = {
  scroll: z.number().int().min(0).max(ARTIFACT_NOTE_DEPTH).multipleOf(ARTIFACT_NOTE_STEP),
  isInPart: z.literal(true).optional(),
  isFixed: z.literal(true).optional(),
  note: z
    .string()
    .max(MAX_NOTE)
    .transform((value) => value.replace(UNSEEN, ' ').trim() || undefined)
    .optional(),
};
const notesSchema = z
  .object({
    size: z.tuple([side, side]),
    marks: z
      .array(
        z
          .discriminatedUnion('type', [
            z.object({ type: z.literal('pin'), points: z.tuple([point]), ...about }).strict(),
            z
              .object({ type: z.literal('box'), points: z.tuple([point, point]), ...about })
              .strict(),
            z
              .object({ type: z.literal('arrow'), points: z.tuple([point, point]), ...about })
              .strict(),
            z
              .object({
                type: z.literal('pen'),
                points: z.array(point).min(2).max(MAX_POINTS),
                ...about,
              })
              .strict(),
          ])
          /** How far the page was scrolled says nothing about what does not scroll with it. */
          .transform((mark) => (mark.isFixed && !mark.isInPart ? { ...mark, scroll: 0 } : mark)),
      )
      .min(1)
      .max(MAX_MARKS),
    isNamed: z.boolean(),
  })
  .strict();

const namesSchema = z.object({ isNamed: z.boolean() }).strict();

export function parseNames(body: unknown): Parsed<{ isNamed: boolean }> {
  const { success, data } = namesSchema.safeParse(body);
  return success ? { ok: true, value: data } : { ok: false, error: { code: 'invalid_request' } };
}

export function parseNotes(body: unknown): Parsed<TKeepArtifactNotes> {
  if (Buffer.byteLength(JSON.stringify(body ?? null)) > MAX_BYTES) {
    return { ok: false, error: { code: 'markup_too_large' } };
  }
  const { success, data } = notesSchema.safeParse(body);
  return success ? { ok: true, value: data } : { ok: false, error: { code: 'invalid_request' } };
}

type Names = { isShown: boolean; of: ReadonlyMap<string, string> };

/**
 * Who wrote it, as far as the artifact shows names now and this author was told so. A number only for
 * who never had a name here: on a named note it would tell whose the others with it are.
 */
function toAuthor(
  { user, isNamed, reader, createdAt }: LeanArtifactNote,
  names: Names,
): Pick<TArtifactNote, 'author' | 'isUnnamed' | 'reader' | 'createdAt'> {
  const time = createdAt.toISOString();
  if (isNamed && names.isShown) {
    const author = names.of.get(user.toString());
    return { ...(author && { author }), createdAt: time };
  }
  return {
    isUnnamed: true,
    ...(!isNamed && reader !== undefined && { reader }),
    /** With the time, somebody could tell who was there. */
    createdAt: time.slice(0, 10),
  };
}

/** Never with an id of the author: the list goes to everybody who sees the artifact. */
function toNote(row: LeanArtifactNote, viewer: string, names: Names): TArtifactNote {
  const { noteId, number, size, type, points, scroll, isInPart, isFixed, note, user } = row;
  return {
    noteId,
    version: number,
    size: [size[0], size[1]],
    type,
    points: points.map(([x, y]) => [x, y]),
    scroll,
    ...(isInPart && { isInPart }),
    ...(isFixed && { isFixed }),
    ...(note && { note }),
    isOwn: user.toString() === viewer,
    ...toAuthor(row, names),
  };
}

export interface ArtifactNotesDeps {
  db: Pick<
    AllMethods,
    | 'getArtifact'
    | 'getUserNames'
    | 'getArtifactVersion'
    | 'nameArtifactNotes'
    | 'keepArtifactNotes'
    | 'listArtifactNotes'
    | 'deleteArtifactNote'
  >;
  check: CheckArtifactAccess;
}

/** The notes that people keep on an artifact, for everybody who has a grant on it. */
export interface ArtifactNotes {
  list: (caller: ArtifactCaller, id: string) => Promise<ArtifactOutcome<TArtifactNoteList>>;
  /** Resolves with all notes on the artifact, the new ones at the end. */
  keep: (
    caller: ArtifactCaller,
    id: string,
    number: number,
    input: TKeepArtifactNotes,
  ) => Promise<ArtifactOutcome<TArtifactNoteList>>;
  /** Whether notes show who wrote them, for whoever may share the artifact to decide. */
  name: (
    caller: ArtifactCaller,
    id: string,
    isNamed: boolean,
  ) => Promise<ArtifactOutcome<TArtifact>>;
  /** One's own, and for whoever may edit the artifact any. */
  remove: (caller: ArtifactCaller, id: string, noteId: string) => Promise<ArtifactOutcome<null>>;
}

const fail = (code: TArtifactError['error']['code']): ArtifactFailed => ({
  ok: false,
  error: { code },
});

export function createArtifactNotes({ db, check }: ArtifactNotesDeps): ArtifactNotes {
  /** What is off is only said to who may know of the artifact. */
  async function enter(
    { user, config }: ArtifactCaller,
    id: string,
    operation: Extract<ArtifactOperation, 'content' | 'comment' | 'share'>,
  ) {
    const artifact = await db.getArtifact(id);
    if (!artifact) {
      return fail('not_found');
    }
    const access = await check(user, artifact._id.toString(), operation);
    if (!access.ok) {
      return access;
    }
    const { enabled, keep, maxNotes, maxNotesPerPerson } = markupSettingsOf(config);
    const limits = { all: maxNotes, each: maxNotesPerPerson };
    return enabled && keep
      ? { ok: true as const, artifact, limits, permissions: access.permissions }
      : fail('markup_disabled');
  }

  async function read(
    { user }: ArtifactCaller,
    { artifactId, hidesNames }: LeanArtifact,
  ): Promise<TArtifactNoteList> {
    const isShown = !hidesNames;
    const rows = await db.listArtifactNotes(artifactId);
    const named = isShown ? rows.filter(({ isNamed }) => isNamed) : [];
    const of = await db.getUserNames([...new Set(named.map((row) => row.user.toString()))]);
    return { notes: rows.map((row) => toNote(row, user.id, { isShown, of })) };
  }

  return {
    async list(caller, id) {
      const entered = await enter(caller, id, 'content');
      return entered.ok ? { ok: true, value: await read(caller, entered.artifact) } : entered;
    },
    async name(caller, id, isNamed) {
      const entered = await enter(caller, id, 'share');
      if (!entered.ok) {
        return entered;
      }
      const artifact = await db.nameArtifactNotes(id, isNamed);
      return artifact
        ? { ok: true, value: toArtifact(artifact, entered.permissions) }
        : fail('not_found');
    },
    async keep(caller, id, number, { size, marks, isNamed }) {
      const entered = await enter(caller, id, 'comment');
      if (!entered.ok) {
        return entered;
      }
      /** Nobody's notes are kept in another way than they were told. */
      if (isNamed === Boolean(entered.artifact.hidesNames)) {
        return fail('names_changed');
      }
      if (!(await db.getArtifactVersion(entered.artifact, number))) {
        return fail('version_not_found');
      }
      assertArtifactAllowed(caller.config.filters, { texts: marks.map(({ note }) => note) });
      const kept = await db.keepArtifactNotes({
        artifactId: id,
        number,
        user: caller.user.id,
        size,
        isNamed,
        marks,
        limits: entered.limits,
      });
      if (kept !== 'kept') {
        return fail(kept === 'full' ? 'notes_full' : 'not_found');
      }
      return { ok: true, value: await read(caller, entered.artifact) };
    },
    async remove(caller, id, noteId) {
      const entered = await enter(caller, id, 'content');
      if (!entered.ok) {
        return entered;
      }
      const isEditor = (entered.permissions & PermissionBits.EDIT) !== 0;
      const user = isEditor ? undefined : caller.user.id;
      const isDeleted = await db.deleteArtifactNote({ artifactId: id, noteId, user });
      return isDeleted ? { ok: true, value: null } : fail('note_not_found');
    },
  };
}
