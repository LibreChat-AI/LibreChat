const { createRemoteSdkServer } = require('@librechat/agents/runtime');
const { FakeChatModel } = require('@librechat/agents');
const {
  Annotation,
  StateGraph,
  START,
  END,
  messagesStateReducer,
} = require('@langchain/langgraph');
const { createMinimalRun } = require('../../examples/sdk-runtime/minimal.cjs');

const runtime = createRemoteSdkServer({
  runtimeId: 'remote-example',
  secret: process.env.SDK_RUNTIME_SECRET,
  authorize: (identity) => identity.agentId === process.env.SDK_RUNTIME_AGENT_ID,
  async createRun(input) {
    const run = await createMinimalRun(input);
    const answer = run.graphRunnable;
    const state = Annotation.Root({
      messages: Annotation({ reducer: messagesStateReducer, default: () => [] }),
      runStepState: Annotation({ reducer: (_previous, current) => current }),
    });
    run.graphRunnable = new StateGraph(state)
      .addNode('read', async () => {
        const files = input.hostFiles;
        if (!files) throw Error('Expected an authorized host file service');
        const contents = [];
        for (const reference of files.sources) {
          const chunks = [];
          for await (const chunk of files.read(reference, input.signal)) chunks.push(chunk);
          contents.push(Buffer.concat(chunks).toString('utf8'));
        }
        process.stdout.write(
          'accepted ' +
            JSON.stringify({ runId: input.identity.runId, files: contents.length }) +
            '\n',
        );
        run.Graph.overrideModel = new FakeChatModel({
          responses: [process.env.SDK_RUNTIME_PROOF + ':' + (contents.join(',') || 'empty')],
        });
        return {};
      })
      .addNode('respond', answer)
      .addEdge(START, 'read')
      .addEdge('read', 'respond')
      .addEdge('respond', END)
      .compile(input.compileOptions);
    return run;
  },
  onError: () => console.error('SDK file fixture failed'),
});
runtime.server.listen(Number(process.env.SDK_RUNTIME_PORT), '127.0.0.1', () =>
  console.log('worker ready'),
);
process.once('SIGTERM', () => void runtime.close().then(() => process.exit(0)));
