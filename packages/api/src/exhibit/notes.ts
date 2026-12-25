import { z } from 'zod';
import { ARTIFACT_NOTE_STEP, PermissionBits } from 'librechat-data-provider';
import type {
  TArtifactNote,
  TArtifactError,
  TArtifactNoteList,
  TKeepArtifactNotes,
} from 'librechat-data-provider';
import type { AllMethods, LeanArtifactNote } from '@librechat/data-schemas';
import type { ArtifactCaller, ArtifactFailed, ArtifactOutcome } from './outcome';
import type { ArtifactOperation, CheckArtifactAccess } from './access';
import type { Parsed } from './input';
import { MAX_BYTES, MAX_MARKS, UNSEEN, side, thousandth } from './marks';
import { assertArtifactAllowed } from './filter';
import { markupSettingsOf } from './markup';

const MAX_NOTE = 500;
const MAX_POINTS = 2_000;
const MAX_SCROLL = 4_095 * ARTIFACT_NOTE_STEP;

const point = z.tuple([thousandth, thousandth]);
/** Strict: a name or a text of the page has no place in what others get to see. */
const about = {
  scroll: z.number().int().min(0).max(MAX_SCROLL).multipleOf(ARTIFACT_NOTE_STEP),
  isInPart: z.literal(true).optional(),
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
        z.discriminatedUnion('type', [
          z.object({ type: z.literal('pin'), points: z.tuple([point]), ...about }).strict(),
          z.object({ type: z.literal('box'), points: z.tuple([point, point]), ...about }).strict(),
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
        ]),
      )
      .min(1)
      .max(MAX_MARKS),
  })
  .strict();

export function parseNotes(body: unknown): Parsed<TKeepArtifactNotes> {
  if (Buffer.byteLength(JSON.stringify(body ?? null)) > MAX_BYTES) {
    return { ok: false, error: { code: 'markup_too_large' } };
  }
  const { success, data } = notesSchema.safeParse(body);
  return success ? { ok: true, value: data } : { ok: false, error: { code: 'invalid_request' } };
}

/** Whose it is, by name only: the list goes to everybody who sees the artifact. */
function toNote(
  { noteId, number, size, type, points, scroll, isInPart, note, user, createdAt }: LeanArtifactNote,
  { reader, names }: { reader: string; names: ReadonlyMap<string, string> },
): TArtifactNote {
  const author = names.get(user.toString());
  return {
    noteId,
    version: number,
    size: [size[0], size[1]],
    type,
    points: points.map(([x, y]) => [x, y]),
    scroll,
    ...(isInPart && { isInPart }),
    ...(note && { note }),
    ...(author && { author }),
    isOwn: user.toString() === reader,
    createdAt: createdAt.toISOString(),
  };
}

export interface ArtifactNotesDeps {
  db: Pick<
    AllMethods,
    | 'getArtifact'
    | 'getUserNames'
    | 'getArtifactVersion'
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
    operation: Extract<ArtifactOperation, 'content' | 'comment'>,
  ) {
    const artifact = await db.getArtifact(id);
    if (!artifact) {
      return fail('not_found');
    }
    const access = await check(user, artifact._id.toString(), operation);
    if (!access.ok) {
      return access;
    }
    const { enabled, keep } = markupSettingsOf(config);
    return enabled && keep
      ? { ok: true as const, artifact, permissions: access.permissions }
      : fail('markup_disabled');
  }

  async function read({ user }: ArtifactCaller, id: string): Promise<TArtifactNoteList> {
    const rows = await db.listArtifactNotes(id);
    const names = await db.getUserNames([...new Set(rows.map((row) => row.user.toString()))]);
    return { notes: rows.map((row) => toNote(row, { reader: user.id, names })) };
  }

  return {
    async list(caller, id) {
      const entered = await enter(caller, id, 'content');
      return entered.ok ? { ok: true, value: await read(caller, id) } : entered;
    },
    async keep(caller, id, number, { size, marks }) {
      const entered = await enter(caller, id, 'comment');
      if (!entered.ok) {
        return entered;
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
        marks,
      });
      if (kept !== 'kept') {
        return fail(kept === 'full' ? 'notes_full' : 'not_found');
      }
      return { ok: true, value: await read(caller, id) };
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
