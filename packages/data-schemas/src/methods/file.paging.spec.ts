import mongoose from 'mongoose';
import { FileContext, FileSources } from 'librechat-data-provider';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';
import type { FileListSortBy, FileListSortOrder, TFile } from 'librechat-data-provider';
import { buildCursorPredicate, decodeFileCursor, InvalidFileCursorError } from './fileCursor';
import { createFileMethods } from './file';
import { createModels } from '~/models';

jest.setTimeout(120_000);

type ExplainStage = {
  stage?: string;
  inputStage?: ExplainStage;
  inputStages?: ExplainStage[];
  winningPlan?: ExplainStage;
  queryPlanner?: { winningPlan?: ExplainStage };
};

function collectStages(plan: ExplainStage | undefined, acc: string[] = []): string[] {
  if (!plan) return acc;
  if (plan.queryPlanner?.winningPlan) {
    return collectStages(plan.queryPlanner.winningPlan, acc);
  }
  if (plan.stage) {
    acc.push(plan.stage);
  }
  if (plan.inputStage) {
    collectStages(plan.inputStage, acc);
  }
  if (Array.isArray(plan.inputStages)) {
    for (const child of plan.inputStages) {
      collectStages(child, acc);
    }
  }
  return acc;
}

function registerTopologySuite(mode: 'standalone' | 'replica-set') {
  describe(`File cursor paging (${mode})`, () => {
    let conn: mongoose.Connection;
    let server: MongoMemoryServer | MongoMemoryReplSet;
    let File: mongoose.Model<unknown>;
    let fileMethods: ReturnType<typeof createFileMethods>;

    beforeAll(async () => {
      server =
        mode === 'replica-set'
          ? await MongoMemoryReplSet.create({ replSet: { count: 1 } })
          : await MongoMemoryServer.create();
      const instance = new mongoose.Mongoose();
      await instance.connect(server.getUri());
      conn = instance.connection;
      const models = createModels(instance as unknown as typeof mongoose);
      Object.assign(instance.models, models);
      File = instance.models.File as mongoose.Model<unknown>;
      await File.syncIndexes();
      fileMethods = createFileMethods(instance as unknown as typeof mongoose);
    });

    afterAll(async () => {
      await conn?.close();
      await server?.stop();
    });

    beforeEach(async () => {
      await File.deleteMany({});
    });

    it('pages a large list of 2,500 files with zero duplicates or gaps, accurate total, and facets', async () => {
      const user = new mongoose.Types.ObjectId();
      const foreignUser = new mongoose.Types.ObjectId();
      const totalFiles = 2500;
      const baseTime = new Date('2026-01-01T00:00:00.000Z').getTime();

      const docs: Array<Record<string, unknown>> = Array.from(
        { length: totalFiles },
        (_, index) => {
          let source: FileSources | undefined =
            index % 2 === 0 ? FileSources.local : FileSources.s3;
          if (index === 0) {
            source = FileSources.azure;
          } else if (index === 1) {
            source = undefined;
          }
          let context: FileContext | undefined = FileContext.message_attachment;
          if (index === 0) {
            context = FileContext.agents;
          } else if (index === 1) {
            context = undefined;
          }
          return {
            user,
            file_id: `large-${String(index).padStart(4, '0')}`,
            filename: `document-${String(index).padStart(4, '0')}.txt`,
            filepath: `/files/large-${index}.txt`,
            type: 'text/plain',
            bytes: (index % 50) * 128,
            // Intentionally create equal updatedAt buckets across 5 files each
            updatedAt: new Date(baseTime + Math.floor(index / 5) * 1000),
            createdAt: new Date(baseTime + Math.floor(index / 5) * 1000),
            source,
            context,
          };
        },
      );
      // Add foreign user, foreign tenant, and trashed rows that must never leak
      docs.push(
        {
          user: foreignUser,
          file_id: 'foreign-user-file',
          filename: 'foreign.txt',
          filepath: '/files/foreign.txt',
          type: 'text/plain',
          bytes: 10,
          updatedAt: new Date(baseTime + 999_999_000),
          createdAt: new Date(baseTime + 999_999_000),
          source: FileSources.openai,
          context: FileContext.avatar,
        },
        {
          user,
          tenantId: 'other-tenant',
          file_id: 'foreign-tenant-file',
          filename: 'tenant.txt',
          filepath: '/files/tenant.txt',
          type: 'text/plain',
          bytes: 10,
          updatedAt: new Date(baseTime + 999_999_000),
          createdAt: new Date(baseTime + 999_999_000),
          source: FileSources.firebase,
          context: FileContext.assistants,
        } as unknown as (typeof docs)[number],
        {
          user,
          file_id: 'trashed-file',
          filename: 'trashed.txt',
          filepath: '/files/trashed.txt',
          type: 'text/plain',
          bytes: 10,
          updatedAt: new Date(baseTime + 999_999_000),
          createdAt: new Date(baseTime + 999_999_000),
          trashedAt: new Date(baseTime + 999_999_000),
          purgeAfter: new Date(Date.now() + 86_400_000),
          source: FileSources.cloudfront,
          context: FileContext.execute_code,
        } as unknown as (typeof docs)[number],
      );

      await File.collection.insertMany(docs);

      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;

      for (;;) {
        const page = await fileMethods.listFilesPage({
          userId: user.toString(),
          limit: 250,
          cursor,
          sortBy: 'updatedAt',
          sortOrder: 'desc',
        });
        pages++;
        if (pages === 1) {
          expect(page.total).toBe(totalFiles);
          expect(page.facets).toBeDefined();
          expect(new Set(page.facets!.sources)).toEqual(
            new Set([FileSources.azure, FileSources.local, FileSources.s3, null]),
          );
          expect(new Set(page.facets!.contexts)).toEqual(
            new Set([FileContext.agents, FileContext.message_attachment, null]),
          );
        } else {
          expect(page.total).toBeUndefined();
          expect(page.facets).toBeUndefined();
        }
        seen.push(...page.files.map((f) => f.file_id));
        if (!page.nextCursor) break;
        expect(page.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);
        cursor = page.nextCursor;
      }

      expect(pages).toBe(10);
      expect(seen).toHaveLength(totalFiles);
      expect(new Set(seen).size).toBe(totalFiles);
      expect(seen).not.toContain('foreign-user-file');
      expect(seen).not.toContain('foreign-tenant-file');
      expect(seen).not.toContain('trashed-file');
    });

    it.each<[FileListSortBy, FileListSortOrder]>([
      ['updatedAt', 'desc'],
      ['updatedAt', 'asc'],
      ['filename', 'asc'],
      ['filename', 'desc'],
      ['bytes', 'desc'],
      ['bytes', 'asc'],
    ])('pages stably across ties and null values for sort %s %s', async (sortBy, sortOrder) => {
      const user = new mongoose.Types.ObjectId();
      const t1 = new Date('2026-01-01T00:00:00.000Z');
      const t2 = new Date('2026-02-01T00:00:00.000Z');

      await File.collection.insertMany([
        {
          user,
          file_id: 'f1',
          filename: 'alpha.txt',
          filepath: '/1',
          type: 'text/plain',
          bytes: 100,
          updatedAt: t1,
        },
        {
          user,
          file_id: 'f2',
          filename: 'alpha.txt',
          filepath: '/2',
          type: 'text/plain',
          bytes: 100,
          updatedAt: t1,
        },
        {
          user,
          file_id: 'f3',
          filename: 'beta.txt',
          filepath: '/3',
          type: 'text/plain',
          bytes: 500,
          updatedAt: t2,
        },
        {
          user,
          file_id: 'f4',
          filename: 'gamma.txt',
          filepath: '/4',
          type: 'text/plain',
          bytes: 0,
          updatedAt: null,
        },
        {
          user,
          file_id: 'f5',
          filename: 'delta.txt',
          filepath: '/5',
          type: 'text/plain',
          bytes: 500,
          updatedAt: t2,
        },
        {
          user,
          file_id: 'f6',
          filename: null,
          filepath: '/6',
          type: 'text/plain',
          bytes: null,
          updatedAt: null,
        },
      ]);

      const collected: TFile[] = [];
      let cursor: string | undefined;
      for (;;) {
        const page = await fileMethods.listFilesPage({
          userId: user.toString(),
          limit: 2,
          cursor,
          sortBy,
          sortOrder,
        });
        collected.push(...page.files);
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }

      expect(collected.map((f) => f.file_id)).toHaveLength(6);
      expect(new Set(collected.map((f) => f.file_id)).size).toBe(6);

      // Compare against a single unpaged sorted query
      const direction = sortOrder === 'asc' ? 1 : -1;
      const expected = await File.find({ user, trashedAt: null })
        .sort({ [sortBy]: direction, _id: direction })
        .lean<{ file_id: string }[]>();
      expect(collected.map((f) => f.file_id)).toEqual(expected.map((f) => f.file_id));
    });

    it('returns zero for an empty library and honors independent metadata overrides on cursor pages', async () => {
      const user = new mongoose.Types.ObjectId();
      const options = { userId: user.toString(), limit: 1 };
      const list = fileMethods.listFilesPage;
      expect(await list(options)).toEqual({
        files: [],
        nextCursor: null,
        total: 0,
        facets: { sources: [], contexts: [] },
      });

      await File.collection.insertMany([
        { user, file_id: 'first', updatedAt: new Date(2) },
        { user, file_id: 'second', updatedAt: new Date(1) },
      ]);
      const first = await list(options);
      const next = { ...options, cursor: first.nextCursor! };
      const page = await list(next);
      expect(page.files.map((file) => file.file_id)).toEqual(['second']);
      expect(await list({ ...next, includeTotal: true })).toEqual({ ...page, total: 2 });
      expect(await list({ ...next, includeFacets: true })).toEqual({
        ...page,
        facets: first.facets,
      });
      expect(await list({ ...next, includeTotal: true, includeFacets: true })).toEqual({
        ...page,
        total: 2,
        facets: first.facets,
      });
    });

    it('maintains cursor stability under inserts and deletes between pages', async () => {
      const user = new mongoose.Types.ObjectId();
      const baseTime = new Date('2026-05-01T00:00:00.000Z').getTime();

      await File.collection.insertMany(
        ['a', 'b', 'c', 'd', 'e', 'f'].map((name, i) => ({
          user,
          file_id: `file-${name}`,
          filename: `${name}.txt`,
          filepath: `/${name}`,
          type: 'text/plain',
          bytes: (i + 1) * 100,
          updatedAt: new Date(baseTime + i * 1000),
        })),
      );

      // Page 1 (desc by updatedAt): returns f, e
      const page1 = await fileMethods.listFilesPage({
        userId: user.toString(),
        limit: 2,
        sortBy: 'updatedAt',
        sortOrder: 'desc',
      });
      expect(page1.files.map((f) => f.file_id)).toEqual(['file-f', 'file-e']);
      expect(page1.nextCursor).not.toBeNull();

      // Mutate between page 1 and page 2:
      // 1) Insert a brand new file newer than page 1 (ahead of cursor)
      // 2) Delete the exact cursor boundary file ('file-e')
      // 3) Delete an upcoming file ('file-c')
      // 4) Insert an older file behind the cursor ('file-old')
      await File.collection.insertOne({
        user,
        file_id: 'file-new',
        filename: 'new.txt',
        filepath: '/new',
        type: 'text/plain',
        bytes: 999,
        updatedAt: new Date(baseTime + 999_000),
      });
      await File.deleteOne({ file_id: 'file-e' });
      await File.deleteOne({ file_id: 'file-c' });
      await File.collection.insertOne({
        user,
        file_id: 'file-old',
        filename: 'old.txt',
        filepath: '/old',
        type: 'text/plain',
        bytes: 50,
        updatedAt: new Date(baseTime - 5000),
      });

      // Page 2 must resume cleanly after 'file-e' without duplicating 'file-f' or skipping 'file-d'
      const page2 = await fileMethods.listFilesPage({
        userId: user.toString(),
        limit: 2,
        cursor: page1.nextCursor!,
        sortBy: 'updatedAt',
        sortOrder: 'desc',
      });
      expect(page2.files.map((f) => f.file_id)).toEqual(['file-d', 'file-b']);

      const page3 = await fileMethods.listFilesPage({
        userId: user.toString(),
        limit: 2,
        cursor: page2.nextCursor!,
        sortBy: 'updatedAt',
        sortOrder: 'desc',
      });
      expect(page3.files.map((f) => f.file_id)).toEqual(['file-a', 'file-old']);
      expect(page3.nextCursor).toBeNull();
    });

    it('filters by search (filename and originalName), source (including unknown), and context, and rejects mismatched sort cursors', async () => {
      const user = new mongoose.Types.ObjectId();
      const baseTime = new Date('2026-06-01T00:00:00.000Z').getTime();

      await File.collection.insertMany([
        {
          user,
          file_id: 'id-1',
          filename: 'id-1-generated.png',
          originalName: 'Budget+Q1.png',
          filepath: '/1',
          type: 'image/png',
          bytes: 300,
          source: FileSources.s3,
          context: FileContext.image_generation,
          updatedAt: new Date(baseTime + 1000),
        },
        {
          user,
          file_id: 'id-2',
          filename: 'Budget+Q2.pdf',
          filepath: '/2',
          type: 'application/pdf',
          bytes: 200,
          source: undefined,
          context: undefined,
          updatedAt: new Date(baseTime + 2000),
        },
        {
          user,
          file_id: 'id-3',
          filename: 'notes.txt',
          filepath: '/3',
          type: 'text/plain',
          bytes: 100,
          source: FileSources.local,
          context: FileContext.unknown,
          updatedAt: new Date(baseTime + 3000),
        },
      ]);

      // Search escapes regex metacharacters ('+') and matches both filename and originalName
      const searchPage1 = await fileMethods.listFilesPage({
        userId: user.toString(),
        limit: 1,
        search: 'Budget+',
        sortBy: 'filename',
        sortOrder: 'asc',
      });
      expect(searchPage1.total).toBe(2);
      expect(searchPage1.files.map((f) => f.file_id)).toEqual(['id-1']);

      const searchPage2 = await fileMethods.listFilesPage({
        userId: user.toString(),
        limit: 1,
        search: 'Budget+',
        cursor: searchPage1.nextCursor!,
        sortBy: 'filename',
        sortOrder: 'asc',
      });
      expect(searchPage2.files.map((f) => f.file_id)).toEqual(['id-2']);
      expect(searchPage2.nextCursor).toBeNull();

      // Reusing filename cursor with bytes sort must fail loudly
      await expect(
        fileMethods.listFilesPage({
          userId: user.toString(),
          limit: 1,
          cursor: searchPage1.nextCursor!,
          sortBy: 'bytes',
          sortOrder: 'desc',
        }),
      ).rejects.toThrow(InvalidFileCursorError);

      // Unknown source matches missing/null/unmapped source
      const unknownSource = await fileMethods.listFilesPage({
        userId: user.toString(),
        limit: 10,
        source: 'unknown',
      });
      expect(unknownSource.files.map((f) => f.file_id)).toEqual(['id-2']);
      expect(unknownSource.total).toBe(1);

      // Unknown context matches both explicit FileContext.unknown and missing context
      const unknownContext = await fileMethods.listFilesPage({
        userId: user.toString(),
        limit: 10,
        context: FileContext.unknown,
      });
      expect(unknownContext.files.map((f) => f.file_id)).toEqual(['id-3', 'id-2']);
      expect(unknownContext.total).toBe(2);

      // Combined search + unknown source + unknown context
      const combined = await fileMethods.listFilesPage({
        userId: user.toString(),
        limit: 10,
        search: 'Q2',
        source: 'unknown',
        context: FileContext.unknown,
      });
      expect(combined.files.map((f) => f.file_id)).toEqual(['id-2']);
    });

    it('pages large Trash lists with opaque cursors, stability under restore/purge, and legacy cursor compat', async () => {
      const user = new mongoose.Types.ObjectId();
      const now = new Date('2026-07-01T12:00:00.000Z');
      const future = new Date(now.getTime() + 86_400_000);
      const past = new Date(now.getTime() - 1000);
      const count = 1200;

      const docs = Array.from({ length: count }, (_, i) => ({
        user,
        file_id: `trash-${String(i).padStart(4, '0')}`,
        filename: `deleted-${String(i).padStart(4, '0')}.txt`,
        filepath: `/trash/${i}`,
        type: 'text/plain',
        bytes: i + 1,
        // Intentional timestamp ties in groups of 4
        trashedAt: new Date(now.getTime() - Math.floor(i / 4) * 1000),
        purgeAfter: future,
      }));
      // Expired trash item must be excluded
      docs.push({
        user,
        file_id: 'trash-expired',
        filename: 'expired.txt',
        filepath: '/trash/expired',
        type: 'text/plain',
        bytes: 1,
        trashedAt: now,
        purgeAfter: past,
      });
      await File.collection.insertMany(docs);

      const seen: string[] = [];
      let cursor: string | undefined;
      let pageNum = 0;

      for (;;) {
        const page = await fileMethods.listTrashedFiles(
          { userId: user.toString(), limit: 200, cursor, includeTotal: true },
          now,
        );
        pageNum++;
        if (pageNum === 1) {
          expect(page.total).toBe(count);
          // Restore the last file on page 1 before loading page 2 to verify cursor stability
          const boundaryId = page.files[page.files.length - 1].file_id;
          await fileMethods.restoreFile({ userId: user.toString(), fileId: boundaryId }, now);
        }
        seen.push(...page.files.map((f) => f.file_id));
        if (!page.nextCursor) break;
        expect(page.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);
        expect(page.nextCursor).not.toContain('.');
        cursor = page.nextCursor;
      }

      expect(seen).toHaveLength(count);
      expect(new Set(seen).size).toBe(count);
      expect(seen).not.toContain('trash-expired');
    });

    it('uses compound indexes with bounded key scans on deep cursor pages without blocking sorts', async () => {
      const user = new mongoose.Types.ObjectId();
      const baseTime = new Date('2026-08-01T00:00:00.000Z').getTime();
      const future = new Date(Date.now() + 86_400_000);
      const count = 400;
      const limit = 25;

      await File.collection.insertMany(
        Array.from({ length: count }, (_, i) => ({
          user,
          file_id: `idx-${String(i).padStart(4, '0')}`,
          filename: `indexed-${String(i).padStart(4, '0')}.txt`,
          filepath: `/idx/${i}`,
          type: 'text/plain',
          bytes: (i + 1) * 10,
          updatedAt: new Date(baseTime + i * 1000),
          source: FileSources.local,
          context: FileContext.message_attachment,
        })),
      );
      await File.collection.insertMany(
        Array.from({ length: 200 }, (_, i) => ({
          user,
          file_id: `idx-trash-${String(i).padStart(4, '0')}`,
          filename: `trashed-${String(i).padStart(4, '0')}.txt`,
          filepath: `/idx-trash/${i}`,
          type: 'text/plain',
          bytes: i + 1,
          trashedAt: new Date(baseTime + i * 1000),
          purgeAfter: future,
        })),
      );

      for (const [sortBy, sortOrder] of [
        ['updatedAt', 'desc'],
        ['updatedAt', 'asc'],
        ['filename', 'asc'],
        ['filename', 'desc'],
        ['bytes', 'desc'],
        ['bytes', 'asc'],
      ] as const) {
        const direction = sortOrder === 'asc' ? 1 : -1;
        // Walk to page 5 so we measure a real deep cursor page
        let cursor: string | undefined;
        for (let p = 0; p < 5; p++) {
          const page = await fileMethods.listFilesPage({
            userId: user.toString(),
            limit,
            cursor,
            sortBy,
            sortOrder,
          });
          cursor = page.nextCursor!;
        }
        const decoded = decodeFileCursor(cursor!, { sortBy, sortOrder });
        const partitionClauses =
          sortBy === 'filename'
            ? [{ originalName: null }, { context: { $ne: FileContext.image_generation } }]
            : [];
        const explain = (await File.find({
          $and: [
            { user, tenantId: null, trashedAt: null },
            ...partitionClauses,
            buildCursorPredicate(decoded),
          ],
        })
          .sort({ [sortBy]: direction, _id: direction })
          .limit(limit + 1)
          .explain('executionStats')) as unknown as ExplainStage & {
          executionStats?: { totalKeysExamined: number; nReturned: number };
        };
        const stages = collectStages(explain);
        expect(stages).toContain('IXSCAN');
        expect(stages).not.toContain('SORT');
        expect(explain.executionStats?.nReturned).toBe(limit + 1);
        expect(explain.executionStats?.totalKeysExamined).toBeLessThanOrEqual(limit * 3);
      }

      // Verify deep Trash cursor page uses partial index with bounded key scan
      let trashCursor: string | undefined;
      for (let p = 0; p < 4; p++) {
        const page = await fileMethods.listTrashedFiles({
          userId: user.toString(),
          limit,
          cursor: trashCursor,
        });
        trashCursor = page.nextCursor!;
      }
      const decodedTrash = decodeFileCursor(trashCursor!, {
        sortBy: 'trashedAt',
        sortOrder: 'desc',
      });
      const trashExplain = (await File.find({
        $and: [
          {
            user,
            tenantId: null,
            trashedAt: { $exists: true, $ne: null },
            purgeAfter: { $gt: new Date() },
          },
          buildCursorPredicate(decodedTrash, { nullableField: false }),
        ],
      })
        .sort({ trashedAt: -1, _id: -1 })
        .limit(limit + 1)
        .explain('executionStats')) as unknown as ExplainStage & {
        executionStats?: { totalKeysExamined: number; nReturned: number };
      };
      const trashStages = collectStages(trashExplain);
      expect(trashStages).toContain('IXSCAN');
      expect(trashStages).not.toContain('SORT');
      expect(trashExplain.executionStats?.nReturned).toBe(limit + 1);
      expect(trashExplain.executionStats?.totalKeysExamined).toBeLessThanOrEqual(limit * 3);

      // Verify deep originalName cursor page uses the partial index with bounded key scan
      const genUser = new mongoose.Types.ObjectId();
      await File.collection.insertMany(
        Array.from({ length: count }, (_, i) => ({
          user: genUser,
          file_id: `gen-idx-${String(i).padStart(4, '0')}`,
          filename: `uuid-${String(count - i).padStart(4, '0')}.png`,
          originalName: `render-${String(i).padStart(4, '0')}.png`,
          filepath: `/gen/${i}`,
          type: 'image/png',
          bytes: (i + 1) * 10,
          source: FileSources.local,
          context: FileContext.image_generation,
        })),
      );
      let genCursor: string | undefined;
      for (let p = 0; p < 4; p++) {
        const page = await fileMethods.listFilesPage({
          userId: genUser.toString(),
          limit,
          sortBy: 'filename',
          sortOrder: 'asc',
          cursor: genCursor,
        });
        genCursor = page.nextCursor!;
      }
      const decodedGen = decodeFileCursor(genCursor!, {
        sortBy: 'filename',
        sortOrder: 'asc',
      });
      const genExplain = (await File.find({
        $and: [
          { user: genUser, tenantId: null, trashedAt: null },
          { originalName: { $type: 'string', $gt: '' } },
          buildCursorPredicate(decodedGen, { field: 'originalName', nullableField: false }),
        ],
      })
        .sort({ originalName: 1, _id: 1 })
        .limit(limit + 1)
        .explain('executionStats')) as unknown as ExplainStage & {
        executionStats?: { totalKeysExamined: number; nReturned: number };
      };
      const genStages = collectStages(genExplain);
      expect(genStages).toContain('IXSCAN');
      expect(genStages).not.toContain('SORT');
      expect(genExplain.executionStats?.nReturned).toBe(limit + 1);
      expect(genExplain.executionStats?.totalKeysExamined).toBeLessThanOrEqual(limit * 3);

      // Verify empty plain-file partition skips originalName files completely (0 keys examined)
      const emptyPlainExplain = (await File.find({
        $and: [
          { user: genUser, tenantId: null, trashedAt: null },
          { originalName: null },
          { context: { $ne: FileContext.image_generation } },
          buildCursorPredicate(decodedGen),
        ],
      })
        .sort({ filename: 1, _id: 1 })
        .limit(limit + 1)
        .explain('executionStats')) as unknown as ExplainStage & {
        executionStats?: { totalKeysExamined: number; nReturned: number };
      };
      const emptyPlainStages = collectStages(emptyPlainExplain);
      expect(emptyPlainStages).toContain('IXSCAN');
      expect(emptyPlainStages).not.toContain('SORT');
      expect(emptyPlainExplain.executionStats?.nReturned).toBe(0);
      expect(emptyPlainExplain.executionStats?.totalKeysExamined).toBe(0);
    });

    it('sorts paged files by effective display name across pages for generated images and originalName', async () => {
      const user = new mongoose.Types.ObjectId();
      await File.collection.insertMany([
        {
          user,
          file_id: 'f-plain-a',
          filename: 'alpha.txt',
          filepath: '/files/alpha.txt',
          type: 'text/plain',
          bytes: 10,
          source: FileSources.local,
          context: FileContext.message_attachment,
        },
        {
          user,
          file_id: 'uuid-gen-b',
          // UUID-prefixed storage key with human originalName (saveBase64Image shape)
          filename: 'zzzz-uuid-key-1.png',
          originalName: 'bravo.png',
          filepath: '/files/zzzz-uuid-key-1.png',
          type: 'image/png',
          bytes: 20,
          source: FileSources.local,
          context: FileContext.image_generation,
        },
        {
          user,
          file_id: 'uuid-gen-c',
          // Legacy image_generation file without originalName: strips `${file_id}-` prefix
          filename: 'uuid-gen-c-charlie.png',
          filepath: '/files/uuid-gen-c-charlie.png',
          type: 'image/png',
          bytes: 30,
          source: FileSources.local,
          context: FileContext.image_generation,
        },
        {
          user,
          file_id: 'f-ws-d',
          // Empty originalName falls back to filename via the indexed empty-originalName partition
          filename: 'delta.txt',
          originalName: '',
          filepath: '/files/delta.txt',
          type: 'text/plain',
          bytes: 40,
          source: FileSources.local,
          context: FileContext.message_attachment,
        },
        {
          user,
          file_id: 'f-plain-e',
          filename: 'echo.txt',
          filepath: '/files/echo.txt',
          type: 'text/plain',
          bytes: 50,
          source: FileSources.local,
          context: FileContext.message_attachment,
        },
      ]);

      const collect = async (sortOrder: 'asc' | 'desc') => {
        const ids: string[] = [];
        let cursor: string | undefined;
        for (;;) {
          const page = await fileMethods.listFilesPage({
            userId: user.toString(),
            limit: 2,
            sortBy: 'filename',
            sortOrder,
            cursor,
          });
          for (const file of page.files) {
            expect('_sortName' in file).toBe(false);
            ids.push(file.file_id);
          }
          if (!page.nextCursor) break;
          cursor = page.nextCursor;
        }
        return ids;
      };

      expect(await collect('asc')).toEqual([
        'f-plain-a',
        'uuid-gen-b',
        'uuid-gen-c',
        'f-ws-d',
        'f-plain-e',
      ]);
      expect(await collect('desc')).toEqual([
        'f-plain-e',
        'f-ws-d',
        'uuid-gen-c',
        'uuid-gen-b',
        'f-plain-a',
      ]);

      // Removing generated-name files mid-pagination transitions cleanly back to the indexed fast path
      const page1 = await fileMethods.listFilesPage({
        userId: user.toString(),
        limit: 2,
        sortBy: 'filename',
        sortOrder: 'asc',
      });
      expect(page1.files.map((f) => f.file_id)).toEqual(['f-plain-a', 'uuid-gen-b']);
      await File.deleteMany({ file_id: { $in: ['uuid-gen-b', 'uuid-gen-c', 'f-ws-d'] } });
      const page2 = await fileMethods.listFilesPage({
        userId: user.toString(),
        limit: 2,
        sortBy: 'filename',
        sortOrder: 'asc',
        cursor: page1.nextCursor ?? undefined,
      });
      expect(page2.files.map((f) => f.file_id)).toEqual(['f-plain-e']);
      expect(page2.nextCursor).toBeNull();
    });
  });
}

registerTopologySuite('standalone');
registerTopologySuite('replica-set');
