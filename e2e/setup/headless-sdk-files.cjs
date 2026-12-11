const { createRemoteSdkServer } = require('@librechat/api/sdk');
const { FakeChatModel } = require('@librechat/agents');
const { ChatGenerationChunk } = require('@langchain/core/outputs');
const { AIMessageChunk } = require('@langchain/core/messages');
const { setTimeout: delay } = require('node:timers/promises');

function matrixModel(proof, files, signal) {
  const model = new FakeChatModel({ responses: [''] });
  model.bindTools = () => model;
  model._streamResponseChunks = async function* (messages) {
    const raw = messages.findLast((m) => m.getType() === 'human')?.content;
    const prompt = Array.isArray(raw)
      ? raw.map((p) => (typeof p === 'string' ? p : (p?.text ?? ''))).join('')
      : raw;
    const lastTool = messages.findLast((m) => m.getType() === 'tool');
    const tool = prompt === 'E2E_MATRIX_WORKER_TOOL';
    if (tool && !lastTool) {
      yield new ChatGenerationChunk({
        text: '',
        message: new AIMessageChunk({
          content: '',
          tool_call_chunks: [
            {
              name: 'calculator',
              id: 'call_matrix_calc',
              index: 0,
              args: JSON.stringify({ input: '4800 + 19' }),
            },
          ],
        }),
      });
      return;
    }
    const match =
      typeof prompt === 'string' &&
      /^E2E_SLOW_REPLY:matrix-(registered-worker-[0-9a-f-]{36})$/.exec(prompt);
    if (match) {
      process.stdout.write('started ' + match[1] + '\n');
      signal.addEventListener('abort', () => process.stdout.write('cancelled ' + match[1] + '\n'), {
        once: true,
      });
    }
    const text = proof + ':' + (tool ? JSON.stringify(lastTool?.content) : files || 'empty');
    yield new ChatGenerationChunk({
      text,
      message: new AIMessageChunk({
        content: text,
        usage_metadata: { input_tokens: 17, output_tokens: 5, total_tokens: 22 },
      }),
    });
    if (match) await delay(20000, undefined, { signal });
  };
  return model;
}
const { createMinimalRun } = require('../../examples/sdk-runtime/minimal.cjs');

const runtime = createRemoteSdkServer({
  runtimeId: process.env.SDK_RUNTIME_ID ?? 'remote-example',
  secret: process.env.SDK_RUNTIME_SECRET,
  authorize: (identity) => identity.agentId === process.env.SDK_RUNTIME_AGENT_ID,
  async createRun(input) {
    const run = await createMinimalRun(input);
    if (input.hostModel) {
      process.stdout.write('bound host model ' + input.identity.runId + '\n');
      return run;
    }
    const files = input.hostFiles;
    if (!files) throw Error('Expected an authorized host file service');
    const contents = [];
    for (const reference of files.sources) {
      const chunks = [];
      for await (const chunk of files.read(reference, input.signal)) chunks.push(chunk);
      contents.push(Buffer.concat(chunks).toString('utf8'));
    }
    process.stdout.write(
      'accepted ' + JSON.stringify({ runId: input.identity.runId, files: contents.length }) + '\n',
    );
    run.Graph.overrideModel = matrixModel(
      process.env.SDK_RUNTIME_PROOF,
      contents.join(','),
      input.signal,
    );
    return run;
  },
  onError: () => console.error('SDK file fixture failed'),
});
runtime.server.listen(Number(process.env.SDK_RUNTIME_PORT), '127.0.0.1', () =>
  console.log('worker ready'),
);
process.once('SIGTERM', () => void runtime.close().then(() => process.exit(0)));
