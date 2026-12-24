import JSZip from 'jszip';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import type { AllMethods } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { ImportSkillDeps } from '../import';
import { createImportHandler } from '../import';

type ImportRequest = Parameters<ReturnType<typeof createImportHandler>>[0];

let server: MongoMemoryServer;
let db: AllMethods;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  db = createMethods(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
});

async function upload(originalname: string, flags: string[]) {
  const content = ['---', 'name: flagged', 'description: demo', ...flags, '---', 'Body.'].join(
    '\n',
  );
  let buffer: Buffer = Buffer.from(content);
  if (originalname.endsWith('.zip')) {
    const zip = new JSZip();
    zip.file('SKILL.md', content);
    buffer = await zip.generateAsync({ type: 'nodebuffer' });
  }
  const author = new Types.ObjectId();
  const req = {
    user: { id: author.toString(), _id: author },
    file: { originalname, buffer },
  } as unknown as ImportRequest;
  const res = { statusCode: 200, body: undefined as unknown };
  const response = Object.assign(res, {
    status: (code: number) => Object.assign(res, { statusCode: code }),
    json: (body: unknown) => Object.assign(res, { body }),
  }) as unknown as Response;
  const deps = {
    createSkill: db.createSkill,
    getSkillById: db.getSkillById,
    grantPermission: async () => undefined,
  } as unknown as ImportSkillDeps;

  await createImportHandler(deps)(req, response);
  const stored = await mongoose.models.Skill.findOne({ author }).lean();
  return { status: res.statusCode, body: res.body, stored };
}

describe('skill import invocation flags', () => {
  it.each(['SKILL.md', 'skill.zip'])('stores the flags a %s upload declares', async (file) => {
    const { status, stored } = await upload(file, [
      'always-apply: true',
      'user-invocable: false',
      'disable-model-invocation: true',
      'code-env-references: true',
    ]);

    expect(status).toBe(201);
    expect(stored).toMatchObject({
      alwaysApply: true,
      userInvocable: false,
      disableModelInvocation: true,
      frontmatter: { 'code-env-references': true },
    });
  });

  it('reads a quoted boolean and treats an empty flag as undeclared', async () => {
    const { status, stored } = await upload('SKILL.md', [
      'user-invocable: "false"',
      'disable-model-invocation:',
    ]);

    expect(status).toBe(201);
    expect(stored).toMatchObject({ userInvocable: false, disableModelInvocation: false });
  });

  it.each(['user-invocable', 'code-env-references'])(
    'rejects a %s that is not a boolean and creates nothing',
    async (flag) => {
      const { status, body, stored } = await upload('skill.zip', [`${flag}: yes`]);

      expect(status).toBe(400);
      expect(body).toMatchObject({ issues: [{ field: `frontmatter.${flag}` }] });
      expect(stored).toBeNull();
    },
  );
});
