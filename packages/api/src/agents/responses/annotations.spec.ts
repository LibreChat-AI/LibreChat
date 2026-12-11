import {
  ChatModelStreamHandler,
  HandlerRegistry,
  Providers,
  StandardGraph,
  initializeModel,
} from '@librechat/agents';
import type { Response as ServerResponse } from 'express';
import type { ModelContent, ResponseEvent } from './types';
import {
  buildAggregatedResponse,
  createAggregatorEventHandlers,
  createResponseAggregator,
  createResponsesEventHandlers,
} from './service';
import { describeTextParts, restoreTextCitations } from './annotations';
import { createResponseTracker } from './handlers';

const annotation = {
  type: 'url_citation',
  url: 'https://example.org/source',
  title: 'Source',
  start_index: 0,
  end_index: 5,
};
const content = { type: 'output_text', text: 'Cited.', annotations: [annotation] };

function outputFixture() {
  const item = {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    content: [content],
    status: 'completed',
  };
  const response = {
    object: 'response',
    id: 'resp_provider',
    model: 'gpt-test',
    created_at: 1,
    status: 'completed',
    output: [item],
  };
  return [
    { type: 'response.created', response: { ...response, output: [], status: 'in_progress' } },
    {
      type: 'response.output_item.added',
      item: { ...item, content: [], status: 'in_progress' },
      output_index: 0,
    },
    {
      type: 'response.content_part.added',
      item_id: item.id,
      content_index: 0,
      output_index: 0,
      part: { ...content, text: '', annotations: [] },
    },
    {
      type: 'response.output_text.delta',
      item_id: item.id,
      content_index: 0,
      output_index: 0,
      delta: content.text,
    },
    {
      type: 'response.output_text.annotation.added',
      item_id: item.id,
      output_index: 0,
      content_index: 0,
      annotation_index: 0,
      annotation,
    },
    {
      type: 'response.output_text.done',
      item_id: item.id,
      content_index: 0,
      output_index: 0,
      text: content.text,
    },
    {
      type: 'response.content_part.done',
      item_id: item.id,
      output_index: 0,
      content_index: 0,
      part: content,
    },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response },
  ]
    .map((event, sequence_number) => `data: ${JSON.stringify({ ...event, sequence_number })}\n\n`)
    .join('');
}

it('preserves provider annotations through the pinned OpenAI adapter, SDK dispatch, SSE and JSON', async () => {
  const context = { responseId: 'resp_remote', model: 'agent_sdk', createdAt: 0 };
  const events: ResponseEvent[] = [];
  const stream = createResponsesEventHandlers({
    context,
    tracker: createResponseTracker(),
    res: {
      write(chunk: string) {
        if (chunk.startsWith('data: {')) events.push(JSON.parse(chunk.slice(6)));
      },
    } as ServerResponse,
  });
  const aggregator = createResponseAggregator();
  const json = createAggregatorEventHandlers(aggregator);
  const metadata = {
    run_id: 'sdk',
    thread_id: 'sdk_thread',
    langgraph_node: 'agent=agent_sdk',
    langgraph_step: 1,
  };
  const graph = new StandardGraph({
    runId: 'sdk',
    agents: [{ agentId: 'agent_sdk', provider: Providers.OPENAI }],
  });
  graph.config = { configurable: { run_id: 'sdk', thread_id: 'sdk_thread' } };
  graph.handlerRegistry = new HandlerRegistry();
  graph.handlerRegistry.register('on_message_delta', {
    handle(event, data) {
      stream.handlers.on_message_delta.handle(event, data);
      json.on_message_delta.handle(event, data);
    },
  });
  const fetch = jest.fn(
    async () => new Response(outputFixture(), { headers: { 'Content-Type': 'text/event-stream' } }),
  );
  const model = initializeModel({
    provider: Providers.OPENAI,
    clientOptions: {
      apiKey: 'fixture-key',
      model: 'gpt-test',
      useResponsesApi: true,
      streaming: true,
      configuration: { baseURL: 'https://fixture.invalid/v1', fetch },
    },
  });
  const sdk = new ChatModelStreamHandler();
  for await (const chunk of await model.stream('cite a source')) {
    await sdk.handle('on_chat_model_stream', { chunk }, metadata, graph);
  }
  expect(fetch).toHaveBeenCalledTimes(1);
  const result = stream.prepareStreamResponse();
  const expected = [{ type: 'message', content: [content] }];
  expect(result.output).toMatchObject(expected);
  expect(buildAggregatedResponse(context, aggregator).output).toMatchObject(expected);
  expect(
    events.filter((event) => event.type === 'response.output_text.annotation.added'),
  ).toMatchObject([{ output_index: 0, content_index: 0, annotation_index: 0, annotation }]);
  expect(events.filter((event) => event.type === 'response.content_part.done')).toMatchObject([
    { part: content },
  ]);
});

it('keeps interleaved text blocks and citation offsets independent, including delayed annotation-only chunks', () => {
  const context = { responseId: 'resp_parts', model: 'agent_sdk', createdAt: 0 };
  const aggregator = createResponseAggregator();
  const json = createAggregatorEventHandlers(aggregator);
  const events: ResponseEvent[] = [];
  const stream = createResponsesEventHandlers({
    context,
    tracker: createResponseTracker(),
    res: {
      write(chunk: string) {
        if (chunk.startsWith('data: {')) events.push(JSON.parse(chunk.slice(6)));
      },
    } as ServerResponse,
  });
  const send = (step: string, index: number, text: string, annotations: unknown[] = []) => {
    const data = { id: step, delta: { content: [{ type: 'text', index, text, annotations }] } };
    stream.handlers.on_message_delta.handle('on_message_delta', data);
    json.on_message_delta.handle('on_message_delta', data);
  };
  send('step1', 10, '😀 lead');
  send('step1', 11, 'B');
  send('step2', 10, 'C');
  send('step1', 10, ' tail');
  send('step1', 10, '', [annotation]);
  send('step1', 11, '', [
    {
      type: 'citation',
      source: 'file_citation',
      startIndex: 0,
      file_id: 'file-b',
      title: 'B.txt',
      secret: 'hidden',
    },
  ]);
  send('step1', 10, '', [
    annotation,
    {
      type: 'citation',
      source: 'container_file_citation',
      container_id: 'container',
      file_id: 'file',
      title: 'A.txt',
      startIndex: 0,
      endIndex: 1,
    },
    { type: 'citation', source: 'file_path', startIndex: 2, file_id: 'file-path' },
    { type: 'bogus', secret: 'hidden' },
    { type: 'url_citation', url: 17 },
  ]);
  const expected = [
    {
      type: 'message',
      content: [
        {
          type: 'output_text',
          text: '😀 lead tail',
          annotations: [
            annotation,
            annotation,
            {
              type: 'container_file_citation',
              container_id: 'container',
              file_id: 'file',
              filename: 'A.txt',
              start_index: 0,
              end_index: 1,
            },
            { type: 'file_path', file_id: 'file-path', index: 2 },
          ],
        },
        {
          type: 'output_text',
          text: 'B',
          annotations: [{ type: 'file_citation', file_id: 'file-b', filename: 'B.txt', index: 0 }],
        },
        { type: 'output_text', text: 'C', annotations: [] },
      ],
    },
  ];
  expect(stream.prepareStreamResponse().output).toMatchObject(expected);
  expect(buildAggregatedResponse(context, aggregator).output).toMatchObject(expected);
  expect(
    events
      .filter((event) => event.type === 'response.output_text.annotation.added')
      .map((event) => [event.content_index, event.annotation_index]),
  ).toEqual([
    [0, 0],
    [1, 0],
    [0, 1],
    [0, 2],
    [0, 3],
  ]);
  expect(JSON.stringify(events)).not.toContain('hidden');
});

it('restores citation ordinals across mixed output content and skips changed text', () => {
  const refusal = { type: 'refusal' as const, refusal: 'Declined' };
  const text = (value: string): ModelContent => ({
    type: 'output_text',
    text: value,
    annotations: [],
    logprobs: [],
  });
  const first = text('First');
  const cited = {
    ...content,
    type: 'output_text' as const,
    annotations: [{ ...annotation, type: 'url_citation' as const }],
    logprobs: [],
  };
  const saved = describeTextParts([refusal, first, refusal, cited]);
  expect(saved.citations?.[0].part).toBe(1);
  const restored = [refusal, first, refusal, text('Cited.')];
  restoreTextCitations(restored, saved.citations);
  expect(restored).toEqual([refusal, first, refusal, cited]);
  const changed = [refusal, first, refusal, text('Edited')];
  restoreTextCitations(changed, saved.citations);
  expect(changed[3]).toEqual(text('Edited'));
});
