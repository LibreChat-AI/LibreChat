import { Providers, getChatModelClass } from '@librechat/agents';
import { formatResponseMessages } from './continuation';
import { convertInputToMessages } from './service';

it.each([undefined, 'fc_existing'])(
  'replays a caller tool result to a strict provider (%s)',
  async (id) => {
    const fetch = async (_request: RequestInfo | URL, init?: RequestInit) => {
      const { input } = JSON.parse(String(init?.body));
      const call = input[2];
      const valid =
        input.length === 4 &&
        input[0]?.content?.[0]?.type === 'input_text' &&
        input[0]?.content?.[0]?.text === 'Check the status' &&
        input[1]?.content?.[0]?.type === 'input_text' &&
        input[1]?.content?.[0]?.text === 'Use the lookup tool' &&
        call?.type === 'function_call' &&
        call.name === 'lookup' &&
        call.call_id === 'c1' &&
        (id ? call.id === id : /^fc_[a-f0-9]{32}$/.test(call.id)) &&
        input[3]?.type === 'function_call_output' &&
        input[3]?.call_id === call.call_id &&
        input[3]?.output === 'ready';
      if (!valid) {
        return Response.json({ error: { message: 'Invalid Responses input' } }, { status: 400 });
      }
      return Response.json({
        id: 'resp_test',
        object: 'response',
        status: 'completed',
        output: [
          {
            id: 'msg_test',
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'Ready', annotations: [] }],
          },
        ],
      });
    };
    const Chat = getChatModelClass(Providers.OPENAI);
    const model = new Chat({
      model: 'gpt-4o-mini',
      apiKey: 'test-only',
      useResponsesApi: true,
      maxRetries: 0,
      configuration: { baseURL: 'https://provider.invalid/v1', fetch },
    });
    const { messages } = formatResponseMessages(
      convertInputToMessages([
        { role: 'user', content: 'Check the status' },
        { type: 'message', role: 'user', content: 'Use the lookup tool' },
        {
          type: 'function_call',
          ...(id && { id }),
          call_id: 'c1',
          name: 'lookup',
          arguments: '{}',
        },
        { type: 'function_call_output', call_id: 'c1', output: 'ready' },
      ]),
      new Set(['lookup']),
    );
    await expect(model.invoke(messages)).resolves.toMatchObject({
      content: [expect.objectContaining({ type: 'text', text: 'Ready' })],
    });
  },
);
