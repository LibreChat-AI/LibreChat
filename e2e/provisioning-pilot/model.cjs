/** Deterministic model only: every tool still runs through the production host. */
module.exports = (run, context) => {
  const user = [...context.messages].reverse().find((message) => message.getType() === 'human');
  const text = typeof user?.content === 'string' ? user.content : '';
  const match = /^BYOM_ACCEPTANCE:(\w+)$/.exec(text);
  const operation = match?.[1];
  const calls = {
    readInstructions: ['read_file', { path: 'workspace/AGENTS.md' }],
    providers: ['bash_tool', { command: 'provision providers --json' }],
    plan: ['bash_tool', { command: 'node tasks/plan.ts' }],
    readPlan: ['read_file', { path: 'workspace/tasks/plan.json' }],
    mutate: ['bash_tool', { command: 'node tasks/mutate.ts' }],
  };
  const call = calls[operation];
  if (!call) {
    run.Graph.overrideTestModel(['Acceptance model ready.'], 5);
    return;
  }
  run.Graph.overrideTestModel(['', 'Acceptance tool invocation finished.'], 5, [
    {
      id: `call_provisioning_pilot_${operation}_${user.id}`,
      name: call[0],
      args: call[1],
      type: 'tool_call',
    },
  ]);
};
