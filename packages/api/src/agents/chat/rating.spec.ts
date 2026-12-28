import http from 'node:http';
import { once } from 'node:events';
import { toolRatingSchema } from 'librechat-data-provider';
import type { AddressInfo } from 'node:net';
import { createChatRater } from './rating';

type Client = Parameters<typeof createChatRater>[0];
type Methods = Parameters<typeof createChatRater>[2];

describe('the rater of a chat turn', () => {
  const none = { cut_off: 0, nothing_relevant: 0, only_part: 0, wrong_target: 0, other: 0 };
  const answers = {
    delivered: {
      type: 'choice',
      choice: 'yes',
      confidence: 0.9,
      probabilities: { yes: 0.9, partly: 0.1, no: 0 },
    },
    why: {
      type: 'choice',
      choice: 'delivered',
      confidence: 1,
      probabilities: { delivered: 1, ...none },
    },
  };
  let onRequest = jest.fn();
  const server = http.createServer((req, res) => {
    req.resume().on('end', () => {
      onRequest();
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ answers, usage: { input_tokens: 100, output_tokens: 0 } }));
    });
  });
  beforeAll(async () => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });
  beforeEach(() => {
    onRequest = jest.fn();
  });

  const call = (id: string) => ({
    id,
    stepId: 'step-' + id,
    name: 'find',
    args: '{"intent":"Finding it"}',
    output: 'Found it',
  });

  function setup() {
    const toolRating = toolRatingSchema.parse({
      enabled: true,
      provider: 'typesafe',
      apiKey: 'test-key',
      price: 1,
      baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    });
    const agents = { toolRating };
    const config = { config: { endpoints: { agents } }, endpoints: { agents } };
    const client = {
      user: 'user-1',
      conversationId: 'convo-1',
      responseMessageId: 'answer-1',
      options: { req: { user: { id: 'user-1' }, body: {}, config } },
      contentParts: [
        undefined,
        {
          type: 'tool_call',
          tool_call: { id: 'earlier', stepId: 'step-earlier', rating: { verdict: 'yes' } },
        },
      ],
    } as unknown as Client;
    const methods = {
      getValueKey: () => undefined,
      getMultiplier: () => 1,
      getCacheMultiplier: () => null,
      addToolRating: jest.fn(async () => true),
      bulkInsertTransactions: jest.fn(async () => undefined),
      updateBalance: jest.fn(),
      spendTokens: jest.fn(),
      spendStructuredTokens: jest.fn(),
    };
    const rater = createChatRater(
      client,
      new AbortController().signal,
      methods as unknown as Methods,
    )!;
    return { client, methods, rater };
  }

  it('keeps and charges a rating that comes after the client was cleared', async () => {
    const { client, methods, rater } = setup();
    onRequest.mockImplementation(() => {
      rater.finish(false);
      Object.assign(client, {
        options: null,
        user: null,
        conversationId: null,
        contentParts: null,
      });
    });
    await rater.rate(call('late'), jest.fn());
    expect(methods.addToolRating).toHaveBeenCalledWith({
      userId: 'user-1',
      messageId: 'answer-1',
      conversationId: 'convo-1',
      toolCallId: 'late',
      stepId: 'step-late',
      rating: { verdict: 'yes', probability: 0.9 },
    });
    expect(methods.bulkInsertTransactions).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          user: 'user-1',
          rawAmount: -100,
          context: 'tool-rating',
          conversationId: 'convo-1',
        }),
      ]),
    );
  });

  it('does not rate a call again that the answer holds a rating for', async () => {
    const { rater } = setup();
    await rater.rate(call('earlier'), jest.fn());
    expect(onRequest).not.toHaveBeenCalled();
  });
});
