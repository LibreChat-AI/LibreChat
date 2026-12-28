import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods, tenantStorage } from '@librechat/data-schemas';
import { AccessRoleIds, ListingErrorCodes, getMarketplaceConfig } from 'librechat-data-provider';
import type { TMarketplaceConfigInput } from 'librechat-data-provider';
import type { AllMethods } from '@librechat/data-schemas';
import type { PublishContext, PublishService } from './service';
import { createPromptKind, createSkillKind, createKindRegistry } from '../kinds';
import { createPublishService } from './service';

const SECRET = 'sk-proj-abcdefghijklmnopqrstuvwxyz0123456789';
const author = new Types.ObjectId();
const user = { id: author.toString(), role: 'USER' };

let server: MongoMemoryServer;
let db: AllMethods;
let service: PublishService;
let shareable: boolean;
let grants: Array<Record<string, unknown>>;
let failGrant: boolean;
let fileText: Map<string, Buffer>;
let tenantId: string;
let config: TMarketplaceConfigInput;

const inTenant = <T>(fn: () => Promise<T>, id = tenantId) =>
  tenantStorage.run({ tenantId: id }, fn);

function context(overrides: Partial<PublishContext> = {}): PublishContext {
  return {
    req: {} as PublishContext['req'],
    user,
    config: getMarketplaceConfig({ enabled: true, ...config }),
    ...overrides,
  };
}

async function createPrompt(name = 'Release notes writer', prompt = 'Summarize the changes.') {
  const PromptGroup = mongoose.models.PromptGroup;
  const Prompt = mongoose.models.Prompt;
  const groupId = new Types.ObjectId();
  const promptDoc = await Prompt.create({ groupId, author, prompt, type: 'text' });
  await PromptGroup.create({
    _id: groupId,
    name,
    category: 'writing',
    author,
    authorName: 'Author',
    productionId: promptDoc._id,
  });
  return groupId.toString();
}

async function createSkill(
  fields: Record<string, unknown> = {},
  files: Record<string, string> = {},
) {
  const { skill } = await db.createSkill({
    name: 'code-review',
    description: 'Reviews a diff for correctness problems.',
    body: 'Read the diff and report defects.',
    author,
    authorName: 'Author',
    tenantId,
    ...fields,
  } as Parameters<AllMethods['createSkill']>[0]);
  for (const [path, text] of Object.entries(files)) {
    const buffer = Buffer.from(text, 'utf8');
    fileText.set(path, buffer);
    await db.upsertSkillFile({
      skillId: skill._id,
      relativePath: path,
      file_id: `file-${path}`,
      filename: path,
      filepath: `/uploads/${path}`,
      source: 'local',
      mimeType: 'text/plain',
      bytes: buffer.length,
      author,
      tenantId,
    });
  }
  return skill._id.toString();
}

/** Builds every model's indexes before the first test, which outlasts the default hook timeout on a busy host. */
beforeAll(async () => {
  process.env.TENANT_ISOLATION_STRICT = 'true';
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  db = createMethods(mongoose);
  await Promise.all(Object.values(mongoose.models).map((model) => model.init()));
}, 60_000);

afterAll(async () => {
  delete process.env.TENANT_ISOLATION_STRICT;
  await mongoose.disconnect();
  await server?.stop();
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  tenantId = `tenant-${new Types.ObjectId().toString()}`;
  shareable = true;
  grants = [];
  failGrant = false;
  fileText = new Map();
  config = { moderation: { autoApprove: ['prompt', 'skill'] } };
  service = createPublishService({
    applyAudience: async () => false,
    db,
    kinds: createKindRegistry([
      createPromptKind({
        getPromptGroup: (filter) => db.getPromptGroup(filter),
      }),
      createSkillKind({
        getSkillById: (id) => db.getSkillById(id),
        listSkillFiles: (id) => db.listSkillFiles(id),
        readSkillFile: async (_req, file) => fileText.get(file.relativePath) ?? Buffer.alloc(0),
      }),
    ]),
    checkPermission: async () => shareable,
    grantPermission: async (params) => {
      if (failGrant) {
        throw new Error('grant failed');
      }
      grants.push(params);
    },
  });
});

describe('publishing a prompt', () => {
  it('approves the first version at once, makes the author owner and stamps search tokens', async () => {
    const result = await inTenant(async () => {
      const id = await createPrompt();
      return service.first(context(), { source: { type: 'promptGroup', id } });
    });
    expect(result).toMatchObject({
      ok: true,
      value: {
        version: 1,
        reviewState: 'approved',
        listingState: 'published',
        slug: 'release-notes-writer',
      },
    });
    expect(grants).toEqual([
      expect.objectContaining({ accessRoleId: AccessRoleIds.LISTING_OWNER, principalId: user.id }),
    ]);
    const listing = await inTenant(
      async () =>
        await mongoose.models.Listing.findOne()
          .select('+nameTokens')
          .lean<Record<string, unknown>>(),
    );
    expect(listing).toMatchObject({ state: 'published', latestVersion: 1 });
    expect(listing?.publishedAt).toBeInstanceOf(Date);
    expect(listing?.nameTokens).toContain('release');
  });

  it('answers a dry run with the preview and stores nothing', async () => {
    const result = await inTenant(async () => {
      const id = await createSkill(
        { frontmatter: { 'allowed-tools': ['Read'] } },
        { 'notes/guide.md': 'hello' },
      );
      return service.first(context(), { source: { type: 'skill', id }, dryRun: true });
    });
    expect(result).toMatchObject({
      ok: true,
      preview: {
        dryRun: true,
        card: expect.objectContaining({ name: expect.any(String) }),
        capabilities: expect.arrayContaining(['allowedTools:Read']),
        files: [{ path: 'notes/guide.md', size: 5 }],
      },
    });
    const counts = await inTenant(async () => ({
      listings: await mongoose.models.Listing.countDocuments(),
      versions: await mongoose.models.ListingVersion.countDocuments(),
    }));
    expect(counts).toEqual({ listings: 0, versions: 0 });
    expect(grants).toEqual([]);
  });

  it('answers 409 with the existing listing for a second publish of the same source', async () => {
    const result = await inTenant(async () => {
      const id = await createPrompt();
      const firstResult = await service.first(context(), { source: { type: 'promptGroup', id } });
      const again = await service.first(context(), { source: { type: 'promptGroup', id } });
      return { firstResult, again };
    });
    expect(result.again).toEqual({
      ok: false,
      error: {
        code: ListingErrorCodes.ALREADY_LISTED,
        listingId: 'value' in result.firstResult ? result.firstResult.value.listingId : '',
      },
    });
  });

  it('resumes its own ownerless draft when the owner grant failed on the first try', async () => {
    failGrant = true;
    const result = await inTenant(async () => {
      const id = await createPrompt();
      const source = { type: 'promptGroup', id };
      await expect(service.first(context(), { source })).rejects.toThrow('grant failed');
      failGrant = false;
      return service.first(context(), { source });
    });
    expect(result).toMatchObject({ ok: true, value: { listingState: 'published' } });
    expect(grants).toHaveLength(1);
  });

  it('blocks a changelog that carries a secret', async () => {
    const result = await inTenant(async () => {
      const id = await createPrompt();
      return service.first(context(), {
        source: { type: 'promptGroup', id },
        changelog: 'key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH',
      });
    });
    expect(result).toMatchObject({ ok: false, error: { code: ListingErrorCodes.SECRET_DETECTED } });
  });

  it('refuses a prompt carrying hidden tag characters', async () => {
    const result = await inTenant(async () => {
      const id = await createPrompt(
        'Notes',
        `Summarize the changes.${String.fromCodePoint(0xe0041)}`,
      );
      return service.first(context(), { source: { type: 'promptGroup', id } });
    });
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: ListingErrorCodes.SECRET_DETECTED,
        findings: [expect.objectContaining({ rule: 'hidden-characters' })],
      },
    });
  });

  it('reuses the pending version when the same submission is sent again', async () => {
    const state = await inTenant(async () => {
      const id = await createPrompt();
      const created = await service.first(context(), { source: { type: 'promptGroup', id } });
      const listingId = 'value' in created ? created.value.listingId : '';
      /** Updates go to a moderator, so a resubmission finds the first one still pending. */
      config = { moderation: { autoApprove: [] } };
      const once = await service.next(context(), listingId, { changelog: 'Tidier wording' });
      const again = await service.next(context(), listingId, { changelog: 'Tidier wording' });
      const pending = await mongoose.models.ListingVersion.countDocuments({
        listingId,
        'review.state': 'pending',
      });
      return { once, again, pending };
    });
    expect(state.once).toMatchObject({ ok: true, value: { version: 2 } });
    expect('value' in state.again && state.again.value.versionId).toBe(
      'value' in state.once && state.once.value.versionId,
    );
    expect(state.pending).toBe(1);
  });

  it('refuses an update that renames the listing to a reserved name', async () => {
    const result = await inTenant(async () => {
      const id = await createPrompt();
      const created = await service.first(context(), { source: { type: 'promptGroup', id } });
      const listingId = 'value' in created ? created.value.listingId : '';
      return service.next(context(), listingId, { card: { name: 'Official LibreChat Notes' } });
    });
    expect(result).toMatchObject({ ok: false, error: { code: ListingErrorCodes.NAME_RESERVED } });
  });

  it('refuses a user without SHARE on the source and stores nothing', async () => {
    shareable = false;
    const result = await inTenant(async () => {
      const id = await createPrompt();
      return service.first(context(), { source: { type: 'promptGroup', id } });
    });
    expect(result).toMatchObject({ ok: false, error: { code: ListingErrorCodes.FORBIDDEN } });
    expect(await inTenant(async () => await mongoose.models.Listing.countDocuments())).toBe(0);
  });
});

describe('provenance and promotion', () => {
  it('lets only the source author publish it, and not an installed copy', async () => {
    const result = await inTenant(async () => {
      const mine = await createPrompt();
      const copy = await createPrompt('Installed copy');
      await mongoose.models.PromptGroup.updateOne(
        { _id: copy },
        { $set: { marketplace: { listingId: new Types.ObjectId(), disabled: false } } },
      );
      return {
        other: await service.first(context({ user: { id: new Types.ObjectId().toString() } }), {
          source: { type: 'promptGroup', id: mine },
        }),
        copy: await service.first(context(), { source: { type: 'promptGroup', id: copy } }),
      };
    });
    expect(result.other).toMatchObject({ ok: false, error: { code: ListingErrorCodes.FORBIDDEN } });
    expect(result.copy).toMatchObject({
      ok: false,
      error: { code: ListingErrorCodes.FIELD_UNSUPPORTED },
    });
  });

  it('queues content a removed listing carried, and a version of a promoted listing', async () => {
    const result = await inTenant(async () => {
      const id = await createPrompt();
      const first = await service.first(context(), { source: { type: 'promptGroup', id } });
      const listingId = 'value' in first ? first.value.listingId : '';
      await mongoose.models.Listing.updateOne({ _id: listingId }, { $set: { promoted: true } });
      await mongoose.models.Prompt.updateOne({ groupId: id }, { $set: { prompt: 'Changed.' } });
      const promoted = await service.next(context(), listingId, {});
      await mongoose.models.Listing.updateOne({ _id: listingId }, { $set: { state: 'removed' } });
      await mongoose.models.PromptGroup.deleteMany({});
      const again = await createPrompt();
      const reissued = await service.first(context(), {
        source: { type: 'promptGroup', id: again },
      });
      return { first, promoted, reissued };
    });
    expect(result.first).toMatchObject({ ok: true, value: { reviewState: 'approved' } });
    expect(result.promoted).toMatchObject({ ok: true, value: { reviewState: 'pending' } });
    expect(result.reissued).toMatchObject({ ok: true, value: { reviewState: 'pending' } });
  });

  it('queues a new version whose content a removed listing carried', async () => {
    const result = await inTenant(async () => {
      const mine = await createPrompt();
      const first = await service.first(context(), { source: { type: 'promptGroup', id: mine } });
      const listingId = 'value' in first ? first.value.listingId : '';
      const other = await createPrompt(undefined, 'Shared text.');
      const carried = await service.first(context(), {
        source: { type: 'promptGroup', id: other },
      });
      const carriedId = 'value' in carried ? carried.value.listingId : '';
      await mongoose.models.Listing.updateOne({ _id: carriedId }, { $set: { state: 'removed' } });
      await mongoose.models.Prompt.updateOne(
        { groupId: mine },
        { $set: { prompt: 'Shared text.' } },
      );
      return service.next(context(), listingId, {});
    });
    expect(result).toMatchObject({ ok: true, value: { reviewState: 'pending' } });
  });
});

describe('publishing a skill', () => {
  const publish = async (id: string) => {
    const source = { type: 'skill', id };
    const review = await service.first(context(), { source, dryRun: true });
    return service.first(context(), {
      source,
      acknowledgeWarnings: true,
      ...('preview' in review ? { previewDigest: review.preview.digest } : {}),
    });
  };

  it('queues a version that widens capabilities and approves one that does not', async () => {
    const outcome = await inTenant(async () => {
      const id = await createSkill(
        { frontmatter: { 'allowed-tools': ['Read'] } },
        { 'notes.md': 'plain notes' },
      );
      const first = await publish(id);
      const listingId = 'value' in first ? first.value.listingId : '';
      const update = async (fields: Record<string, unknown>) => {
        await mongoose.models.Skill.updateOne({ _id: id }, { $set: fields });
        return service.next(context(), listingId, {});
      };
      return {
        first,
        body: await update({ body: 'Read the diff twice.' }),
        tool: await update({ allowedTools: ['Read', 'Bash'] }),
        always: await update({ alwaysApply: true }),
        listing: await mongoose.models.Listing.findById(listingId).lean<Record<string, unknown>>(),
      };
    });
    expect(outcome.first).toMatchObject({
      ok: true,
      value: { reviewState: 'approved', capabilities: ['allowedTools:Read', 'modelInvocation'] },
    });
    expect(outcome.body).toMatchObject({
      ok: true,
      value: { version: 2, reviewState: 'approved' },
    });
    expect(outcome.tool).toMatchObject({ ok: true, value: { version: 3, reviewState: 'pending' } });
    expect(outcome.always).toMatchObject({
      ok: true,
      value: { version: 4, reviewState: 'pending' },
    });
    expect(outcome.listing).toMatchObject({ state: 'published', latestVersion: 2 });
  });

  it('queues a first version whose kind reports a cross-domain OAuth host, even under autoApprove', async () => {
    const prompt = createPromptKind({ getPromptGroup: (filter) => db.getPromptGroup(filter) });
    const flagged = createPublishService({
      applyAudience: async () => false,
      db,
      kinds: createKindRegistry([
        { ...prompt, capabilities: () => ['oauthMismatch:login.evil.example.org'] },
      ]),
      checkPermission: async () => true,
      grantPermission: async () => undefined,
    });
    const result = await inTenant(async () => {
      const id = await createPrompt();
      return flagged.first(context(), { source: { type: 'promptGroup', id } });
    });
    expect(result).toMatchObject({
      ok: true,
      value: { reviewState: 'pending', capabilities: ['oauthMismatch:login.evil.example.org'] },
    });
  });

  it('queues a version whose inspection reveals a cross-domain OAuth host, and keeps what it found', async () => {
    const revealed = ['oauthMismatch:login.other.example.org'];
    const checked = createPublishService({
      applyAudience: async () => false,
      db,
      kinds: createKindRegistry([
        createPromptKind({ getPromptGroup: (filter) => db.getPromptGroup(filter) }),
      ]),
      beforeApprove: async () => Object.assign(async () => undefined, { capabilities: revealed }),
      checkPermission: async () => true,
      grantPermission: async () => undefined,
    });
    const result = await inTenant(async () => {
      const id = await createPrompt();
      return checked.first(context(), { source: { type: 'promptGroup', id } });
    });
    expect(result).toMatchObject({
      ok: true,
      value: { reviewState: 'pending', capabilities: revealed },
    });
    const stored = await inTenant(async () =>
      mongoose.models.ListingVersion.findOne({}).lean<{ capabilities: string[] }>().exec(),
    );
    expect(stored?.capabilities).toEqual(expect.arrayContaining(revealed));
  });

  it('releases an approval whose baseline moved and approves against the current one', async () => {
    const outcome = await inTenant(async () => {
      const id = await createSkill({ frontmatter: { 'allowed-tools': ['Read'] } });
      const first = await publish(id);
      const listingId = 'value' in first ? first.value.listingId : '';
      await mongoose.models.Skill.updateOne(
        { _id: id },
        { $set: { allowedTools: ['Read', 'Bash'] } },
      );
      const queued = await service.next(context(), listingId, {});
      const versionId = 'value' in queued ? queued.value.versionId : '';
      const stale = await db.approveListingVersion({
        listingId,
        versionId,
        baseline: new mongoose.Types.ObjectId().toString(),
      });
      const review = await mongoose.models.ListingVersion.findById(versionId).lean<{
        review: { state: string };
      }>();
      const current = 'value' in first ? first.value.versionId : '';
      return {
        stale,
        state: review?.review.state,
        fresh: await db.approveListingVersion({ listingId, versionId, baseline: current }),
      };
    });
    expect(outcome.stale).toEqual({ ok: false, code: 'baseline_changed' });
    expect(outcome.state).toBe('pending');
    expect(outcome.fresh).toMatchObject({ ok: true, listing: { latestVersion: 2 } });
  });

  it('refuses a new version when the latest approved version row is missing', async () => {
    const { outcome, stored } = await inTenant(async () => {
      const id = await createSkill();
      const first = await publish(id);
      const listingId = 'value' in first ? first.value.listingId : '';
      await mongoose.models.ListingVersion.deleteMany({ listingId });
      return {
        outcome: await service.next(context(), listingId, {}),
        stored: await mongoose.models.ListingVersion.countDocuments({ listingId }),
      };
    });
    expect(outcome).toMatchObject({ ok: false, error: { code: 'LISTING_BASELINE_MISSING' } });
    expect(stored).toBe(0);
  });

  it('hard-blocks a secret in the body or a file with the field path and never the value', async () => {
    const results = await inTenant(async () => {
      const inBody = await createSkill({ name: 'leaky-body', body: `Use key ${SECRET}` });
      const inFile = await createSkill(
        { name: 'leaky-file' },
        { 'scripts/run.sh': `curl https://user:hunter2@example.com` },
      );
      return [await publish(inBody), await publish(inFile)];
    });
    expect(results[0]).toMatchObject({
      ok: false,
      error: {
        code: ListingErrorCodes.SECRET_DETECTED,
        findings: [{ path: 'payload.body', rule: 'api-key' }],
      },
    });
    expect(results[1]).toMatchObject({
      ok: false,
      error: {
        code: ListingErrorCodes.SECRET_DETECTED,
        findings: [{ path: 'files.scripts/run.sh', rule: 'url-credentials' }],
      },
    });
    expect(JSON.stringify(results)).not.toContain(SECRET);
    expect(JSON.stringify(results)).not.toContain('hunter2');
    expect(await inTenant(async () => await mongoose.models.Listing.countDocuments())).toBe(0);
  });

  it('lists high-entropy warnings and stores nothing until they are acknowledged', async () => {
    const random = 'Zk3pQ9vLx2Wm7RtY5bNc8HdF4gJs6AaE1uOi0';
    const results = await inTenant(async () => {
      const id = await createSkill({ body: `Token like ${random}` });
      const source = { type: 'skill', id };
      const review = await service.first(context(), { source, dryRun: true });
      const previewDigest = 'preview' in review ? review.preview.digest : undefined;
      return [
        await service.first(context(), { source }),
        await service.first(context(), { source, acknowledgeWarnings: true }),
        await service.first(context(), { source, acknowledgeWarnings: true, previewDigest }),
      ];
    });
    expect(results[0]).toMatchObject({
      ok: false,
      error: {
        code: ListingErrorCodes.WARNINGS_UNACKNOWLEDGED,
        findings: [{ path: 'payload.body', rule: 'high-entropy' }],
      },
    });
    expect(results[1]).toMatchObject({
      ok: false,
      error: { code: ListingErrorCodes.PREVIEW_CHANGED },
    });
    expect(results[2]).toMatchObject({ ok: true });
  });

  it('rejects a publish whose source changed after the preview and stores nothing', async () => {
    const result = await inTenant(async () => {
      const id = await createSkill();
      const source = { type: 'skill', id };
      const review = await service.first(context(), { source, dryRun: true });
      await mongoose.models.Skill.updateOne(
        { _id: id },
        { $set: { body: 'Changed after review.' } },
      );
      return service.first(context(), {
        source,
        previewDigest: 'preview' in review ? review.preview.digest : undefined,
      });
    });
    expect(result).toMatchObject({ ok: false, error: { code: ListingErrorCodes.PREVIEW_CHANGED } });
    expect(await inTenant(async () => await mongoose.models.Listing.countDocuments())).toBe(0);
  });

  it('scans the card the author submits, not only the payload', async () => {
    const result = await inTenant(async () => {
      const id = await createSkill();
      return service.first(context(), {
        source: { type: 'skill', id },
        card: { summary: `Use ${SECRET}` },
      });
    });
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: ListingErrorCodes.SECRET_DETECTED,
        findings: [{ path: 'card.summary', rule: 'api-key' }],
      },
    });
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it('applies the configured bundled file cap', async () => {
    config = { ...config, skills: { maxFiles: 1 } };
    const result = await inTenant(async () => {
      const id = await createSkill({}, { 'a.md': 'a', 'b.md': 'b' });
      return publish(id);
    });
    expect(result).toMatchObject({
      ok: false,
      error: { code: ListingErrorCodes.VERSION_TOO_LARGE },
    });
  });

  it('refuses a binary file with a stable code', async () => {
    const result = await inTenant(async () => {
      const id = await createSkill({}, { 'assets/logo.dat': 'x' });
      fileText.set('assets/logo.dat', Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02, 0x00]));
      return publish(id);
    });
    expect(result).toMatchObject({
      ok: false,
      error: { code: ListingErrorCodes.BINARY_FILE },
    });
  });
});

describe('limits and boundaries', () => {
  it('refuses past maxListingsPerUser and maxVersionsPerDay', async () => {
    config = { publish: { maxListingsPerUser: 1, maxVersionsPerDay: 2 } };
    const results = await inTenant(async () => {
      const a = await createPrompt('First prompt');
      const b = await createPrompt('Second prompt');
      const created = await service.first(context(), { source: { type: 'promptGroup', id: a } });
      const listingId = 'value' in created ? created.value.listingId : '';
      return {
        second: await service.first(context(), { source: { type: 'promptGroup', id: b } }),
        version2: await service.next(context(), listingId, {}),
        version3: await service.next(context(), listingId, {}),
      };
    });
    expect(results.second).toMatchObject({
      ok: false,
      error: { code: ListingErrorCodes.LIMIT_REACHED },
    });
    expect(results.version2).toMatchObject({ ok: true, value: { version: 2 } });
    expect(results.version3).toMatchObject({
      ok: false,
      error: { code: ListingErrorCodes.LIMIT_REACHED },
    });
  });

  it('applies maxVersionsPerDay when resuming its own draft', async () => {
    config = { publish: { maxVersionsPerDay: 1 } };
    failGrant = true;
    const result = await inTenant(async () => {
      const draft = { type: 'promptGroup', id: await createPrompt('Draft prompt') };
      await expect(service.first(context(), { source: draft })).rejects.toThrow('grant failed');
      failGrant = false;
      const other = { type: 'promptGroup', id: await createPrompt('Other prompt') };
      await service.first(context(), { source: other });
      return service.first(context(), { source: draft });
    });
    expect(result).toMatchObject({ ok: false, error: { code: ListingErrorCodes.LIMIT_REACHED } });
  });

  it('keeps tenants apart for sources and listings, and stops versions once the source is deleted', async () => {
    const other = `other-${tenantId}`;
    const state = await inTenant(async () => {
      const id = await createPrompt();
      const created = await service.first(context(), { source: { type: 'promptGroup', id } });
      return { id, listingId: 'value' in created ? created.value.listingId : '' };
    });
    const foreign = await inTenant(
      async () => ({
        source: await service.first(context(), { source: { type: 'promptGroup', id: state.id } }),
        version: await service.next(context(), state.listingId, {}),
      }),
      other,
    );
    expect(foreign.source).toMatchObject({
      ok: false,
      error: { code: ListingErrorCodes.SOURCE_UNAVAILABLE },
    });
    expect(foreign.version).toMatchObject({
      ok: false,
      error: { code: ListingErrorCodes.NOT_FOUND },
    });

    const afterDelete = await inTenant(async () => {
      await db.deletePromptGroup({ _id: state.id });
      return service.next(context(), state.listingId, {});
    });
    expect(afterDelete).toMatchObject({
      ok: false,
      error: { code: ListingErrorCodes.SOURCE_UNAVAILABLE },
    });
  });
});
