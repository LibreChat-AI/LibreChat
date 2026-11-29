import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { ClipProjectMethods } from './clipProject';
import { CLIP_PROJECT_MAX_PER_USER, CLIP_PROJECT_TTL_DAYS } from '~/types';
import { createClipProjectMethods } from './clipProject';
import { createClipProjectModel } from '~/models/clipProject';

let server: MongoMemoryServer;
let methods: ClipProjectMethods;

const DAY = 24 * 60 * 60 * 1000;
const owner = new mongoose.Types.ObjectId().toString();
const other = new mongoose.Types.ObjectId().toString();

const data = (title = 'Series') => ({
  title,
  source: 'solar power',
  mode: 'topic' as const,
  settings: { aspectRatio: '9:16' },
  parts: [
    { index: 1, title: 'One', status: 'empty' as const },
    { index: 2, title: 'Two', status: 'empty' as const },
  ],
});

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createClipProjectModel(mongoose);
  methods = createClipProjectMethods(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

afterEach(async () => {
  await mongoose.models.ClipProject.deleteMany({});
});

describe('clip projects', () => {
  it('creates a project that expires 30 days after now', async () => {
    const now = new Date('2026-01-01T00:00:00Z');
    const made = await methods.createClipProject(owner, data(), now);
    expect(made.ok).toBe(true);
    if (made.ok) {
      expect(made.project.version).toBe(1);
      expect(made.project.expiresAt.getTime()).toBe(now.getTime() + CLIP_PROJECT_TTL_DAYS * DAY);
    }
  });

  it('refuses the 21st project of a user and leaves others unaffected', async () => {
    for (let i = 0; i < CLIP_PROJECT_MAX_PER_USER; i++) {
      expect((await methods.createClipProject(owner, data(`p${i}`))).ok).toBe(true);
    }
    expect(await methods.createClipProject(owner, data('extra'))).toEqual({
      ok: false,
      reason: 'limit',
    });
    expect((await methods.createClipProject(other, data())).ok).toBe(true);
    expect(await methods.countClipProjects(owner)).toBe(CLIP_PROJECT_MAX_PER_USER);
  });

  it('takes the limit and the retention from the configured rules', async () => {
    const now = new Date('2026-01-01T00:00:00Z');
    const limits = { maxPerUser: 2, retentionDays: 7 };
    const first = await methods.createClipProject(owner, data('a'), now, limits);
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.project.expiresAt.getTime()).toBe(now.getTime() + 7 * DAY);
      const saved = await methods.saveClipProject(
        first.project.id,
        owner,
        1,
        { title: 'again' },
        now,
        limits,
      );
      expect(saved.ok && saved.project.expiresAt.getTime()).toBe(now.getTime() + 7 * DAY);
    }
    expect((await methods.createClipProject(owner, data('b'), now, limits)).ok).toBe(true);
    expect(await methods.createClipProject(owner, data('c'), now, limits)).toEqual({
      ok: false,
      reason: 'limit',
    });
    expect(await methods.listClipProjects(owner, now, limits)).toHaveLength(2);
  });

  it('does not count an expired project against the limit', async () => {
    const past = new Date(Date.now() - 31 * DAY);
    await methods.createClipProject(owner, data('old'), past);
    expect(await methods.countClipProjects(owner)).toBe(0);
    expect(await methods.listClipProjects(owner)).toEqual([]);
  });

  it('answers null for another user and for an expired project', async () => {
    const made = await methods.createClipProject(owner, data());
    if (!made.ok) {
      throw new Error('create failed');
    }
    const { id } = made.project;
    expect(await methods.findClipProjectForUser(id, other)).toBeNull();
    expect(await methods.deleteClipProject(id, other)).toBe(false);
    expect(await methods.findClipProjectForUser(id, owner)).not.toBeNull();
    const later = new Date(Date.now() + (CLIP_PROJECT_TTL_DAYS + 1) * DAY);
    expect(await methods.findClipProjectForUser(id, owner, later)).toBeNull();
    expect(await methods.deleteClipProject(id, owner)).toBe(true);
  });

  it('lists without storyboards, newest first', async () => {
    const made = await methods.createClipProject(owner, data('first'));
    await methods.createClipProject(owner, data('second'));
    if (!made.ok) {
      throw new Error('create failed');
    }
    await methods.saveClipProject(made.project.id, owner, 1, {
      part: { index: 1, storyboard: { scenes: [] } },
    });
    const list = await methods.listClipProjects(owner);
    expect(list.map((p) => p.title)).toEqual(['first', 'second']);
    expect(list[0].parts[0].storyboard).toBeUndefined();
  });

  it('saves with the right version, bumps it and extends expiry', async () => {
    const start = new Date('2026-01-01T00:00:00Z');
    const made = await methods.createClipProject(owner, data(), start);
    if (!made.ok) {
      throw new Error('create failed');
    }
    const later = new Date('2026-01-10T00:00:00Z');
    const saved = await methods.saveClipProject(
      made.project.id,
      owner,
      1,
      { title: 'Renamed', part: { index: 2, storyboard: { scenes: [{ type: 'hook' }] } } },
      later,
    );
    expect(saved.ok).toBe(true);
    if (saved.ok) {
      expect(saved.project.version).toBe(2);
      expect(saved.project.title).toBe('Renamed');
      expect(saved.project.parts[1].status).toBe('drafted');
      expect(saved.project.parts[0].status).toBe('empty');
      expect(saved.project.expiresAt.getTime()).toBe(later.getTime() + CLIP_PROJECT_TTL_DAYS * DAY);
    }
  });

  it('answers conflict with the stored project when the version is old', async () => {
    const made = await methods.createClipProject(owner, data());
    if (!made.ok) {
      throw new Error('create failed');
    }
    await methods.saveClipProject(made.project.id, owner, 1, { title: 'A' });
    const stale = await methods.saveClipProject(made.project.id, owner, 1, { title: 'B' });
    expect(stale.ok).toBe(false);
    if (!stale.ok && stale.reason === 'conflict') {
      expect(stale.project.title).toBe('A');
      expect(stale.project.version).toBe(2);
    } else {
      throw new Error('expected a conflict');
    }
  });

  it("answers not_found when saving another user's project", async () => {
    const made = await methods.createClipProject(owner, data());
    if (!made.ok) {
      throw new Error('create failed');
    }
    expect(await methods.saveClipProject(made.project.id, other, 1, { title: 'x' })).toEqual({
      ok: false,
      reason: 'not_found',
    });
  });

  it('records a render on a part without changing the version', async () => {
    const made = await methods.createClipProject(owner, data());
    if (!made.ok) {
      throw new Error('create failed');
    }
    const updated = await methods.updateClipProjectPart(made.project.id, owner, 2, {
      status: 'rendering',
      jobId: 'job1',
    });
    expect(updated?.version).toBe(1);
    expect(updated?.parts[1]).toMatchObject({ status: 'rendering', jobId: 'job1' });
    expect(updated?.parts[0].status).toBe('empty');
    expect(
      await methods.updateClipProjectPart(made.project.id, other, 2, { status: 'done' }),
    ).toBeNull();
    expect(
      await methods.updateClipProjectPart(made.project.id, owner, 9, { status: 'done' }),
    ).toBeNull();
  });
});
