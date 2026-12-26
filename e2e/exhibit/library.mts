import express from 'express';
import type { Router } from 'express';
import type {
  TArtifact,
  TArtifactNote,
  TKeepArtifactNotes,
  TArtifactVersion,
  TArtifactVersionSummary,
} from '../../packages/data-provider/src/types/exhibits.ts';
import type { Fixture } from './versions.mts';
import { createLiveRoutes } from './live.mts';
import { fixtures } from './versions.mts';

const VIEW = 1;
const EDIT = 2;
/** Versions answered at a time, few enough for the list to have more than one page. */
const PAGE = 3;
const DAY_MS = 86_400_000;

interface Shelf {
  permissions: number;
  /** Version 1 first. `null` is one that is no longer kept. */
  versions: ({ label?: string; files: Fixture['files'] } | null)[];
  /** What is shown, if not the report. */
  fixture?: Fixture;
  /** Someone else always publishes first. */
  contested?: true;
}

export interface Library {
  /** The part of LibreChat's artifact routes that the panel uses. */
  router: Router;
  find: (id: string, number: number) => Fixture | undefined;
  /** The calls of a live version, as it declares them. */
  callsOf: (fixture: Fixture) => object;
}

/** One of each thing that can go wrong in a page that loads. */
const faulty = `<!doctype html><link rel="stylesheet" href="style.css">
<h1>Stock list</h1>
<p>Counted on <span id="date">…</span></p>
<img src="photo.png" alt="The store">
<script src="stock.js"></script>
<script>
fetch('https://api.example.com/stock').catch(() => {});
fetch('stock.json').then((answer) => answer.json()).catch(() => {});
</script>`;

const { files: current, ...dashboard } = fixtures.dashboard;
const edition = (name: string, label?: string) => ({
  label,
  files: {
    ...current,
    'index.html': current['index.html'].replace('Garden shop, first half</h1>', `${name}</h1>`),
  },
});

/** Artifacts with several versions, kept in memory. A restored version is gone after a restart. */
export function createLibrary(
  sign: (id: string, version: number) => { url: string; expiresAt: number },
  /** Each also gets a place here, as `shelved-<name>`. */
  versions: Record<string, Fixture>,
): Library {
  const editions = () => [
    null,
    edition('Garden shop, first draft'),
    edition('Garden shop, with a chart', 'Sent to Ana'),
    edition('Garden shop, new numbers'),
    edition('Garden shop, shorter'),
    edition('Garden shop, first half'),
  ];
  const shelves: Record<string, Shelf> = {
    garden: { permissions: VIEW | EDIT, versions: editions() },
    visitor: { permissions: VIEW, versions: editions() },
    assorted: {
      permissions: VIEW,
      versions: [
        {
          files: {
            ...current,
            'photo.png': '\u0000 not text',
            'visits.csv': 'month,visits\n'.repeat(100_000),
          },
        },
      ],
    },
    contested: { permissions: VIEW | EDIT, versions: editions(), contested: true },
    ...Object.fromEntries(
      Object.entries({
        ...versions,
        faulty: {
          title: 'Stock list',
          kind: 'html',
          entry: 'index.html',
          files: {
            'index.html': faulty,
            'style.css': current['style.css'],
            'stock.js':
              "document.getElementById('date').textContent = new Date().toDateString();\nconst rows = { items: [] };\nrows.map((row) => row.name);\n",
          },
        } satisfies Fixture,
      }).map(([id, fixture]): [string, Shelf] => [
        `shelved-${id}`,
        { permissions: VIEW | EDIT, versions: [{ files: fixture.files }], fixture },
      ]),
    ),
  };

  /** The last report on each version, as the server would keep it for this person. */
  const reports = new Map<string, unknown>();
  /** What was sent of each drawing. */
  const markups: unknown[] = [];
  /** What was kept on each artifact. Everybody but the person `ana` reads it as hers. */
  const kept = new Map<string, TArtifactNote[]>();

  const artifactOf = (id: string, { permissions, versions, fixture }: Shelf): TArtifact => ({
    _id: id,
    permissions,
    revision: 1,
    author: 'ana',
    artifactId: id,
    kind: fixture?.kind ?? 'html',
    title: fixture?.title ?? 'Garden shop report',
    currentVersion: versions.length,
    ...(kept.get(id)?.length && { isNoted: true }),
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  });
  const summaryOf = ({ versions, fixture }: Shelf, number: number): TArtifactVersionSummary => ({
    number,
    entry: fixture?.entry ?? dashboard.entry,
    totalSize: 4_096,
    fileCount: Object.keys(current).length,
    label: versions[number - 1]?.label,
    createdBy: { user: 'ana' },
    createdAt: new Date(Date.UTC(2026, 11, 1, 9) + number * DAY_MS).toISOString(),
  });

  const live = createLiveRoutes((id) =>
    Object.hasOwn(shelves, id) ? shelves[id].fixture?.live?.calls : undefined,
  );
  const callsOf = (fixture: Fixture | undefined) =>
    fixture?.live?.calls ? live.declared(fixture.live.calls) : { calls: {} };
  const versionOf = (shelf: Shelf, number: number): TArtifactVersion => ({
    ...summaryOf(shelf, number),
    files: Object.entries(shelf.versions[number - 1]?.files ?? {}).map(([path, content]) => ({
      path,
      sha256: '',
      size: Buffer.byteLength(content),
    })),
    ...(shelf.fixture?.live && { live: callsOf(shelf.fixture) }),
  });

  const router = express.Router();
  router.use(express.json());
  router.param('id', (req, res, next, id: string) => {
    if (!Object.hasOwn(shelves, id)) {
      res.status(404).json({ error: { code: 'not_found' } });
      return;
    }
    next();
  });
  router.use(live.router);
  router.get('/:id', ({ params: { id } }, res) => {
    const shelf = shelves[id];
    const version = versionOf(shelf, shelf.versions.length);
    res.json({ artifact: artifactOf(id, shelf), version });
  });
  router.get('/:id/versions', ({ params: { id }, query }, res) => {
    const shelf = shelves[id];
    const numbers = shelf.versions.flatMap((version, i) => (version ? [i + 1] : [])).reverse();
    const left = numbers.filter((number) => number < Number(query.before ?? Infinity));
    const data = left.slice(0, PAGE).map((number) => summaryOf(shelf, number));
    res.json({ data, nextBefore: left.length > PAGE ? left[PAGE - 1] : null });
  });
  router.post('/:id/versions', ({ params: { id }, body }, res) => {
    const shelf = shelves[id];
    const restored = shelf.versions[body.from - 1] ?? null;
    if (shelf.contested) {
      shelf.versions.push(edition('Garden shop, by someone else'));
    }
    if (body.baseVersion !== shelf.versions.length) {
      res.status(409).json({ error: { code: 'version_conflict' } });
      return;
    }
    const number = shelf.versions.push(restored && { files: restored.files });
    res.status(201).json({ artifact: artifactOf(id, shelf), version: summaryOf(shelf, number) });
  });
  router.get('/:id/versions/:number/view', ({ params }, res) => {
    const shelf = shelves[params.id];
    const number = Number(params.number);
    if (!shelf.versions[number - 1]) {
      res.status(404).json({ error: { code: 'version_not_found' } });
      return;
    }
    const { url, expiresAt } = sign(params.id, number);
    res.json({
      url,
      expiresAt: new Date(expiresAt).toISOString(),
      artifact: artifactOf(params.id, shelf),
      version: versionOf(shelf, number),
    });
  });
  router.post('/:id/versions/:number/report', ({ params, body }, res) => {
    reports.set(`${params.id}:${params.number}`, body);
    res.status(204).end();
  });
  router.post('/:id/versions/:number/markup', ({ body }, res) => {
    markups.push(body);
    res.status(201).json({ markupId: `mk_${String(markups.length).padStart(16, '0')}` });
  });
  router.get('/:id/notes', ({ params }, res) => {
    const notes = (kept.get(params.id) ?? []).map((note) => ({ ...note, isOwn: false }));
    res.json({ notes });
  });
  router.post('/:id/versions/:number/notes', ({ params, body }, res) => {
    const input: TKeepArtifactNotes = body;
    const notes = kept.get(params.id) ?? [];
    const added = input.marks.map((mark, i) => ({
      ...mark,
      size: input.size,
      version: Number(params.number),
      noteId: `nt_${notes.length + i}`,
      author: 'Ana',
      isOwn: true,
      createdAt: new Date(Date.UTC(2026, 11, 1, 9)).toISOString(),
    }));
    kept.set(params.id, [...notes, ...added]);
    res.status(201).json({ notes: kept.get(params.id) });
  });
  router.delete('/:id/notes/:noteId', ({ params }, res) => {
    const notes = kept.get(params.id) ?? [];
    kept.set(
      params.id,
      notes.filter(({ noteId }) => noteId !== params.noteId),
    );
    res.status(204).end();
  });
  router.get('/:id/versions/:number/report', ({ params }, res) => {
    res.json(reports.get(`${params.id}:${params.number}`) ?? null);
  });
  router.get('/:id/versions/:number/files/*path', ({ params }, res) => {
    const files = shelves[params.id].versions[Number(params.number) - 1]?.files ?? {};
    const path = [params.path].flat().join('/');
    if (!Object.hasOwn(files, path)) {
      res.status(404).json({ error: { code: 'file_not_found' } });
      return;
    }
    res.type('application/octet-stream').send(Buffer.from(files[path]));
  });

  return {
    router,
    callsOf,
    find: (id, number) => {
      const version = Object.hasOwn(shelves, id) ? shelves[id].versions[number - 1] : undefined;
      return version ? { ...dashboard, ...shelves[id].fixture, files: version.files } : undefined;
    },
  };
}
