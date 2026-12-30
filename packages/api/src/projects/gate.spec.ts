import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import { PermissionBits, PrincipalType, ResourceType } from 'librechat-data-provider';
import type { AllMethods } from '@librechat/data-schemas';
import { resolveChatProjectContext } from './context';
import { projectReaderFor } from './access';

const root = path.resolve(__dirname, '../../../..');
const SOURCES = ['api', 'packages/api/src', 'packages/data-schemas/src'];
const SKIPPED = new Set(['node_modules', 'dist', '__tests__', 'test', 'coverage']);

function sources(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return SKIPPED.has(entry.name) ? [] : sources(target);
    }
    return /\.(ts|js)$/.test(entry.name) && !/\.(spec|test|d)\.(ts|js)$/.test(entry.name)
      ? [target]
      : [];
  });
}

/**
 * `checkProjectAccess` decides who may open a project. A new lookup that asks the collection or
 * the owner-only method directly either locks members out or lets strangers in, so each file that
 * does is listed here with its reason.
 */
describe('every project lookup goes through the access rule', () => {
  const files = SOURCES.flatMap((source) => sources(path.join(root, source)));
  const using = (pattern: RegExp) =>
    files
      .filter((file) => pattern.test(fs.readFileSync(file, 'utf8')))
      .map((file) => path.relative(root, file).split(path.sep).join('/'))
      .sort();

  it('reads the collection only in known places', () => {
    expect(using(/models\.ChatProject\b|model(<[^>]*>)?\(\s*'ChatProject'/)).toEqual([
      // Edits by owner, and the owner's list
      'packages/data-schemas/src/methods/chatProject.ts',
      // The access rule
      'packages/data-schemas/src/methods/chatProjectAccess.ts',
      // Another owner, and what managing projects shows of somebody's
      'packages/data-schemas/src/methods/chatProjectOwner.ts',
      // Owner conversation-stat reconciliation
      'packages/data-schemas/src/methods/chatProjectStats.ts',
      // Takes deleted files out of every project that refers to them
      'packages/data-schemas/src/methods/file.ts',
      // Finds which files a project still holds; shows nobody anything
      'packages/data-schemas/src/methods/retentionFiles.ts',
      'packages/data-schemas/src/models/chatProject.ts',
    ]);
  });

  it('uses the owner-only lookup and the raw grant only where listed', () => {
    expect(using(/\bgetOwnedChatProject\b/)).toEqual([
      'packages/data-schemas/src/methods/chatProject.ts',
    ]);
    expect(using(/\bgetChatProjectGrant\(/)).toEqual([
      'packages/api/src/projects/access.ts',
      'packages/data-schemas/src/methods/chatProjectAccess.ts',
    ]);
  });

  it('lets only files of an authorized project be searched in the name of their owner', () => {
    expect(using(/\bmarkProjectFile\(/)).toEqual([
      // Files of the project resolved for this turn
      'packages/api/src/agents/initialize.ts',
      'packages/api/src/files/rag/owner.ts',
    ]);
  });
});

describe('project reads when a message starts', () => {
  let server: InstanceType<typeof MongoMemoryServer>;
  let methods: AllMethods;
  const owner = new mongoose.Types.ObjectId().toString();
  const member = {
    id: new mongoose.Types.ObjectId().toString(),
    role: 'USER',
    idOnTheSource: null,
  };

  beforeAll(async () => {
    server = await MongoMemoryServer.create();
    Object.assign(mongoose.models, createModels(mongoose));
    methods = createMethods(mongoose);
    await mongoose.connect(server.getUri());
  });

  afterAll(async () => {
    mongoose.set('debug', false);
    await mongoose.disconnect();
    await server?.stop();
  });

  async function start(user: { id: string }, requestedProjectId: string | null) {
    const reads: string[] = [];
    mongoose.set('debug', (collection: string, method: string) => {
      /** Models may still be building their indexes in the background. */
      if (/^(find|aggregate|count|distinct)/.test(method)) {
        reads.push(`${collection}.${method}`);
      }
    });
    const context = await resolveChatProjectContext(
      { userId: user.id, requestedProjectId, resolvedConversation: null, includeResources: false },
      {
        getConvo: methods.getConvo,
        getProjectFiles: methods.getProjectFiles,
        getChatProject: projectReaderFor(user, methods),
      },
    );
    mongoose.set('debug', false);
    return { context, reads };
  }

  it('adds none for no project or an own one, and only the grant for a shared one', async () => {
    const project = await methods.createChatProject(owner, {
      name: 'Shared',
      instructions: 'Be brief',
    });
    const id = String(project._id);
    expect((await start({ id: owner }, null)).reads).toEqual([]);

    const own = await start({ id: owner }, id);
    expect(own.reads).toEqual(['chatprojects.findOne']);
    expect(own.context?.instructions).toBe('Be brief');

    await expect(start(member, id)).rejects.toThrow('Project context unavailable');
    await methods.grantPermission(
      PrincipalType.USER,
      member.id,
      ResourceType.PROJECT,
      id,
      PermissionBits.VIEW,
    );
    const shared = await start(member, id);
    expect(shared.reads).toEqual(['chatprojects.findOne', 'groups.find', 'aclentries.find']);
    expect(shared.context?.instructions).toBe('Be brief');
  });
});
