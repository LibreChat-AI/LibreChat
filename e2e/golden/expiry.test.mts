import { golden, setup } from './harness.mts';
import { received } from './remote.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/** An approval nobody gives. Its window is short here, so it has a server of its own. */
const harness = setup({ approvalSeconds: 3 });
const chat = new Chat(harness);

golden(
  harness,
  'chat/approval-expired',
  async (run) => {
    const agent = await run.agent('main', { tools: ['guarded_mcp_plain'] });
    run.script('main', { tools: [{ name: 'guarded_mcp_plain', args: { value: 'one' } }] });
    const started = await chat.start(chat.turn(agent, 'Use the tool'));
    const stream = await chat.follow(started);
    const paused = await chat.paused(started);
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    const resumed = await chat.post('/api/agents/chat/resume', {
      endpoint: 'agents',
      agent_id: agent,
      conversationId: started.conversation,
      generationCreatedAt: started.createdAt,
      actionId: text(paused.body, 'pendingAction', 'actionId'),
      decisions: [{ tool_call_id: 'call_golden_101_1', decision: 'approve' }],
    });
    await stream.ended;
    return { paused: at(paused.body, 'pendingAction'), resumed, ...received(stream) };
  },
  { done: () => chat.idle() },
);
