import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createListingModerationMethods } from './listingModeration';
import { tenantStorage, runAsSystem } from '~/config/tenantContext';
import { createListingMethods } from './listing';
import { createModels } from '~/models';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

let server: MongoMemoryServer;
let moderation: ReturnType<typeof createListingModerationMethods>;

const inTenant = <T>(tenantId: string, fn: () => Promise<T>): Promise<T> =>
  tenantStorage.run({ tenantId }, fn);

const createPublished = () =>
  mongoose.models.Listing.create({
    kind: 'skill',
    slug: `skill-${new Types.ObjectId().toString()}`,
    ownerId: new Types.ObjectId(),
    state: 'published',
    visibility: 'tenant',
    card: { name: 'Changelog helper', summary: '', category: '', tags: [] },
  });

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
  createModels(mongoose);
  moderation = createListingModerationMethods(mongoose);
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

describe('listing reports', () => {
  it('counts each reporter once, however often they report', async () => {
    await inTenant('t1', async () => {
      const listing = await createPublished();
      const first = new Types.ObjectId();
      const report = (reporterId: Types.ObjectId, reason: string) =>
        moderation.reportListing({ listingId: listing._id, reporterId, reason });

      expect(await report(first, 'broken')).toEqual({ ok: true, value: { created: true } });
      expect(await report(first, 'malicious')).toEqual({ ok: true, value: { created: false } });
      await report(new Types.ObjectId(), 'secrets');

      const stored = await mongoose.models.Listing.findById(listing._id).lean<{
        stats?: { reports?: number };
      }>();
      expect(stored?.stats?.reports).toBe(2);
    });
  });

  it('finishes interrupted report recounts when account erasure resumes', async () => {
    await inTenant('t-erase-retry', async () => {
      const listing = await createPublished();
      const reporterId = new Types.ObjectId();
      const listings = createListingMethods(mongoose);
      await moderation.reportListing({
        listingId: listing._id,
        reporterId,
        reason: 'broken',
        note: 'private',
      });
      const reports = mongoose.models.ListingReport;
      const failure = jest.spyOn(reports, 'countDocuments').mockImplementationOnce(() => {
        throw new Error('interrupted');
      });
      try {
        await expect(listings.eraseOwnerListings(reporterId)).rejects.toThrow('interrupted');
      } finally {
        failure.mockRestore();
      }
      expect(await reports.exists({ reporterId, note: 'private' })).toBeNull();
      await listings.eraseOwnerListings(reporterId);
      expect(await reports.exists({ reporterId })).toBeNull();
      expect(
        await mongoose.models.Listing.exists({ _id: listing._id, 'stats.reports': 0 }),
      ).not.toBeNull();
    });
  });

  it('binds a report to the viewed approved version and refuses unapproved or foreign ones', async () => {
    await inTenant('t-report-version', async () => {
      const listing = await createPublished();
      const other = await createPublished();
      const makeVersion = (
        listingId: Types.ObjectId,
        version: number,
        state: 'approved' | 'pending',
      ) =>
        mongoose.models.ListingVersion.create({
          listingId,
          version,
          kind: 'skill',
          card: { name: 'Changelog helper', summary: '', category: '', tags: [] },
          payload: { version },
          payloadHash: `hash-${listingId.toString()}-${version}`,
          review: { state, selfApproved: false },
        });
      const v1 = await makeVersion(listing._id, 1, 'approved');
      const v2 = await makeVersion(listing._id, 2, 'approved');
      const pending = await makeVersion(listing._id, 3, 'pending');
      const foreign = await makeVersion(other._id, 1, 'approved');
      await mongoose.models.Listing.updateOne(
        { _id: listing._id },
        { $set: { latestVersionId: v2._id, latestVersion: 2 } },
      );

      const reporter = new Types.ObjectId();
      expect(
        await moderation.reportListing({
          listingId: listing._id,
          reporterId: reporter,
          reason: 'broken',
          versionId: v1._id,
        }),
      ).toEqual({ ok: true, value: { created: true } });
      const rows = await moderation.listListingReports({ listingId: listing._id, limit: 10 });
      expect(rows.items[0]?.versionId).toBe(v1._id.toString());

      expect(
        await moderation.reportListing({
          listingId: listing._id,
          reporterId: reporter,
          reason: 'broken',
          versionId: pending._id,
        }),
      ).toEqual({ ok: false, code: 'invalid_state' });
      expect(
        await moderation.reportListing({
          listingId: listing._id,
          reporterId: reporter,
          reason: 'broken',
          versionId: foreign._id,
        }),
      ).toEqual({ ok: false, code: 'invalid_state' });
    });
  });

  it('cannot report or take down a listing of another tenant', async () => {
    const listing = await inTenant('t1', createPublished);
    await inTenant('t2', async () => {
      expect(
        await moderation.reportListing({
          listingId: listing._id,
          reporterId: new Types.ObjectId(),
          reason: 'broken',
        }),
      ).toEqual({ ok: false, code: 'not_found' });
      expect(
        await moderation.takedownListing({
          listingId: listing._id,
          reason: 'x',
          disableCopies: false,
        }),
      ).toEqual({ ok: false, code: 'not_found' });
    });
    const stored = await inTenant('t1', () =>
      mongoose.models.Listing.findById(listing._id).lean<{ state: string }>(),
    );
    expect(stored?.state).toBe('published');
  });
});

describe('promotion', () => {
  it('promotes only tenant-visible listings, the ones the rail shows', async () => {
    await inTenant('t1', async () => {
      const listing = await createPublished();
      await mongoose.models.Listing.updateOne({ _id: listing._id }, { visibility: 'private' });
      expect(
        await moderation.setListingPromotion(listing._id, { promoted: true, rank: 1 }),
      ).toEqual({
        ok: false,
        code: 'invalid_state',
      });
      await mongoose.models.Listing.updateOne({ _id: listing._id }, { visibility: 'tenant' });
      expect(
        await moderation.setListingPromotion(listing._id, { promoted: true, rank: 1 }),
      ).toEqual({
        ok: true,
        value: undefined,
      });
    });
  });

  it('promotes only when the supplied version matches the current latest version', async () => {
    await inTenant('t-promote-version', async () => {
      const listing = await createPublished();
      const v1 = new Types.ObjectId();
      const v2 = new Types.ObjectId();
      await mongoose.models.Listing.updateOne(
        { _id: listing._id },
        { $set: { latestVersionId: v2, latestVersion: 2 } },
      );
      expect(
        await moderation.setListingPromotion(listing._id, {
          promoted: true,
          rank: 1,
          versionId: v1,
        }),
      ).toEqual({ ok: false, code: 'invalid_state' });
      expect(
        await moderation.setListingPromotion(listing._id, {
          promoted: true,
          rank: 1,
          versionId: v2,
        }),
      ).toEqual({ ok: true, value: undefined });
    });
  });
});

describe('reported listings', () => {
  it('lists live reported listings most reported first, with what reporters wrote', async () => {
    await inTenant('t3', async () => {
      const once = await createPublished();
      const twice = await createPublished();
      const report = (listingId: Types.ObjectId, note: string) =>
        moderation.reportListing({
          listingId,
          reporterId: new Types.ObjectId(),
          reason: 'broken',
          note,
        });
      await report(once._id, 'fails to load');
      await report(twice._id, 'empty output');
      await report(twice._id, 'wrong language');

      const first = await moderation.listReportedListings({ limit: 1 });
      expect(first.items.map((item) => [item.id, item.reports])).toEqual([
        [twice._id.toString(), 2],
      ]);
      const second = await moderation.listReportedListings({ limit: 1, after: first.next });
      expect(second.items.map((item) => item.id)).toEqual([once._id.toString()]);
      expect(second.next).toBeNull();

      const firstNote = await moderation.listListingReports({ listingId: twice._id, limit: 1 });
      expect(firstNote.next).not.toBeNull();
      const secondNote = await moderation.listListingReports({
        listingId: twice._id,
        limit: 1,
        after: firstNote.next,
      });
      expect(secondNote.next).toBeNull();
      expect([...firstNote.items, ...secondNote.items].map((row) => row.note).sort()).toEqual([
        'empty output',
        'wrong language',
      ]);
    });
  });

  it('counts only open reports, and a dismissal resets the count', async () => {
    await inTenant('t-dismiss', async () => {
      const listing = await createPublished();
      const reporter = new Types.ObjectId();
      const report = () =>
        moderation.reportListing({
          listingId: listing._id,
          reporterId: reporter,
          reason: 'broken',
        });
      const count = async () =>
        (
          await mongoose.models.Listing.findById(listing._id).lean<{
            stats?: { reports?: number };
          }>()
        )?.stats?.reports;
      await report();
      await report();
      expect(await count()).toBe(1);

      expect(await moderation.dismissListingReports(listing._id)).toEqual({
        ok: true,
        value: undefined,
      });
      expect(await count()).toBe(0);
      expect(
        (await moderation.listListingReports({ listingId: listing._id, limit: 10 })).items,
      ).toEqual([]);

      await report();
      expect(await count()).toBe(1);
    });
  });

  it('keeps a report written between dismissal count and write visible in the reported queue', async () => {
    await inTenant('t-dismiss-race', async () => {
      const listing = await createPublished();
      const firstReporter = new Types.ObjectId();
      const secondReporter = new Types.ObjectId();
      await moderation.reportListing({
        listingId: listing._id,
        reporterId: firstReporter,
        reason: 'broken',
      });

      const Listing = mongoose.models.Listing;
      const originalUpdate = Listing.updateOne.bind(Listing);
      let interleaved = false;
      const spy = jest.spyOn(Listing, 'updateOne').mockImplementation(((...args: unknown[]) => {
        if (!interleaved) {
          interleaved = true;
          return moderation
            .reportListing({
              listingId: listing._id,
              reporterId: secondReporter,
              reason: 'malicious',
              note: 'arrived mid-dismissal',
            })
            .then(() => (originalUpdate as (...params: unknown[]) => Promise<unknown>)(...args));
        }
        return (originalUpdate as (...params: unknown[]) => Promise<unknown>)(...args);
      }) as never);
      try {
        expect(await moderation.dismissListingReports(listing._id)).toEqual({
          ok: true,
          value: undefined,
        });
      } finally {
        spy.mockRestore();
      }

      const queued = await moderation.listReportedListings({ limit: 10 });
      expect(queued.items.map((item) => [item.id, item.reports])).toEqual([
        [listing._id.toString(), 1],
      ]);
      const open = await moderation.listListingReports({ listingId: listing._id, limit: 10 });
      expect(open.items.map((row) => row.note)).toEqual(['arrived mid-dismissal']);
    });
  });
});

describe('listing and restoring', () => {
  const stateOf = async (id: Types.ObjectId) =>
    (await mongoose.models.Listing.findById(id).lean<{ state: string }>())?.state;

  it('keeps a moderator unlist for moderators to undo', async () => {
    await inTenant('t-relist', async () => {
      const listing = await createPublished();
      await mongoose.models.Listing.updateOne(
        { _id: listing._id },
        { $set: { latestVersionId: new Types.ObjectId() } },
      );
      const owner = { userId: listing.ownerId, moderator: false };
      const staff = { userId: new Types.ObjectId(), moderator: true };

      await moderation.setListingListed(listing._id, false, staff);
      expect(await moderation.setListingListed(listing._id, true, owner)).toEqual({
        ok: false,
        code: 'forbidden',
      });
      expect(await stateOf(listing._id)).toBe('unlisted');
      expect((await moderation.setListingListed(listing._id, true, staff)).ok).toBe(true);

      await moderation.setListingListed(listing._id, false, owner);
      expect((await moderation.setListingListed(listing._id, true, owner)).ok).toBe(true);
      expect(await stateOf(listing._id)).toBe('published');
    });
  });

  it('restores a taken-down listing as unlisted, unless its takedown is still running', async () => {
    await inTenant('t-restore', async () => {
      const listing = await createPublished();
      await moderation.takedownListing({
        listingId: listing._id,
        reason: 'spam',
        disableCopies: false,
      });
      expect(await moderation.restoreListing(listing._id)).toEqual({
        ok: false,
        code: 'invalid_state',
      });
      await mongoose.models.ListingJob.updateOne(
        { listingId: listing._id },
        { $set: { state: 'done' } },
      );

      expect((await moderation.restoreListing(listing._id)).ok).toBe(true);
      expect(await stateOf(listing._id)).toBe('unlisted');
      expect(await moderation.getListingJobs(listing._id)).toEqual([]);
      expect(await moderation.restoreListing(listing._id)).toEqual({
        ok: false,
        code: 'invalid_state',
      });
    });
  });

  it.each(['before', 'after'])(
    'keeps copies disabled when a second takedown finishes %s restore claims the old job',
    async (when) => {
      await inTenant('t-restore-race', async () => {
        const listing = await createPublished();
        const installer = new Types.ObjectId();
        const versionId = new Types.ObjectId();
        const copy = await mongoose.models.Skill.create({
          name: `skill-${new Types.ObjectId().toString().slice(-6)}`,
          description: 'Installed copy',
          author: installer,
          authorName: 'Installer',
          source: 'marketplace',
          marketplace: { listingId: listing._id, disabled: true },
        });
        const installRow = await mongoose.models.Install.create({
          userId: installer,
          listingId: listing._id,
          versionId,
          targetType: 'skill',
          targetId: copy._id,
          state: 'disabled',
          idempotencyKey: 'restore-race-key',
        });
        await moderation.takedownListing({
          listingId: listing._id,
          reason: 'first',
          disableCopies: true,
        });
        await mongoose.models.ListingJob.collection.updateOne(
          { listingId: listing._id },
          { $set: { state: 'done', updatedAt: new Date(Date.now() - 10_000) } },
        );

        const Job = mongoose.models.ListingJob;
        const originalDelete = Job.deleteMany.bind(Job);
        const spy = jest.spyOn(Job, 'deleteMany').mockImplementationOnce(((...args: unknown[]) => {
          const remove = () =>
            (originalDelete as (...params: unknown[]) => Promise<unknown>)(...args);
          return (async () => {
            const removed = when === 'after' ? await remove() : undefined;
            await moderation.takedownListing({
              listingId: listing._id,
              reason: 'second',
              disableCopies: true,
            });
            const claimed = await runAsSystem(() =>
              moderation.claimListingJob('worker-race', 60_000),
            );
            expect(claimed).not.toBeNull();
            await moderation.finishListingJob({ jobId: claimed!.id, owner: 'worker-race' });
            return removed ?? remove();
          })();
        }) as never);
        const result = await moderation.restoreListing(listing._id);
        spy.mockRestore();

        expect(result).toEqual({ ok: false, code: 'invalid_state' });
        expect(await stateOf(listing._id)).toBe('removed');
        expect(await mongoose.models.ListingJob.countDocuments({ listingId: listing._id })).toBe(1);
        const storedCopy = await mongoose.models.Skill.findById(copy._id).lean<{
          marketplace?: { disabled?: boolean };
        }>();
        const storedInstall = await mongoose.models.Install.findById(installRow._id).lean<{
          state: string;
        }>();
        expect(storedCopy?.marketplace?.disabled).toBe(true);
        expect(storedInstall?.state).toBe('disabled');
      });
    },
  );

  it('refuses restore and relist on erased listings, including ones already removed by a takedown', async () => {
    await inTenant('t-erased-restore', async () => {
      const listings = createListingMethods(mongoose);
      const owner = new Types.ObjectId();
      const staff = { userId: new Types.ObjectId(), moderator: true };
      const make = (state: 'published' | 'unlisted') =>
        mongoose.models.Listing.create({
          kind: 'skill',
          slug: `erased-${new Types.ObjectId().toString()}`,
          ownerId: owner,
          state,
          visibility: 'tenant',
          latestVersionId: new Types.ObjectId(),
          card: { name: 'Erased helper', summary: '', category: '', tags: [] },
        });
      const live = await make('published');
      const takenDown = await make('published');
      const unlisted = await make('unlisted');

      await moderation.takedownListing({
        listingId: takenDown._id,
        reason: 'prior takedown',
        disableCopies: false,
      });
      await mongoose.models.ListingJob.updateOne(
        { listingId: takenDown._id },
        { $set: { state: 'done' } },
      );

      await listings.eraseOwnerListings(owner);

      expect(await moderation.restoreListing(live._id)).toEqual({
        ok: false,
        code: 'invalid_state',
      });
      expect(await moderation.restoreListing(takenDown._id)).toEqual({
        ok: false,
        code: 'invalid_state',
      });
      expect(await stateOf(live._id)).toBe('removed');
      expect(await stateOf(takenDown._id)).toBe('removed');

      /** Even if an erased listing were in `unlisted`, relist refuses it for both owner and moderator. */
      await mongoose.models.Listing.updateOne(
        { _id: unlisted._id },
        { $set: { state: 'unlisted' } },
      );
      expect(
        await moderation.setListingListed(unlisted._id, true, { userId: owner, moderator: false }),
      ).toEqual({
        ok: false,
        code: 'invalid_state',
      });
      expect(await moderation.setListingListed(unlisted._id, true, staff)).toEqual({
        ok: false,
        code: 'invalid_state',
      });
    });
  });
});

describe('review decisions', () => {
  const createVersion = (listingId: Types.ObjectId, version: number, review = {}) =>
    mongoose.models.ListingVersion.create({
      listingId,
      version,
      kind: 'skill',
      card: { name: 'Changelog helper', summary: '', category: '', tags: [] },
      payload: {},
      payloadHash: `hash-${version}`,
      review: { state: 'pending', ...review },
    });

  it('offers an approval interrupted before its listing moved on the first queue page', async () => {
    await inTenant('tenant-stalled', async () => {
      const listing = await createPublished();
      const stalled = await createVersion(listing._id, 1, {
        state: 'approved',
        at: new Date(Date.now() - 5 * 60_000),
        landing: true,
      });
      const queue = await moderation.listReviewQueue({ limit: 10 });
      expect(queue.items.map((item) => item.versionId)).toContain(stalled._id.toString());
    });
  });

  it('keeps the page size across stalled and pending versions, then continues with pending', async () => {
    await inTenant('tenant-page', async () => {
      const listing = await createPublished();
      await createVersion(listing._id, 1, {
        state: 'approved',
        at: new Date(Date.now() - 5 * 60_000),
        landing: true,
      });
      const pending = await createVersion(listing._id, 2);
      const first = await moderation.listReviewQueue({ limit: 1 });
      const second = await moderation.listReviewQueue({ limit: 1, after: first.next });
      expect(first.items).toHaveLength(1);
      expect(second.items.map((item) => item.versionId)).toEqual([pending._id.toString()]);
    });
  });

  it('pages through every stalled approval before the pending versions', async () => {
    await inTenant('tenant-stalled-pages', async () => {
      const listing = await createPublished();
      const old = { state: 'approved', at: new Date(Date.now() - 5 * 60_000), landing: true };
      const first = await createVersion(listing._id, 1, old);
      const second = await createVersion(listing._id, 2, old);
      const pending = await createVersion(listing._id, 3);
      const seen: string[] = [];
      let after: Awaited<ReturnType<typeof moderation.listReviewQueue>>['next'] = null;
      for (let page = 0; page < 4; page++) {
        const result = await moderation.listReviewQueue({ limit: 1, after });
        seen.push(...result.items.map((item) => item.versionId));
        after = result.next;
        if (!after) {
          break;
        }
      }
      expect(seen).toEqual([first, second, pending].map((row) => row._id.toString()));
    });
  });

  it('rejects an approval that stopped before its listing moved', async () => {
    await inTenant('tenant-reject-stalled', async () => {
      const listing = await createPublished();
      const stalled = await createVersion(listing._id, 1, {
        state: 'approved',
        at: new Date(Date.now() - 5 * 60_000),
        landing: true,
      });
      const result = await moderation.rejectListingVersion({
        versionId: stalled._id,
        reviewerId: new Types.ObjectId(),
        notes: 'not this one',
      });
      const row = await mongoose.models.ListingVersion.findById(stalled._id).lean<{
        review: { state: string; landing?: boolean };
      }>();
      expect(result).toEqual({ ok: true, value: undefined });
      expect(row?.review).toMatchObject({ state: 'rejected' });
      expect(row?.review.landing).toBeUndefined();
    });
  });

  it('drops a stalled marker whose listing already reached the version', async () => {
    await inTenant('tenant-landed', async () => {
      const listing = await createPublished();
      const landed = await createVersion(listing._id, 1, {
        state: 'approved',
        at: new Date(Date.now() - 5 * 60_000),
        landing: true,
      });
      await mongoose.models.Listing.updateOne(
        { _id: listing._id },
        { $set: { latestVersionId: landed._id, latestVersion: 1 } },
      );
      const queue = await moderation.listReviewQueue({ limit: 10 });
      const row = await mongoose.models.ListingVersion.findById(landed._id).lean<{
        review: { landing?: boolean };
      }>();
      expect(queue.items.map((item) => item.versionId)).not.toContain(landed._id.toString());
      expect(row?.review.landing).toBeUndefined();
    });
  });

  it('keeps a listing in review when a resubmission lands during a rejection', async () => {
    await inTenant('tenant-resubmit', async () => {
      const listing = await createPublished();
      await mongoose.models.Listing.updateOne(
        { _id: listing._id },
        { $set: { state: 'rejected' } },
      );
      const first = await createVersion(listing._id, 1);
      await createVersion(listing._id, 2);
      const result = await moderation.rejectListingVersion({
        versionId: first._id,
        reviewerId: new Types.ObjectId(),
        notes: 'unclear',
      });
      const row = await mongoose.models.Listing.findById(listing._id).lean<{ state: string }>();
      expect(result).toEqual({ ok: true, value: undefined });
      expect(row?.state).toBe('pending');
    });
  });

  it('leaves a listing rejected when the other rejection finishes while one is settling', async () => {
    await inTenant('tenant-double-reject', async () => {
      const listing = await createPublished();
      await mongoose.models.Listing.updateOne({ _id: listing._id }, { $set: { state: 'pending' } });
      const first = await createVersion(listing._id, 1);
      const second = await createVersion(listing._id, 2);
      const reject = (versionId: Types.ObjectId) =>
        moderation.rejectListingVersion({
          versionId,
          reviewerId: new Types.ObjectId(),
          notes: 'no',
        });
      const Version = mongoose.models.ListingVersion;
      const exists = Version.exists.bind(Version);
      let calls = 0;
      /* The first rejection's check after its own version write (its second check) sees the
         second version pending; the second rejection then runs to the end before it returns. */
      const spy = jest.spyOn(Version, 'exists').mockImplementation(((
        filter: Record<string, unknown>,
      ) => {
        const query = exists(filter);
        calls += 1;
        if (calls !== 2) {
          return query;
        }
        return {
          read: async (preference: string) => {
            const seen = await query.read(preference);
            await reject(second._id);
            return seen;
          },
        };
      }) as never);
      try {
        await reject(first._id);
      } finally {
        spy.mockRestore();
      }
      const row = await mongoose.models.Listing.findById(listing._id).lean<{ state: string }>();
      expect(row?.state).toBe('rejected');
    });
  });

  it('leaves a listing rejected when its only version is rejected just before the pending restore', async () => {
    await inTenant('tenant-pending-restore', async () => {
      const listing = await createPublished();
      await mongoose.models.Listing.updateOne({ _id: listing._id }, { $set: { state: 'draft' } });
      const version = await createVersion(listing._id, 1);
      const Version = mongoose.models.ListingVersion;
      const exists = Version.exists.bind(Version);
      let calls = 0;
      let inner = false;
      /* The first check misses the version, the second sees it and a rejection lands right after. */
      const spy = jest.spyOn(Version, 'exists').mockImplementation(((
        filter: Record<string, unknown>,
      ) => {
        const query = exists(filter);
        if (inner) {
          return query;
        }
        calls += 1;
        if (calls === 1) {
          return { read: async () => null };
        }
        if (calls !== 2) {
          return query;
        }
        return {
          read: async (preference: string) => {
            const seen = await query.read(preference);
            inner = true;
            await moderation.rejectListingVersion({
              versionId: version._id,
              reviewerId: new Types.ObjectId(),
              notes: 'no',
            });
            inner = false;
            return seen;
          },
        };
      }) as never);
      try {
        await createListingMethods(mongoose).markListingPending(listing._id);
      } finally {
        spy.mockRestore();
      }
      const row = await mongoose.models.Listing.findById(listing._id).lean<{ state: string }>();
      expect(row?.state).toBe('rejected');
    });
  });

  it('returns the listing to rejected when its version was rejected before the flip', async () => {
    await inTenant('tenant-pending-race', async () => {
      const listing = await createPublished();
      await mongoose.models.Listing.updateOne({ _id: listing._id }, { $set: { state: 'draft' } });
      const version = await createVersion(listing._id, 1);
      await moderation.rejectListingVersion({
        versionId: version._id,
        reviewerId: new Types.ObjectId(),
        notes: 'no',
      });
      await createListingMethods(mongoose).markListingPending(listing._id);
      const row = await mongoose.models.Listing.findById(listing._id).lean<{ state: string }>();
      expect(row?.state).toBe('rejected');
    });
  });
});

describe('unfinished takedowns', () => {
  it('lists queued, running and failed jobs of the tenant, most recent first, not finished or other ones', async () => {
    await inTenant('t-jobs', async () => {
      const make = async (state: string) => {
        const listing = await createPublished();
        const job = await mongoose.models.ListingJob.create({
          listingId: listing._id,
          type: 'takedown',
          state,
          nextAttemptAt: new Date(0),
        });
        return job._id.toString();
      };
      const failed = await make('failed');
      await make('done');
      const pending = await make('pending');
      const running = await make('running');
      await inTenant('t-jobs-other', () => make('failed'));

      const first = await moderation.listIncompleteJobs({ limit: 2 });
      expect(first.items.map((item) => item.id)).toEqual([running, pending]);
      expect(first.items[0].listing?.slug).toMatch(/^skill-/);
      const second = await moderation.listIncompleteJobs({ limit: 2, after: first.next });
      expect(second.items.map((item) => item.id)).toEqual([failed]);
      expect(second.next).toBeNull();
      await mongoose.models.ListingJob.deleteMany({ tenantId: 't-jobs' });
    });
  });
});

describe('takedown', () => {
  it('starts a fresh run for a takedown that landed during a failed attempt', async () => {
    await inTenant('t-rerun-fail', async () => {
      const listing = await createPublished();
      await moderation.takedownListing({
        listingId: listing._id,
        reason: 'spam',
        disableCopies: false,
      });
      const claimed = await runAsSystem(() => moderation.claimListingJob('worker-1', 60_000));
      await moderation.takedownListing({
        listingId: listing._id,
        reason: 'malware',
        disableCopies: true,
      });
      await moderation.finishListingJob({
        jobId: claimed!.id,
        owner: 'worker-1',
        error: 'boom',
        retryDelaysMs: [0],
      });
      expect((await moderation.getListingJobs(listing._id))[0]).toMatchObject({
        state: 'pending',
        disableCopies: true,
        steps: [],
      });
      /** Claims are not tenant-scoped: a pending job left here would be claimed by the next test. */
      await mongoose.models.ListingJob.deleteMany({ listingId: listing._id });
    });
  });

  it('keeps one job per listing, re-queued by a second takedown', async () => {
    await inTenant('t1', async () => {
      const listing = await createPublished();
      const first = await moderation.takedownListing({
        listingId: listing._id,
        reason: 'malware',
        disableCopies: false,
      });
      const second = await moderation.takedownListing({
        listingId: listing._id,
        reason: 'malware',
        disableCopies: true,
      });
      expect(first.ok && second.ok && first.value.jobId === second.value.jobId).toBe(true);
      const [job] = await moderation.getListingJobs(listing._id);
      expect(job).toMatchObject({ state: 'pending', disableCopies: true });

      /** A later takedown without "disable copies" does not downgrade the pending one. */
      await moderation.takedownListing({
        listingId: listing._id,
        reason: 'duplicate report',
        disableCopies: false,
      });
      const [again] = await moderation.getListingJobs(listing._id);
      expect(again).toMatchObject({ disableCopies: true });

      /** A takedown while a worker runs the job keeps its claim and reruns afterwards. */
      const claimed = await runAsSystem(() => moderation.claimListingJob('worker-1', 60_000));
      expect(claimed).not.toBeNull();
      await moderation.takedownListing({
        listingId: listing._id,
        reason: 'again',
        disableCopies: false,
      });
      expect((await moderation.getListingJobs(listing._id))[0]).toMatchObject({ state: 'running' });
      await moderation.finishListingJob({ jobId: claimed!.id, owner: 'worker-1' });
      expect((await moderation.getListingJobs(listing._id))[0]).toMatchObject({
        state: 'pending',
        steps: [],
      });
    });
  });
});
