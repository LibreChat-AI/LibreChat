import http from 'node:http';
import { once } from 'node:events';
import { logger } from '@librechat/data-schemas';
import { toolRatingSchema } from 'librechat-data-provider';
import type { ToolRating, TToolRating } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { AddressInfo } from 'node:net';
import type { RunRaterOptions } from './run';
import type { RatedCall } from './evidence';
import { createRunRater } from './run';

type Reply = (res: http.ServerResponse) => void;

const choice = (name: string, options: Record<string, number>) => ({
  type: 'choice',
  choice: name,
  confidence: 0.9,
  probabilities: options,
});
const delivered = (name: string, yes: number) =>
  choice(name, { yes, partly: (1 - yes) / 2, no: (1 - yes) / 2 });
const why = (name: string) =>
  choice(name, {
    delivered: 0,
    cut_off: 0,
    nothing_relevant: 0,
    only_part: 0,
    wrong_target: 0,
    other: 0,
    [name]: 1,
  });
const answer =
  (answers: object): Reply =>
  (res) => {
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        model: 'jev-test',
        answers,
        usage: { input_tokens: 100, output_tokens: 1 },
      }),
    );
  };

const good = answer({ delivered: delivered('yes', 0.96), why: why('delivered') });

describe('the rater of a run', () => {
  let reply: Reply = good;
  let baseURL = '';
  const requests: Array<{
    key?: string;
    body: { state: Record<string, string>; questions: object };
  }> = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      requests.push({ key: req.headers.authorization, body: JSON.parse(body) });
      reply(res);
    });
  });

  beforeAll(async () => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/rate`;
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });
  let warnings: jest.SpyInstance;
  beforeEach(() => {
    requests.length = 0;
    reply = good;
    warnings = jest.spyOn(logger, 'warn').mockReturnValue(logger);
  });
  afterEach(() => {
    warnings.mockRestore();
    jest.useRealTimers();
  });

  function setup(
    settings: Partial<TToolRating> = {},
    options: Partial<RunRaterOptions> = {},
    app: Partial<AppConfig> = {},
  ) {
    const toolRating = toolRatingSchema.parse({
      enabled: true,
      provider: 'typesafe',
      apiKey: 'test-key',
      baseURL,
      ...settings,
    });
    const agents = { toolRating };
    const appConfig = { config: { endpoints: { agents } }, endpoints: { agents }, ...app };
    const stop = new AbortController();
    const shown: ToolRating[] = [];
    const charge = jest.fn(async () => undefined);
    const save = jest.fn(async () => true);
    const rater = createRunRater({
      save,
      charge,
      isTemporary: false,
      signal: stop.signal,
      getValueKey: () => undefined,
      appConfig: appConfig as AppConfig,
      ...options,
    });
    const rate = (call: Partial<RatedCall> = {}) =>
      rater!.rate(
        {
          id: 'call_1',
          stepId: 'step_1',
          name: 'find_ticket',
          args: '{"intent":"Finding the printer ticket","query":"printer"}',
          output: 'Ticket 12: printer is out of paper',
          ...call,
        },
        (rating) => shown.push(rating),
      );
    return { rater, rate, stop, shown, charge, save };
  }

  it('shows the service what the call was for and what it gave, and passes its answer on', async () => {
    const { rate, shown } = setup();
    await rate();
    expect(requests).toEqual([
      {
        key: 'Bearer test-key',
        body: expect.objectContaining({
          state: {
            tool: 'find_ticket',
            input: '{"query":"printer"}',
            intent: 'Finding the printer ticket',
            output: 'Ticket 12: printer is out of paper',
            facts: 'The output has 34 characters. The agent got all. All is shown.',
          },
        }),
      },
    ]);
    expect(Object.keys(requests[0].body.questions)).toEqual(['delivered', 'why']);
    expect(shown).toEqual([{ verdict: 'yes', probability: 0.96 }]);
  });

  it('gives the reason for a doubtful call only', async () => {
    const { rate, shown } = setup();
    reply = answer({ delivered: delivered('partly', 0.2), why: why('only_part') });
    await rate();
    reply = answer({ delivered: delivered('yes', 0.8), why: why('other') });
    await rate({ stepId: 'step_2' });
    expect(shown).toEqual([
      { verdict: 'partly', probability: 0.2, reason: 'only_part' },
      { verdict: 'yes', probability: 0.8 },
    ]);
  });

  it.each<[string, string, string | undefined]>([
    ['kept when nothing was left out', 'short', 'cut_off'],
    [
      'kept when the agent got only a part',
      `${'x'.repeat(2_000)}… [truncated: 90000 chars exceeded 2000 limit] …`,
      'cut_off',
    ],
    ['left out when only the service got a part', 'x'.repeat(2_000), undefined],
  ])('"cut off" is %s', async (_name, output, reason) => {
    const { rate, shown } = setup({ charLimit: 1_000 });
    reply = answer({ delivered: delivered('no', 0.2), why: why('cut_off') });
    await rate({ output });
    expect(shown).toEqual([{ verdict: 'no', probability: 0.2, ...(reason && { reason }) }]);
  });

  it('keeps any other reason when only the service got a part', async () => {
    const { rate, shown } = setup({ charLimit: 1_000 });
    reply = answer({ delivered: delivered('partly', 0.2), why: why('only_part') });
    await rate({ output: 'x'.repeat(2_000) });
    expect(shown).toEqual([{ verdict: 'partly', probability: 0.2, reason: 'only_part' }]);
  });

  it('asks a second question about a tool search and takes the average', async () => {
    const { rate, shown } = setup();
    reply = answer({
      delivered: delivered('yes', 0.6),
      why: why('nothing_relevant'),
      reached: { type: 'noul', noul: 0.2 },
    });
    await rate({ name: 'tool_search' });
    expect(Object.keys(requests[0].body.questions)).toEqual(['delivered', 'why', 'reached']);
    expect(shown[0]).toMatchObject({ verdict: 'yes', reason: 'nothing_relevant' });
    expect(shown[0].probability).toBeCloseTo(0.4);
  });

  it('rates a call once, and not one that an earlier part of the answer rated', async () => {
    const { rate, shown } = setup({}, { rated: ['step_0'] });
    await rate({ stepId: 'step_0' });
    await Promise.all([rate(), rate()]);
    await rate({ stepId: 'step_2' });
    expect(requests).toHaveLength(2);
    expect(shown).toHaveLength(2);
  });

  it.each<[string, Partial<RatedCall>]>([
    ['says no intent', { args: '{"query":"printer"}' }],
    ['runs in the background', { args: { intent: 'Finding it', run_in_background: true } }],
    ['has no text', { output: undefined }],
    [
      'gave an image',
      { outputFormat: 'blocks', output: '[{"type":"image_url","image_url":"data:"}]' },
    ],
  ])('sends nothing for a call that %s', async (_name, call) => {
    const { rate, shown } = setup();
    await rate(call);
    expect([requests, shown]).toEqual([[], []]);
  });

  it('stops asking at the limit of the run', async () => {
    const { rate } = setup({ maxPerRun: 2 });
    await Promise.all(['a', 'b', 'c'].map((stepId) => rate({ stepId })));
    expect(requests).toHaveLength(2);
  });

  it.each<[string, Reply]>([
    ['refuses', (res) => res.writeHead(400).end()],
    ['answers nonsense', (res) => res.end('nonsense')],
    ['leaves the question open', answer({ why: why('other') })],
    ['is too slow', () => undefined],
    ['breaks off', (res) => res.destroy()],
  ])('leaves a call without a rating when the service %s', async (_name, broken) => {
    const { rate, shown } = setup({ timeoutMs: 200 });
    reply = broken;
    await expect(rate()).resolves.toBeUndefined();
    expect(shown).toEqual([]);
    expect(JSON.stringify(warnings.mock.calls)).not.toMatch(/printer|test-key/);
  });

  it('sends nothing more once the service refused the key', async () => {
    const { rate } = setup();
    reply = (res) => res.writeHead(403).end();
    await rate();
    const sent = requests.length;
    await rate({ stepId: 'step_2' });
    expect(requests).toHaveLength(sent);
  });

  it('ends the open ratings with the run when it is stopped', async () => {
    const { rater, rate, stop, shown, save } = setup({ timeoutMs: 30_000 });
    reply = () => stop.abort();
    await rate();
    rater!.finish(true);
    await rate({ stepId: 'step_2' });
    expect(requests).toHaveLength(1);
    expect([shown, save.mock.calls]).toEqual([[], []]);
  });

  it('adds a rating to the stored answer when the run is already over', async () => {
    jest.useFakeTimers({
      doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask', 'performance'],
    });
    const save = jest.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const { rater, rate, stop, shown } = setup({}, { save });
    reply = (res) => {
      rater!.finish(false);
      /** The end of a job also ends its signal, which is no stop of the answer. */
      stop.abort();
      good(res);
    };
    const done = rate();
    while (save.mock.calls.length === 0) await new Promise((resolve) => setImmediate(resolve));
    await jest.advanceTimersByTimeAsync(3_000);
    await done;
    expect(shown).toHaveLength(1);
    expect(save.mock.calls).toEqual(
      Array(2).fill([
        expect.objectContaining({ id: 'call_1', stepId: 'step_1' }),
        { verdict: 'yes', probability: 0.96 },
      ]),
    );
  });

  describe('charges what the ratings used', () => {
    const run = async (...args: Parameters<typeof setup>) => {
      const { rater, rate, charge } = setup(...args);
      await rate();
      await rate({ stepId: 'step_2' });
      expect(charge).not.toHaveBeenCalled();
      rater!.finish(false);
      return charge.mock.calls;
    };
    const used = { model: 'jev-latest', input_tokens: 200, output_tokens: 2 };

    it('once, when the run is over', async () => {
      expect(await run({ price: 0.05 })).toEqual([
        [
          expect.objectContaining({
            model: 'jev-latest',
            context: 'tool-rating',
            crossEndpoint: true,
            collectedUsage: [used],
            endpointTokenConfig: { 'jev-latest': { prompt: 0.05, completion: 0 } },
          }),
        ],
      ]);
    });

    it('without an error for the person when that fails', async () => {
      const charge = jest.fn(() => {
        throw new Error('no database');
      });
      const { rater, rate } = setup({ price: 0.05 }, { charge });
      reply = (res) => {
        rater!.finish(false);
        good(res);
      };
      await expect(rate()).resolves.toBeUndefined();
      expect(charge).toHaveBeenCalledTimes(1);
      expect(warnings).toHaveBeenCalledWith(expect.stringContaining('was not recorded'));
    });

    it('under the name of the provider when no model is named', async () => {
      const { rater, rate, charge } = setup({ provider: 'laya', price: 1 });
      await rate();
      rater!.finish(false);
      const rates = { laya: { prompt: 1, completion: 0 } };
      expect(charge).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'laya', endpointTokenConfig: rates }),
      );
    });

    it('at the known price of the model when none is set', async () => {
      const calls = await run({}, { getValueKey: () => 'jev' });
      expect(calls).toEqual([[expect.objectContaining({ endpointTokenConfig: undefined })]]);
    });

    it('with nothing, and tells the operator, when the price is not known', async () => {
      expect(await run({ model: 'unknown-model' })).toEqual([
        [
          expect.objectContaining({
            collectedUsage: [{ ...used, model: 'unknown-model' }],
            endpointTokenConfig: { 'unknown-model': { prompt: 0, completion: 0 } },
          }),
        ],
      ]);
      expect(warnings).toHaveBeenCalledWith(expect.stringContaining('no known price'));
    });
  });

  it.each<[string, Parameters<typeof setup>]>([
    ['it is off', [{ enabled: false }]],
    ['the chat is temporary', [{}, { isTemporary: true }]],
    [
      'every chat is temporary',
      [{}, {}, { interfaceConfig: { retentionMode: 'ephemeral' } } as Partial<AppConfig>],
    ],
    [
      'the deployment protects personal data',
      [{}, {}, { messageFilter: { pii: {} } } as Partial<AppConfig>],
    ],
    [
      'traces hold no content',
      [{}, {}, { langfuse: { privacy: { mode: 'metricsOnly' } } } as Partial<AppConfig>],
    ],
    ['a variable of the key is not set', [{ apiKey: '${NO_SUCH_KEY}' }]],
    ['each user has a key', [{ apiKey: 'user_provided' }]],
    ['the provider has no address of its own', [{ provider: 'laya', baseURL: '' }]],
  ])('does not exist when %s', (_name, args) => {
    expect(setup(...args).rater).toBeUndefined();
  });

  it.each([302, 307, 308])('sends nothing to where a %i answer points', async (status) => {
    let reached = 0;
    const other = http.createServer((_req, res) => {
      reached++;
      good(res);
    });
    other.listen(0, '127.0.0.1');
    await once(other, 'listening');
    const location = `http://127.0.0.1:${(other.address() as AddressInfo).port}/rate`;
    reply = (res) => res.writeHead(status, { location }).end();

    const listed = setup();
    await listed.rate();
    const agents = { toolRating: toolRatingSchema.parse({ enabled: true, apiKey: 'k', baseURL }) };
    const allowedAddresses = [new URL(baseURL).host, new URL(location).host];
    const app = { config: { endpoints: {} }, endpoints: { agents, allowedAddresses } };
    const saved = setup({}, {}, app as never);
    await saved.rate();

    expect(new Set(requests.map(({ key }) => key))).toEqual(
      new Set(['Bearer test-key', 'Bearer k']),
    );
    expect([reached, listed.shown, saved.shown]).toEqual([0, [], []]);
    other.closeAllConnections();
    other.close();
  });

  it('refuses a private address from the admin panel, unless the operator allows it', async () => {
    const own = { config: { endpoints: {} } } as Partial<AppConfig>;
    expect(setup({}, {}, own).rater).toBeUndefined();

    const agents = { toolRating: toolRatingSchema.parse({ enabled: true, apiKey: 'k', baseURL }) };
    const allowedAddresses = [new URL(baseURL).host];
    const allowed = setup({}, {}, { ...own, endpoints: { agents, allowedAddresses } } as never);
    await allowed.rate();
    expect(allowed.shown).toHaveLength(1);
  });
});
