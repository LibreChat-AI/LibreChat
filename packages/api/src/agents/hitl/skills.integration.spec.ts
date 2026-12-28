import mongoose from 'mongoose';
import { Readable } from 'stream';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import type { AllMethods } from '@librechat/data-schemas';
import type { Types } from 'mongoose';
import type { PrimeInvokedSkillsDeps } from '../skillFiles';
import { buildSkillPrimeContentParts } from '../skills';
import { createCodeApiUploadRegistry } from '~/utils';
import { primeInvokedSkills } from '../skillFiles';
import { primeResumeSkills } from './skills';

let mongo: MongoMemoryServer;
let methods: AllMethods;

const userId = new mongoose.Types.ObjectId().toString();
const uploadRegistry = createCodeApiUploadRegistry();

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  createModels(mongoose);
  await mongoose.connect(mongo.getUri());
  methods = createMethods(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

const skillCall = (skillName: string) => ({
  type: 'tool_call',
  tool_call: { id: `call-${skillName}`, name: 'skill', args: JSON.stringify({ skillName }) },
});

async function createSkill(name: string): Promise<Types.ObjectId> {
  const { skill } = await methods.createSkill({
    name,
    description: `${name} description`,
    body: `${name} body`,
    author: userId,
    authorName: 'Owner',
  });
  return skill._id as Types.ObjectId;
}

/** Primes with the real skill lookup; only the code-environment upload is faked. */
function primeWith(accessibleSkillIds: Types.ObjectId[]) {
  return (
    payload: Parameters<typeof primeInvokedSkills>[0]['payload'],
    skillNames: readonly string[],
  ) =>
    primeInvokedSkills({
      req: {
        user: { id: userId },
      } as unknown as PrimeInvokedSkillsDeps['req'],
      uploadRegistry,
      payload,
      skillNames,
      accessibleSkillIds,
      /* Access is narrowed by the ids here; the use check has its own table. */
      checkSkillUse: () => ({ user: async () => null, accept: async () => true }),
      codeEnvAvailable: true,
      getSkillByName: async (name, ids, options) => {
        const skill = await methods.getSkillByName(name, ids, options);
        return skill ? { ...skill, fileCount: 1 } : null;
      },
      listSkillFiles: async () => [
        {
          relativePath: 'scripts/run.sh',
          filename: 'run.sh',
          filepath: '/storage/run.sh',
          source: 's3',
          bytes: 4,
        },
      ],
      getStrategyFunctions: (() => ({
        getDownloadStream: async () => Readable.from(Buffer.from('echo')),
      })) as unknown as PrimeInvokedSkillsDeps['getStrategyFunctions'],
      batchUploadCodeEnvFiles: (async ({ id }: { id: string }) => ({
        storage_session_id: `session-${id}`,
        files: [{ fileId: `file-${id}`, filename: `skills/${id}/scripts/run.sh` }],
      })) as unknown as PrimeInvokedSkillsDeps['batchUploadCodeEnvFiles'],
    });
}

describe('primeResumeSkills against current skill access', () => {
  let ids: Record<'earlier' | 'revoked' | 'paused', Types.ObjectId>;

  beforeAll(async () => {
    ids = {
      earlier: await createSkill('earlier-skill'),
      revoked: await createSkill('revoked-skill'),
      paused: await createSkill('paused-skill'),
    };
  });

  /** The skill ids whose files reach the rebuilt graph's code session. */
  const primedSkillIds = (sessions: Awaited<ReturnType<typeof primeResumeSkills>>) =>
    (sessions?.get('execute_code')?.files ?? [])
      .map((file) => (file as { resource_id?: string }).resource_id)
      .sort();

  it("restores the branch's stored skills the user can still read, and the paused turn's", async () => {
    /** Access to `revoked-skill` was withdrawn while the turn was paused. */
    const sessions = await primeResumeSkills({
      seedContent: [skillCall('paused-skill')],
      skillNames: ['earlier-skill', 'revoked-skill'],
      prime: primeWith([ids.earlier, ids.paused]),
    });

    expect(primedSkillIds(sessions)).toEqual(
      [ids.earlier.toString(), ids.paused.toString()].sort(),
    );
  });

  it('keeps the user pick when a model-only skill has the same name', async () => {
    const name = 'same-name';
    const create = async (frontmatter: Record<string, boolean>) => {
      const { skill } = await methods.createSkill({
        name,
        description: 'A skill shared with the user',
        body: 'Instructions',
        author: new mongoose.Types.ObjectId().toString(),
        authorName: 'Owner',
        frontmatter,
      });
      return skill._id as Types.ObjectId;
    };
    const manual = await create({ 'disable-model-invocation': true });
    const automatic = await create({ 'user-invocable': false });
    const sessions = await primeResumeSkills({
      seedContent: buildSkillPrimeContentParts([{ name, body: 'Instructions' }], {
        runId: 'paused',
      }),
      prime: primeWith([manual, automatic]),
    });
    expect(primedSkillIds(sessions)).toEqual([manual.toString()]);
  });

  it("restores the paused turn's skills for a job paused without stored names", async () => {
    const sessions = await primeResumeSkills({
      seedContent: [skillCall('paused-skill')],
      skillNames: undefined,
      prime: primeWith([ids.earlier, ids.paused]),
    });

    expect(primedSkillIds(sessions)).toEqual([ids.paused.toString()]);
  });
});
