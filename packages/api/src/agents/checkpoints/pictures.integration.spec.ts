import { z } from 'zod';
import sharp from 'sharp';
import mongoose from 'mongoose';
import { tool } from '@langchain/core/tools';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { ChatGenerationChunk } from '@langchain/core/outputs';
import { askUserQuestion, FakeChatModel, Providers, Run } from '@librechat/agents';
import { AIMessageChunk, HumanMessage, ToolMessage } from '@librechat/agents/langchain/messages';
import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type { IState } from '@librechat/agents';
import { buildPictureResult, preparePicture } from '~/files/view';
import { resolveKeptPictures } from '~/agents/pictures';
import { LazyMongoSaver } from '../checkpointer';

/** Reads this many pictures one after the other, then asks, then reads two more. */
const BEFORE = 4;
const TOTAL = 6;
const config = {
  configurable: { thread_id: 'pictures', user_id: 'user' },
  version: 'v2' as const,
  streamMode: 'values',
};

let server: MongoMemoryServer;
beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
}, 60_000);
afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});
afterEach(async () => {
  await mongoose.connection.dropDatabase();
});

const block = z.object({ image_url: z.object({ url: z.string() }) });

/** The pictures of one request in order, as `index@width`. */
async function look(messages: BaseMessage[]): Promise<string[]> {
  const seen: string[] = [];
  for (const { content } of messages) {
    for (const part of Array.isArray(content) ? content : []) {
      const picture = block.safeParse(part);
      if (!picture.success) continue;
      const bytes = Buffer.from(picture.data.image_url.url.split(',')[1], 'base64');
      const { width } = await sharp(bytes).metadata();
      const { channels } = await sharp(bytes).stats();
      seen.push(`${Math.round(channels[0].mean / 20)}@${width}`);
    }
  }
  return seen;
}

class LookingModel extends FakeChatModel {
  constructor(private readonly requests: string[][]) {
    super({ responses: ['unused'] });
  }

  async *_streamResponseChunks(messages: BaseMessage[]): AsyncGenerator<ChatGenerationChunk> {
    this.requests.push(await look(messages));
    const done = messages.filter((message) => message instanceof ToolMessage).length;
    const name = done === BEFORE ? 'ask' : 'read_file';
    const picture = done > BEFORE ? done - 1 : done;
    const text = picture === TOTAL ? 'Done.' : '';
    yield new ChatGenerationChunk({
      text,
      message: new AIMessageChunk({
        content: text,
        ...(!text && {
          tool_call_chunks: [
            { id: `call-${done}`, name, args: JSON.stringify({ picture }), index: 0 },
          ],
        }),
      }),
    });
  }
}

const schema = z.object({ picture: z.number() });

const readFile = tool(
  async ({ picture }: z.infer<typeof schema>) => {
    const input = await sharp({
      create: {
        width: 300,
        height: 200,
        channels: 3,
        background: { r: picture * 20, g: 0, b: 0 },
      },
    })
      .png()
      .toBuffer();
    const prepared = await preparePicture(input, { longest: 2000, preview: true });
    if (!prepared.ok) throw new Error(prepared.error.code);
    const { content, artifact } = buildPictureResult(`${picture}.png`, prepared.value, true);
    return [content, artifact];
  },
  { name: 'read_file', description: 'Read', schema, responseFormat: 'content_and_artifact' },
);

/** A server whose settings keep the pictures, or an older one that shows each once. */
function answering(requests: string[][], asks: boolean) {
  const ask = tool(async () => (asks ? String(askUserQuestion({ question: 'May I?' })) : 'yes'), {
    name: 'ask',
    description: 'Ask',
    schema,
  });
  return async (keeps: boolean) => {
    const pictures = keeps ? resolveKeptPictures(undefined) : undefined;
    const run = await Run.create<IState>({
      runId: `run-${Math.random()}`,
      humanInTheLoop: { enabled: true },
      skipCleanup: true,
      returnContent: true,
      graphConfig: {
        type: 'standard',
        compileOptions: {
          checkpointer: new LazyMongoSaver({
            client: mongoose.connection.getClient() as unknown as ConstructorParameters<
              typeof LazyMongoSaver
            >[0]['client'],
            dbName: mongoose.connection.db!.databaseName,
            checkpointCollectionName: 'agent_checkpoints',
            checkpointWritesCollectionName: 'agent_checkpoint_writes',
            ttl: 3600,
            pictures,
          }),
        },
        agents: [
          {
            agentId: 'agent',
            provider: Providers.ANTHROPIC,
            clientOptions: { modelName: 'unused', apiKey: 'unused' },
            graphTools: [readFile, ask],
            keepArtifacts: pictures,
          },
        ],
      },
    });
    run.Graph!.overrideModel = new LookingModel(requests) as never;
    return run;
  };
}

async function play(asks: boolean, before: boolean, after: boolean): Promise<string[][]> {
  const requests: string[][] = [];
  const build = answering(requests, asks);
  const run = await build(before);
  await run.processStream({ messages: [new HumanMessage('Compare them.')] }, config);
  if (asks) {
    const [pending] = run.getInterrupt()?.pendingInterrupts ?? [];
    expect(requests).toHaveLength(BEFORE + 1);
    await (await build(after)).resume({ [String(pending.interruptId)]: { answer: 'yes' } }, config);
  }
  expect(requests).toHaveLength(TOTAL + 2);
  return requests;
}

describe('a run that looked at pictures and waits for an answer', () => {
  it('shows its model the same pictures as a run that never waited', async () => {
    const straight = await play(false, true, true);

    expect(straight[BEFORE]).toEqual(['0@300', '1@300', '2@300', '3@300']);
    expect(straight[TOTAL]).toEqual(['0@200', '1@200', '2@300', '3@300', '4@300']);
    expect(await play(true, true, true)).toEqual(straight);
  });

  it.each([
    ['an older server continues', true, false, []],
    ['a newer server continues', false, true, ['0@200', '1@200', '2@200', '3@200']],
  ])('goes on when %s', async (_name, before, after, seen) => {
    const requests = await play(true, before, after);

    expect(requests[BEFORE + 1]).toEqual(seen);
    expect(requests[TOTAL]).toContain('4@300');
  });
});
