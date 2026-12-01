import mongoose from 'mongoose';
import { Readable } from 'stream';
import { Constants } from 'librechat-data-provider';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import type { AllMethods } from '@librechat/data-schemas';
import type { Types } from 'mongoose';
import type { PrimeInvokedSkillsDeps } from '../skillFiles';
import { primeResumeSkills, startBranchSkillRead } from './skills';
import { createCodeApiUploadRegistry } from '~/utils';
import { primeInvokedSkills } from '../skillFiles';

let mongo: MongoMemoryServer;
let methods: AllMethods;

const userId = new mongoose.Types.ObjectId().toString();
const conversationId = 'convo-skills';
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

async function saveTurn(
  messageId: string,
  parentMessageId: string,
  isCreatedByUser: boolean,
  skills: string[] = [],
) {
  await mongoose.models.Message.create({
    messageId,
    parentMessageId,
    conversationId,
    user: userId,
    isCreatedByUser,
    text: isCreatedByUser ? 'question' : '',
    content: skills.map(skillCall),
  });
}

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
        app: { locals: { codeApiUploadRegistry: uploadRegistry } },
      } as unknown as PrimeInvokedSkillsDeps['req'],
      payload,
      skillNames,
      accessibleSkillIds,
      codeEnvAvailable: true,
      getSkillByName: async (name, ids) => {
        const skill = await methods.getSkillByName(name, ids);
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

describe('primeResumeSkills against stored branches and current access', () => {
  let ids: Record<'earlier' | 'revoked' | 'sibling' | 'paused', Types.ObjectId>;

  beforeAll(async () => {
    ids = {
      earlier: await createSkill('earlier-skill'),
      revoked: await createSkill('revoked-skill'),
      sibling: await createSkill('sibling-skill'),
      paused: await createSkill('paused-skill'),
    };
    /*
     * u1 ─ a1 (earlier, revoked) ─ u2   <- the paused turn's user message
     *  └─ a1b (sibling)
     */
    await saveTurn('u1', Constants.NO_PARENT, true);
    await saveTurn('a1', 'u1', false, ['earlier-skill', 'revoked-skill']);
    await saveTurn('u2', 'a1', true);
    await saveTurn('a1b', 'u1', false, ['sibling-skill']);
  });

  /** The skill ids whose files reach the rebuilt graph's code session. */
  const primedSkillIds = (sessions: Awaited<ReturnType<typeof primeResumeSkills>>) =>
    (sessions?.get('execute_code')?.files ?? [])
      .map((file) => (file as { resource_id?: string }).resource_id)
      .sort();

  it('restores earlier branch skills the user can still read, and the paused reply skills', async () => {
    const accessible = [ids.earlier, ids.sibling, ids.paused];
    const sessions = await primeResumeSkills({
      seedContent: [skillCall('paused-skill')],
      branchSkillNames: startBranchSkillRead(
        { conversationId, userId, leafId: 'u2' },
        methods.getMessages,
      ),
      prime: primeWith(accessible),
    });

    expect(primedSkillIds(sessions)).toEqual(
      [ids.earlier.toString(), ids.paused.toString()].sort(),
    );
  });

  it('keeps the paused reply skills when the history read fails', async () => {
    const sessions = await primeResumeSkills({
      seedContent: [skillCall('paused-skill')],
      branchSkillNames: startBranchSkillRead({ conversationId, userId, leafId: 'u2' }, () =>
        Promise.reject(new Error('read failed')),
      ),
      prime: primeWith([ids.earlier, ids.paused]),
    });

    expect(primedSkillIds(sessions)).toEqual([ids.paused.toString()]);
  });

  it("does not read another user's messages for the same conversation id", async () => {
    const sessions = await primeResumeSkills({
      seedContent: [],
      branchSkillNames: startBranchSkillRead(
        { conversationId, userId: new mongoose.Types.ObjectId().toString(), leafId: 'u2' },
        methods.getMessages,
      ),
      prime: primeWith([ids.earlier, ids.sibling, ids.paused]),
    });

    expect(sessions).toBeUndefined();
  });
});
