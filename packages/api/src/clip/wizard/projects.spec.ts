import type { ClipProjectRecord } from '@librechat/data-schemas';
import type { ClipProjectStore, WizardLlm } from './index';
import type { ServerRequest } from '~/types';
import { createClipWizard } from './index';

const ENV = {
  REMOTION_SERVICE_URL: 'http://remotion:3200',
  REMOTION_SERVICE_TOKEN: 't'.repeat(40),
};

const config = {
  config: { clipTools: { wizard: { enabled: true, access: 'everyone' } } },
  modelSpecs: {
    list: [
      {
        name: 'fast',
        label: 'Fast',
        group: 'Gemini',
        preset: { endpoint: 'OpenRouter', model: 'google/fast' },
      },
    ],
  },
  endpoints: {
    custom: [
      {
        name: 'OpenRouter',
        apiKey: 'sk-test',
        baseURL: 'https://openrouter.ai/api/v1',
        models: { default: ['x'] },
        priceMultiplier: 1,
      },
    ],
  },
};

const board = {
  title: 'Part',
  lang: 'en',
  scenes: [{ type: 'hook', duration_sec: 3, headline: 'H', narration: 'Hello world' }],
};

/** An in-memory stand-in for the data-schemas methods, which have their own database tests. */
function fakeStore(max = 20): { store: ClipProjectStore; rows: ClipProjectRecord[] } {
  const rows: ClipProjectRecord[] = [];
  const find = (id: string, user: string) =>
    rows.find((row) => row.id === id && row.user === user) ?? null;
  const store: ClipProjectStore = {
    listClipProjects: async (user) => rows.filter((row) => row.user === user),
    countClipProjects: async (user) => rows.filter((row) => row.user === user).length,
    createClipProject: async (user, data) => {
      if (rows.filter((row) => row.user === user).length >= max) {
        return { ok: false, reason: 'limit' };
      }
      const row = {
        ...data,
        id: `p${rows.length + 1}`,
        user,
        continuity: data.continuity ?? '',
        version: 1,
        expiresAt: new Date(Date.now() + 1e9),
      } as ClipProjectRecord;
      rows.push(row);
      return { ok: true, project: row };
    },
    findClipProjectForUser: async (id, user) => find(id, user),
    saveClipProject: async (id, user, version, patch) => {
      const row = find(id, user);
      if (!row) {
        return { ok: false, reason: 'not_found' };
      }
      if (row.version !== version) {
        return { ok: false, reason: 'conflict', project: row };
      }
      Object.assign(row, { ...(patch.title ? { title: patch.title } : {}), version: version + 1 });
      return { ok: true, project: row };
    },
    updateClipProjectPart: async (id, user, index, update, continuity) => {
      const row = find(id, user);
      const part = row?.parts.find((candidate) => candidate.index === index);
      if (!row || !part) {
        return null;
      }
      Object.assign(part, update);
      if (continuity !== undefined) {
        row.continuity = continuity;
      }
      return row;
    },
    deleteClipProject: async (id, user) => {
      const at = rows.findIndex((row) => row.id === id && row.user === user);
      if (at < 0) {
        return false;
      }
      rows.splice(at, 1);
      return true;
    },
  };
  return { store, rows };
}

const req = (user: string, body: unknown = {}, params: Record<string, string> = {}) =>
  ({ user: { id: user }, config, body, params }) as unknown as ServerRequest;

const code = (reply: { body: unknown }) => (reply.body as { error?: { code: string } }).error?.code;

function setup(answers: string[] = [], max = 20) {
  const { store, rows } = fakeStore(max);
  const seen: string[] = [];
  const queue = [...answers];
  const llm: WizardLlm = {
    run: async (_req, _config, _model, job) => {
      seen.push([job.system, ...job.turns.map((turn) => turn.content)].join('\n'));
      const parsed = job.parse(queue.shift() ?? '');
      return parsed.ok
        ? { ok: true, value: parsed.value, credits: 3 }
        : { ok: false, code: 'provider_failed' };
    },
  } as WizardLlm;
  const findMediaJob = jest.fn(async () => null);
  const wizard = createClipWizard({
    createMediaJob: jest.fn(),
    countPendingMediaJobs: jest.fn(async () => 0),
    findBalanceByUser: async () => ({ packId: 'starter' }),
    loadImage: jest.fn(async () => null),
    loadAudio: jest.fn(async () => null),
    llm,
    projects: store,
    findMediaJob,
    env: ENV,
  } as never);
  return { wizard, rows, seen, findMediaJob };
}

const SERIES = JSON.stringify({
  title: 'Solar',
  parts: [
    { title: 'Sun', outline: 'Where the energy comes from' },
    { title: 'Panels', outline: 'How panels work' },
  ],
});

describe('clip projects endpoints', () => {
  it('plans a series, then drafts part 2 from the summary of part 1', async () => {
    const { wizard, seen } = setup([
      SERIES,
      JSON.stringify({ storyboard: board }),
      JSON.stringify({ storyboard: board }),
    ]);
    const made = await wizard.projects.series(
      req('u1', { topic: 'solar power', parts: 2, modelId: 'fast' }),
    );
    expect(made.status).toBe(200);
    const id = (made.body as { project: { id: string } }).project.id;
    const first = await wizard.projects.draft(req('u1', { modelId: 'fast' }, { id, n: '1' }));
    expect(first.status).toBe(200);
    const second = await wizard.projects.draft(req('u1', { modelId: 'fast' }, { id, n: '2' }));
    expect(second.status).toBe(200);
    expect(seen[2]).toContain('part 2 of 2');
    expect(seen[2]).toContain('Part 1: Hello world');
    const read = await wizard.projects.read(req('u1', {}, { id }));
    const project = (read.body as { project: { parts: { status: string }[] } }).project;
    expect(project.parts.map((part) => part.status)).toEqual(['drafted', 'drafted']);
  });

  it('answers 404 for another user on read, save, draft, delete and render', async () => {
    const { wizard } = setup([JSON.stringify({ storyboard: board })]);
    const made = await wizard.projects.create(
      req('owner', { title: 'T', source: 'topic text', storyboard: board }),
    );
    const id = (made.body as { project: { id: string } }).project.id;
    const other = (params: Record<string, string>, body: unknown = {}) =>
      req('intruder', body, params);
    expect((await wizard.projects.read(other({ id }))).status).toBe(404);
    expect((await wizard.projects.save(other({ id }, { version: 1, title: 'x' }))).status).toBe(
      404,
    );
    expect((await wizard.projects.draft(other({ id, n: '1' }, { modelId: 'fast' }))).status).toBe(
      404,
    );
    expect((await wizard.projects.remove(other({ id }))).status).toBe(404);
    const render = await wizard.render(
      req('intruder', { storyboard: board, project: { id, part: 1 } }),
    );
    expect(render.status).toBe(404);
    expect((await wizard.projects.list(req('intruder'))).body).toEqual({ projects: [] });
    expect((await wizard.projects.read(req('owner', {}, { id }))).status).toBe(200);
  });

  it('refuses the project over the limit before paying for a series', async () => {
    const { wizard, seen } = setup([SERIES]);
    for (let i = 0; i < 20; i++) {
      await wizard.projects.create(req('u1', { title: `T${i}`, source: 'topic text' }));
    }
    const again = await wizard.projects.create(req('u1', { title: 'U', source: 'topic text' }));
    expect(again.status).toBe(409);
    expect(code(again)).toBe('project_limit');
    const series = await wizard.projects.series(
      req('u1', { topic: 'solar', parts: 2, modelId: 'fast' }),
    );
    expect(code(series)).toBe('project_limit');
    expect(seen).toHaveLength(0);
  });

  it('takes the project limit from clipTools.wizard.projects', async () => {
    const { wizard, seen } = setup([SERIES]);
    const small = (user: string, body: unknown = {}) =>
      ({
        user: { id: user },
        config: {
          ...config,
          config: {
            clipTools: {
              wizard: {
                enabled: true,
                access: 'everyone',
                projects: { maxPerUser: 2, retentionDays: 5 },
              },
            },
          },
        },
        body,
        params: {},
      }) as unknown as ServerRequest;
    await wizard.projects.create(small('u2', { title: 'A', source: 'topic text' }));
    await wizard.projects.create(small('u2', { title: 'B', source: 'topic text' }));
    const series = await wizard.projects.series(
      small('u2', { topic: 'solar', parts: 2, modelId: 'fast' }),
    );
    expect(code(series)).toBe('project_limit');
    expect(seen).toHaveLength(0);
  });

  it('answers version_conflict when saving from an old version', async () => {
    const { wizard } = setup();
    const made = await wizard.projects.create(req('u1', { title: 'T', source: 'topic text' }));
    const id = (made.body as { project: { id: string } }).project.id;
    expect((await wizard.projects.save(req('u1', { version: 1, title: 'A' }, { id }))).status).toBe(
      200,
    );
    const stale = await wizard.projects.save(req('u1', { version: 1, title: 'B' }, { id }));
    expect(stale.status).toBe(409);
    expect(code(stale)).toBe('version_conflict');
  });

  it('carries the project tone into a part draft', async () => {
    const { wizard, seen } = setup([JSON.stringify({ storyboard: board })]);
    const made = await wizard.projects.create(
      req('u1', {
        title: 'T',
        source: 'topic text',
        storyboard: board,
        settings: { toneId: 'news' },
      }),
    );
    const id = (made.body as { project: { id: string } }).project.id;
    await wizard.projects.draft(req('u1', { modelId: 'fast' }, { id, n: '1' }));
    expect(seen[0]).toContain('Narration tone: news');
  });

  it('refuses to render a part that is already rendering', async () => {
    const { wizard, rows } = setup();
    const made = await wizard.projects.create(
      req('u1', { title: 'T', source: 'topic text', storyboard: board }),
    );
    const id = (made.body as { project: { id: string } }).project.id;
    Object.assign(rows[0].parts[0], { status: 'rendering', jobId: 'job9' });
    const reply = await wizard.render(
      req('u1', { storyboard: board, settings: {}, project: { id, part: 1 } }),
    );
    expect(code(reply)).toBe('busy');
  });

  it('refreshes a rendering part from its job on read', async () => {
    const { wizard, rows, findMediaJob } = setup();
    const made = await wizard.projects.create(
      req('u1', { title: 'T', source: 'topic text', storyboard: board }),
    );
    const id = (made.body as { project: { id: string } }).project.id;
    Object.assign(rows[0].parts[0], { status: 'rendering', jobId: 'job9' });
    findMediaJob.mockResolvedValueOnce({ status: 'completed', file_id: 'f1' } as never);
    const read = await wizard.projects.read(req('u1', {}, { id }));
    const part = (read.body as { project: { parts: { status: string; fileId?: string }[] } })
      .project.parts[0];
    expect(part).toMatchObject({ status: 'done', fileId: 'f1' });
    expect(findMediaJob).toHaveBeenCalledWith('job9', 'u1');
  });

  it("deletes the owner's project", async () => {
    const { wizard, rows } = setup();
    const made = await wizard.projects.create(req('u1', { title: 'T', source: 'topic text' }));
    const id = (made.body as { project: { id: string } }).project.id;
    expect((await wizard.projects.remove(req('u1', {}, { id }))).status).toBe(200);
    expect(rows).toHaveLength(0);
  });
});
