import { logger } from '@librechat/data-schemas';
import { generateKeyPairSync } from 'node:crypto';
import type { EventsConfigSource, EventConfig } from './settings';
import type { PullRequestFetch } from '~/pulls/shared';
import type { RedeliverDeps, Rule } from './redeliver';
import type { Attempt } from './github/app';
import { createRedeliverer, pick } from './redeliver';
import { createProviders } from './providers';

const START = Date.UTC(2026, 10, 23, 12, 0, 0);
const MINUTE = 60_000;
const HOUR = 3_600_000;
/** Delivery ids the size GitHub issues, past `Number.MAX_SAFE_INTEGER`. */
const BIG = '3857169343074795521';
const BIG_NEXT = '3857169343074795523';
const BIG_OK = '3857168887149756417';
/** Text a reply or an exception carries that must never reach a log. */
const MARKER = 'marker-9d2f41';
const SECRET = 'whsec-example-0123456789abcdef';
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KEY = rsa.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const KEY_BODY = KEY.split('\n')[1];

const env = {
  GITHUB_APP_ID: 'Iv1.example',
  GITHUB_APP_PRIVATE_KEY: KEY,
  GITHUB_APP_WEBHOOK_SECRET: SECRET,
};
const github = {
  appId: '${GITHUB_APP_ID}',
  privateKey: '${GITHUB_APP_PRIVATE_KEY}',
  webhookSecret: '${GITHUB_APP_WEBHOOK_SECRET}',
};

/** One attempt in the fake's listing; `status` is what the webhook answered. */
interface Row {
  id: number;
  guid: string;
  at: number;
  status: number | null;
  again?: boolean;
}

type Call = { url: string; method: string; headers: Record<string, string> };

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

const RULE: Rule = { now: START, lookbackMs: 72 * HOUR, intervalMs: 15 * MINUTE, attempts: 3 };

function attempt(row: Partial<Omit<Attempt, 'id'>> & { id: number }): Attempt {
  return {
    guid: `guid-${row.id}`,
    at: START - HOUR,
    status: 503,
    again: false,
    ...row,
    id: String(row.id),
  };
}

/** `pick`, with the small ids these cases use read back as numbers. */
function picked(items: Attempt[], rule: Rule): number[] {
  return pick(items, rule).map(Number);
}

interface Options {
  events?: Partial<EventConfig> | null;
  redeliver?: EventConfig['redeliver'];
  /** Attempts GitHub lists to a page. */
  size?: number;
  /** Answers a request in GitHub's place when it returns one. */
  answer?: (call: Call, time: number) => Response | Promise<Response> | undefined;
  /** What the webhook answers a redelivery with; the fake then lists that attempt. */
  retried?: number;
  leads?: RedeliverDeps['leads'];
  canArm?: RedeliverDeps['canArm'];
}

/** GitHub as the job sees it: the app's deliveries newest first, and its redelivery endpoint. */
function setup(rows: Row[], options: Options = {}) {
  let time = START;
  let issued = 90_000;
  const calls: Call[] = [];
  const size = options.size ?? 100;
  const fetch: PullRequestFetch = async (input, init) => {
    const call: Call = {
      url: input,
      method: init?.method ?? 'GET',
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
    };
    calls.push(call);
    const override = await options.answer?.(call, time);
    if (override != null) {
      return override;
    }
    const url = new URL(input);
    if (call.method === 'POST') {
      const id = Number(/\/deliveries\/(\d+)\/attempts$/.exec(url.pathname)?.[1]);
      const source = rows.find((row) => row.id === id);
      if (source == null) {
        return json({ message: MARKER }, 404);
      }
      if (options.retried != null) {
        issued += 1;
        rows.push({
          id: issued,
          guid: source.guid,
          at: time,
          status: options.retried,
          again: true,
        });
      }
      return json({}, 202);
    }
    const sorted = [...rows].sort((a, b) => b.at - a.at || b.id - a.id);
    const from = Number(url.searchParams.get('cursor') ?? 0);
    const more = from + size < sorted.length;
    return json(
      sorted.slice(from, from + size).map((row) => ({
        id: row.id,
        guid: row.guid,
        delivered_at: new Date(row.at).toISOString(),
        redelivery: row.again === true,
        duration: 0.5,
        status: row.status === 200 ? 'OK' : MARKER,
        status_code: row.status,
        event: 'pull_request_review',
        action: 'submitted',
        installation_id: 4400,
        repository_id: 31,
        throttled_at: null,
      })),
      200,
      more
        ? {
            link: `<https://api.github.com/app/hook/deliveries?per_page=100&cursor=${from + size}>; rel="next"`,
          }
        : {},
    );
  };
  const config: EventsConfigSource = {
    endpoints: {
      agents: {
        events:
          options.events === undefined
            ? { enabled: true, github, ...(options.redeliver && { redeliver: options.redeliver }) }
            : options.events,
      },
    },
  };
  const getAppConfig = jest.fn(async () => config);
  const leads = jest.fn(options.leads ?? (async () => true));
  const job = createRedeliverer({
    getAppConfig,
    env,
    providers: createProviders({ fetch, now: () => time }),
    leads,
    canArm: options.canArm ?? (() => true),
    now: () => time,
  });
  return {
    job,
    calls,
    leads,
    getAppConfig,
    lists: () => calls.filter((call) => call.method === 'GET'),
    asked: () =>
      calls
        .filter((call) => call.method === 'POST')
        .map((call) => Number(/\/deliveries\/(\d+)\/attempts$/.exec(call.url)?.[1])),
    advance: (ms: number) => {
      time += ms;
    },
  };
}

/** Every line the job logged, as one string. */
function quiet() {
  const levels = ['debug', 'info', 'warn', 'error'] as const;
  const spies = levels.map((level) => jest.spyOn(logger, level).mockImplementation(() => logger));
  return {
    info: spies[1],
    warn: spies[2],
    error: spies[3],
    text: () => JSON.stringify(spies.flatMap((spy) => spy.mock.calls)),
  };
}

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('pick', () => {
  it('asks once for an event whose only attempt the receiver failed', () => {
    expect(picked([attempt({ id: 1 })], RULE)).toEqual([1]);
  });

  it.each([500, 502, 503, 504, 0])('counts status %i as a failure of the receiver', (status) => {
    expect(picked([attempt({ id: 1, status })], RULE)).toEqual([1]);
  });

  it.each([200, 202, 301, 400, 401, 404, 413, 422])(
    'leaves an attempt answered %i alone',
    (status) => {
      expect(picked([attempt({ id: 1, status })], RULE)).toEqual([]);
    },
  );

  it('leaves an event alone once any attempt delivered it, whatever came after', () => {
    const delivered = [
      attempt({ id: 1, guid: 'a', at: START - 3 * HOUR }),
      attempt({ id: 2, guid: 'a', at: START - 2 * HOUR, status: 200, again: true }),
      attempt({ id: 3, guid: 'a', at: START - HOUR, status: 503, again: true }),
    ];
    expect(picked(delivered, RULE)).toEqual([]);
    expect(picked(delivered.slice(0, 2), RULE)).toEqual([]);
  });

  it('lets the newest attempt decide between a failure and a refusal', () => {
    const refused = [
      attempt({ id: 1, guid: 'a', at: START - 2 * HOUR, status: 503 }),
      attempt({ id: 2, guid: 'a', at: START - HOUR, status: 401, again: true }),
    ];
    expect(picked(refused, RULE)).toEqual([]);
    const failed = [
      attempt({ id: 3, guid: 'b', at: START - 2 * HOUR, status: 400 }),
      attempt({ id: 4, guid: 'b', at: START - HOUR, status: 503, again: true }),
    ];
    expect(picked(failed, RULE)).toEqual([4]);
  });

  it('asks for the newest attempt of an event, in whatever order they are listed', () => {
    const rows = [
      attempt({ id: 2, guid: 'a', at: START - HOUR, again: true }),
      attempt({ id: 1, guid: 'a', at: START - 2 * HOUR }),
    ];
    expect(picked(rows, RULE)).toEqual([2]);
    expect(picked([...rows].reverse(), RULE)).toEqual([2]);
  });

  it('leaves an event older than the lookback alone', () => {
    const edge = START - RULE.lookbackMs;
    expect(picked([attempt({ id: 1, at: edge })], RULE)).toEqual([1]);
    expect(picked([attempt({ id: 2, at: edge - 1 })], RULE)).toEqual([]);
  });

  it('leaves an event alone when its first attempt is not in the listing', () => {
    expect(picked([attempt({ id: 2, guid: 'a', again: true })], RULE)).toEqual([]);
  });

  it('stops asking for an event after the most attempts', () => {
    const tries = (count: number) =>
      Array.from({ length: count + 1 }, (_, index) =>
        attempt({ id: index + 1, guid: 'a', at: START - (40 - index) * HOUR, again: index > 0 }),
      );
    expect(picked(tries(2), RULE)).toEqual([3]);
    expect(picked(tries(3), RULE)).toEqual([]);
    expect(picked(tries(3), { ...RULE, attempts: 4 })).toEqual([4]);
  });

  it('rests an event twice as long after each failed redelivery', () => {
    const tries = (count: number, ago: number) => [
      attempt({ id: 1, guid: 'a', at: START - 10 * HOUR }),
      ...Array.from({ length: count }, (_, index) =>
        attempt({ id: index + 2, guid: 'a', at: START - ago - (count - 1 - index), again: true }),
      ),
    ];
    expect(picked(tries(1, 30 * MINUTE - 1), RULE)).toEqual([]);
    expect(picked(tries(1, 30 * MINUTE), RULE)).toEqual([2]);
    expect(picked(tries(2, 60 * MINUTE - 1), RULE)).toEqual([]);
    expect(picked(tries(2, 60 * MINUTE), RULE)).toEqual([3]);
  });

  it('answers the oldest event first', () => {
    const rows = [
      attempt({ id: 3, at: START - HOUR }),
      attempt({ id: 1, at: START - 3 * HOUR }),
      attempt({ id: 2, at: START - 2 * HOUR }),
    ];
    expect(picked(rows, RULE)).toEqual([1, 2, 3]);
  });

  it('orders ids past 2^53 by their value, not their text', () => {
    const at = START - HOUR;
    const rows: Attempt[] = [
      { id: BIG, guid: 'a', at, status: 503, again: false },
      { id: '999', guid: 'b', at, status: 503, again: false },
      { id: BIG_NEXT, guid: 'a', at, status: 503, again: true },
    ];
    expect(pick(rows, { ...RULE, intervalMs: 0 })).toEqual(['999', BIG_NEXT]);
  });
});

describe('createRedeliverer with GitHub-sized delivery ids', () => {
  /** GitHub's listing as it writes it: ids past `Number.MAX_SAFE_INTEGER`, unquoted. */
  function listing(): Response {
    const at = new Date(START - HOUR).toISOString();
    const rows = [
      `{"id":${BIG},"guid":"a","delivered_at":"${at}","redelivery":false,"status_code":503,"installation_id":4400}`,
      `{"id":${BIG_OK},"guid":"b","delivered_at":"${at}","redelivery":false,"status_code":200,"installation_id":4400}`,
    ];
    return new Response(`[${rows.join(',')}]`, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }

  it('lists them and asks GitHub for the exact attempt it failed', async () => {
    quiet();
    const { job, calls } = setup([], {
      answer: (call) => (call.method === 'GET' ? listing() : json({}, 202)),
    });
    await expect(job.pass()).resolves.toEqual({ asked: 1, end: 'done' });
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      'GET https://api.github.com/app/hook/deliveries?per_page=100',
      `POST https://api.github.com/app/hook/deliveries/${BIG}/attempts`,
    ]);
    expect(Number(BIG).toString()).not.toBe(BIG);
  });

  it('does not ask for the same attempt again on the next pass', async () => {
    quiet();
    const { job, calls } = setup([], {
      answer: (call) => (call.method === 'GET' ? listing() : json({}, 202)),
    });
    await job.pass();
    await job.pass();
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1);
  });
});

describe('createRedeliverer pass', () => {
  it('asks GitHub once for a delivery the webhook failed, as the app', async () => {
    quiet();
    const { job, calls, asked } = setup([
      { id: 1, guid: 'a', at: START - HOUR, status: 503 },
      { id: 2, guid: 'b', at: START - HOUR, status: 200 },
    ]);
    await expect(job.pass()).resolves.toEqual({ asked: 1, end: 'done' });
    expect(asked()).toEqual([1]);
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      'GET https://api.github.com/app/hook/deliveries?per_page=100',
      'POST https://api.github.com/app/hook/deliveries/1/attempts',
    ]);
    expect(calls.every((call) => call.headers.authorization?.split('.').length === 3)).toBe(true);
  });

  it('does not ask twice for the same attempt while GitHub lists nothing new', async () => {
    quiet();
    const { job, asked, advance } = setup([{ id: 1, guid: 'a', at: START - HOUR, status: 503 }]);
    await job.pass();
    advance(15 * MINUTE);
    await expect(job.pass()).resolves.toEqual({ asked: 0, end: 'done' });
    advance(15 * MINUTE);
    await job.pass();
    expect(asked()).toEqual([1]);
  });

  it('leaves an event alone once a redelivery of it succeeded', async () => {
    quiet();
    const { job, asked, advance } = setup([{ id: 1, guid: 'a', at: START - HOUR, status: 503 }], {
      retried: 200,
    });
    await job.pass();
    advance(HOUR);
    await expect(job.pass()).resolves.toEqual({ asked: 0, end: 'done' });
    expect(asked()).toEqual([1]);
  });

  it('never asks for a delivery the webhook refused on purpose', async () => {
    const { job, asked } = setup(
      [401, 400, 413, 404].map((status, index) => ({
        id: index + 1,
        guid: `refused-${status}`,
        at: START - HOUR,
        status,
      })),
    );
    await expect(job.pass()).resolves.toEqual({ asked: 0, end: 'done' });
    expect(asked()).toEqual([]);
  });

  it('asks for a delivery that never got an answer', async () => {
    quiet();
    const { job, asked } = setup([{ id: 1, guid: 'a', at: START - HOUR, status: null }]);
    await expect(job.pass()).resolves.toEqual({ asked: 1, end: 'done' });
    expect(asked()).toEqual([1]);
  });

  it('reads further pages, finds a success on a later one, and stops at the lookback', async () => {
    quiet();
    const rows: Row[] = [
      { id: 10, guid: 'late', at: START - HOUR, status: 503 },
      { id: 9, guid: 'retried', at: START - 2 * HOUR, status: 503, again: true },
      { id: 8, guid: 'retried', at: START - 3 * HOUR, status: 200, again: true },
      { id: 7, guid: 'retried', at: START - 4 * HOUR, status: 503 },
      { id: 6, guid: 'old', at: START - 100 * HOUR, status: 503 },
      { id: 5, guid: 'older', at: START - 101 * HOUR, status: 503 },
      { id: 4, guid: 'oldest', at: START - 102 * HOUR, status: 503 },
      { id: 3, guid: 'ancient', at: START - 103 * HOUR, status: 503 },
    ];
    const { job, lists, asked } = setup(rows, { size: 2 });
    await expect(job.pass()).resolves.toEqual({ asked: 1, end: 'done' });
    expect(asked()).toEqual([10]);
    // Two pages inside the lookback and the one that crosses it; the fourth is never read.
    expect(lists().map((call) => new URL(call.url).searchParams.get('cursor'))).toEqual([
      null,
      '2',
      '4',
    ]);
  });

  describe('when the lookback holds more than one pass reads', () => {
    /** `count` deliveries the webhook took, one a minute, the newest at `at`. */
    const took = (count: number, at: number, id: number): Row[] =>
      Array.from({ length: count }, (_, index) => ({
        id: id - index,
        guid: `ok-${id - index}`,
        at: at - index * MINUTE,
        status: 200,
      }));

    it('reads fifty pages, and says once how far back that reaches', async () => {
      const { info, warn, text } = quiet();
      const rows = took(60, START, 1_000);
      const { job, lists, advance } = setup(rows, { size: 1 });
      await expect(job.pass()).resolves.toEqual({ asked: 0, end: 'done' });
      expect(lists()).toHaveLength(50);
      expect(info.mock.calls).toEqual([
        [
          '[events] redelivery reads the newest GitHub deliveries only',
          { pages: 50, reachedHours: 0.8, lookbackHours: 72 },
        ],
      ]);
      for (let pass = 1; pass <= 3; pass++) {
        advance(15 * MINUTE);
        rows.push(...took(15, START + pass * 15 * MINUTE, 1_000 + pass * 15));
        await expect(job.pass()).resolves.toEqual({ asked: 0, end: 'done' });
      }
      expect(lists()).toHaveLength(200);
      expect(info).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
      expect(text()).not.toContain(MARKER);
    });

    it('still asks for a delivery that failed since the last pass', async () => {
      const { warn } = quiet();
      const rows = took(60, START, 1_000);
      const { job, asked, advance } = setup(rows, { size: 1 });
      await job.pass();
      advance(15 * MINUTE);
      rows.push({ id: 2_000, guid: 'missed', at: START + MINUTE, status: 503 });
      await expect(job.pass()).resolves.toEqual({ asked: 1, end: 'done' });
      expect(asked()).toEqual([2_000]);
      expect(warn).not.toHaveBeenCalled();
    });

    it('warns when deliveries that came since the last pass went unread', async () => {
      const { warn, text } = quiet();
      const rows = took(60, START, 1_000);
      const { job, advance } = setup(rows, { size: 1 });
      await job.pass();
      advance(60 * MINUTE);
      rows.push(...took(59, START + 60 * MINUTE, 2_000));
      await expect(job.pass()).resolves.toEqual({ asked: 0, end: 'done' });
      expect(warn.mock.calls).toEqual([
        ['[events] redelivery left new GitHub deliveries unread', { pages: 50 }],
      ]);
      expect(text()).not.toContain(MARKER);
    });
  });

  it('asks for at most maxPerPass in a pass, oldest event first, and the rest in the next', async () => {
    quiet();
    const rows = [5, 3, 1, 4, 2].map((age) => ({
      id: age,
      guid: `g-${age}`,
      at: START - age * HOUR,
      status: 503,
    }));
    const { job, asked, advance } = setup(rows, { redeliver: { maxPerPass: 2 } });
    await expect(job.pass()).resolves.toEqual({ asked: 2, end: 'done' });
    expect(asked()).toEqual([5, 4]);
    advance(15 * MINUTE);
    await job.pass();
    advance(15 * MINUTE);
    await job.pass();
    expect(asked()).toEqual([5, 4, 3, 2, 1]);
  });

  it('gives up on an event after maxAttempts redeliveries failed', async () => {
    quiet();
    const { job, asked, advance } = setup([{ id: 1, guid: 'a', at: START - HOUR, status: 503 }], {
      retried: 503,
      redeliver: { maxAttempts: 2 },
    });
    for (let pass = 0; pass < 40; pass++) {
      await job.pass();
      advance(15 * MINUTE);
    }
    expect(asked()).toEqual([1, 90_001]);
  });

  it('waits two intervals, then four, between failed redeliveries of one event', async () => {
    quiet();
    const { job, asked, advance } = setup([{ id: 1, guid: 'a', at: START - HOUR, status: 503 }], {
      retried: 503,
    });
    const times: number[] = [];
    for (let pass = 0; pass < 20; pass++) {
      const { asked: count } = await job.pass();
      if (count > 0) {
        times.push(pass * 15);
      }
      advance(15 * MINUTE);
    }
    expect(times).toEqual([0, 30, 90]);
    expect(asked()).toHaveLength(3);
  });

  it('goes on to the next delivery when GitHub will not send one again', async () => {
    quiet();
    const { job, asked, advance } = setup(
      [
        { id: 1, guid: 'a', at: START - 2 * HOUR, status: 503 },
        { id: 2, guid: 'b', at: START - HOUR, status: 503 },
      ],
      {
        answer: (call) =>
          call.method === 'POST' && call.url.endsWith('/1/attempts')
            ? json({ message: MARKER }, 422)
            : undefined,
      },
    );
    await expect(job.pass()).resolves.toEqual({ asked: 1, end: 'done' });
    advance(15 * MINUTE);
    await job.pass();
    expect(asked()).toEqual([1, 2]);
  });
});

describe('createRedeliverer when GitHub will not answer', () => {
  const failed: Row[] = [
    { id: 1, guid: 'a', at: START - 2 * HOUR, status: 503 },
    { id: 2, guid: 'b', at: START - HOUR, status: 503 },
  ];

  it('ends the pass on a rate limit and asks nothing until the wait is over', async () => {
    const { warn, text } = quiet();
    let limited = true;
    const { job, calls, asked, advance } = setup([...failed], {
      answer: () =>
        limited ? json({ message: MARKER }, 429, { 'retry-after': '1800' }) : undefined,
    });
    await expect(job.pass()).resolves.toEqual({ asked: 0, end: 'limited' });
    expect(warn).toHaveBeenCalledWith('[events] redelivery pass stopped: limited', {
      code: 'limited',
    });
    expect(calls).toHaveLength(1);
    limited = false;
    advance(15 * MINUTE);
    await expect(job.pass()).resolves.toEqual({ asked: 0, end: 'limited' });
    expect(calls).toHaveLength(1);
    advance(15 * MINUTE);
    await expect(job.pass()).resolves.toEqual({ asked: 2, end: 'done' });
    expect(asked()).toEqual([1, 2]);
    expect(text()).not.toContain(MARKER);
  });

  it('ends the pass when a redelivery is rate limited, keeping what it asked', async () => {
    quiet();
    const { job, asked } = setup([...failed], {
      answer: (call) =>
        call.url.endsWith('/2/attempts')
          ? json({ message: MARKER }, 403, { 'x-ratelimit-remaining': '0' })
          : undefined,
    });
    await expect(job.pass()).resolves.toEqual({ asked: 1, end: 'limited' });
    expect(asked()).toEqual([1, 2]);
  });

  it.each([
    ['a server error', () => json({ message: MARKER }, 502), 'upstream'],
    ['a listing that does not read', () => json({ message: MARKER }), 'upstream'],
    [
      'a request that fails',
      () => {
        throw new Error(MARKER);
      },
      'network',
    ],
    ['a rejected app token', () => json({ message: MARKER }, 401), 'credential'],
    ['a forbidden app', () => json({ message: MARKER }, 403), 'forbidden'],
  ] as const)('ends the pass quietly on %s', async (_label, answer, code) => {
    const { warn, error, text } = quiet();
    const { job, asked } = setup([...failed], { answer });
    await expect(job.pass()).resolves.toEqual({ asked: 0, end: code });
    expect(asked()).toEqual([]);
    expect(warn).toHaveBeenCalledWith(`[events] redelivery pass stopped: ${code}`, { code });
    expect(error).not.toHaveBeenCalled();
    expect(text()).not.toContain(MARKER);
  });

  it('ends the pass when GitHub goes down between redeliveries', async () => {
    quiet();
    const { job, asked } = setup([...failed], {
      answer: (call) =>
        call.url.endsWith('/2/attempts') ? json({ message: MARKER }, 503) : undefined,
    });
    await expect(job.pass()).resolves.toMatchObject({ end: 'upstream' });
    expect(asked()).toEqual([1, 2]);
  });

  it('logs codes and counts only: no key, secret, token, guid or reply', async () => {
    const { text } = quiet();
    const guid = '58474f00-b361-11eb-836d-0e4f3503ccbe';
    const { job, calls } = setup([{ id: 1, guid, at: START - HOUR, status: 503 }]);
    await job.pass();
    const down = setup([{ id: 1, guid, at: START - HOUR, status: 503 }], {
      answer: () => json({ message: MARKER }, 500),
    });
    await down.job.pass();
    const logged = text();
    expect(logged).toContain('asked');
    for (const secret of [KEY_BODY, SECRET, MARKER, guid, 'Bearer', 'api.github.com']) {
      expect(logged).not.toContain(secret);
    }
    for (const call of calls) {
      expect(logged).not.toContain(call.headers.authorization.replace(/^Bearer /, ''));
    }
  });
});

describe('createRedeliverer on replicas', () => {
  const failed: Row[] = [{ id: 1, guid: 'a', at: START - HOUR, status: 503 }];

  it('does nothing on a replica that does not lead', async () => {
    const { job, calls, getAppConfig } = setup([...failed], { leads: async () => false });
    await expect(job.pass()).resolves.toEqual({ asked: 0, end: 'follower' });
    expect(calls).toHaveLength(0);
    expect(getAppConfig).not.toHaveBeenCalled();
  });

  it('never starts where the replicas cannot coordinate, and says why once', async () => {
    jest.useFakeTimers();
    const { warn } = quiet();
    const { job, leads } = setup([...failed], { canArm: () => false });
    await job.initialize();
    await jest.advanceTimersByTimeAsync(2 * HOUR);
    expect(leads).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('redelivery NOT started');
    await job.stop();
  });

  it('is armed by default only where the scheduler would be', async () => {
    jest.useFakeTimers();
    quiet();
    const before = process.env.SCHEDULES_SINGLE_PROCESS;
    const config: EventsConfigSource = {
      endpoints: { agents: { events: { enabled: true, github } } },
    };
    const leads = jest.fn(async () => false);
    const deps: RedeliverDeps = {
      getAppConfig: async () => config,
      env,
      providers: createProviders({ fetch: async () => json([]) }),
      leads,
    };
    try {
      delete process.env.SCHEDULES_SINGLE_PROCESS;
      const unsafe = createRedeliverer(deps);
      await unsafe.initialize();
      await jest.advanceTimersByTimeAsync(HOUR);
      expect(leads).not.toHaveBeenCalled();
      process.env.SCHEDULES_SINGLE_PROCESS = 'true';
      const single = createRedeliverer(deps);
      await single.initialize();
      await jest.advanceTimersByTimeAsync(MINUTE);
      expect(leads).toHaveBeenCalledTimes(1);
      await single.stop();
    } finally {
      if (before == null) delete process.env.SCHEDULES_SINGLE_PROCESS;
      else process.env.SCHEDULES_SINGLE_PROCESS = before;
    }
  });
});

describe('createRedeliverer lifecycle', () => {
  const failed: Row[] = [{ id: 1, guid: 'a', at: START - HOUR, status: 503 }];
  const follower = { leads: async () => false };

  it.each([
    ['events are off', { enabled: false, github }],
    ['there is no events section', null],
    ['no app is configured', { enabled: true }],
    [
      'the app does not resolve',
      { enabled: true, github: { ...github, privateKey: '${GITHUB_APP_KEY_UNSET}' } },
    ],
    ['the job is turned off', { enabled: true, github, redeliver: { enabled: false } }],
  ])('never starts and asks nothing while %s', async (_label, events) => {
    jest.useFakeTimers();
    const { warn } = quiet();
    const { job, calls, leads } = setup([...failed], { events, canArm: () => false });
    await job.initialize();
    await jest.advanceTimersByTimeAsync(2 * HOUR);
    expect(leads).not.toHaveBeenCalled();
    // Not started for want of something to run, so the topology is never even judged.
    expect(warn).not.toHaveBeenCalled();
    await expect(job.pass()).resolves.toEqual({ asked: 0, end: 'off' });
    expect(calls).toHaveLength(0);
    await job.stop();
  });

  it('starts no timer until it is initialized, then passes a minute in and every interval', async () => {
    jest.useFakeTimers();
    const { job, leads } = setup([...failed], follower);
    await jest.advanceTimersByTimeAsync(HOUR);
    expect(leads).not.toHaveBeenCalled();
    await job.initialize();
    await jest.advanceTimersByTimeAsync(MINUTE - 1);
    expect(leads).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(leads).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(15 * MINUTE);
    expect(leads).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(30 * MINUTE);
    expect(leads).toHaveBeenCalledTimes(4);
    await job.stop();
  });

  it('passes on the interval the operator set', async () => {
    jest.useFakeTimers();
    const { job, leads } = setup([...failed], { ...follower, redeliver: { intervalMinutes: 60 } });
    await job.initialize();
    await jest.advanceTimersByTimeAsync(MINUTE + 59 * MINUTE);
    expect(leads).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(MINUTE);
    expect(leads).toHaveBeenCalledTimes(2);
    await job.stop();
  });

  it('is started once, however often it is initialized', async () => {
    jest.useFakeTimers();
    const { job, leads } = setup([...failed], follower);
    await job.initialize();
    await job.initialize();
    await jest.advanceTimersByTimeAsync(MINUTE);
    expect(leads).toHaveBeenCalledTimes(1);
    await job.stop();
  });

  it('passes no more once stopped, and is not started again', async () => {
    jest.useFakeTimers();
    const { job, leads } = setup([...failed], follower);
    await job.initialize();
    await jest.advanceTimersByTimeAsync(MINUTE);
    await job.stop();
    await job.initialize();
    await jest.advanceTimersByTimeAsync(2 * HOUR);
    expect(leads).toHaveBeenCalledTimes(1);
  });

  it('waits on stop for a pass under way, which asks for nothing more', async () => {
    jest.useFakeTimers();
    quiet();
    let release: (value: boolean) => void = () => undefined;
    const held = new Promise<boolean>((resolve) => {
      release = resolve;
    });
    const { job, calls } = setup([...failed], { leads: () => held });
    await job.initialize();
    await jest.advanceTimersByTimeAsync(MINUTE);
    let stopped = false;
    const stopping = job.stop().then(() => {
      stopped = true;
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    release(true);
    await stopping;
    expect(stopped).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('asks for nothing more once stopped in the middle of a pass', async () => {
    quiet();
    let release: (response: Response) => void = () => undefined;
    const held = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const { job, asked } = setup(
      [
        { id: 1, guid: 'a', at: START - 2 * HOUR, status: 503 },
        { id: 2, guid: 'b', at: START - HOUR, status: 503 },
      ],
      { answer: (call) => (call.method === 'POST' ? held : undefined) },
    );
    const passing = job.pass();
    while (asked().length === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    await job.stop();
    release(json({}, 202));
    await expect(passing).resolves.toEqual({ asked: 1, end: 'done' });
    expect(asked()).toEqual([1]);
  });

  it('keeps passing after a pass throws, logging only the error name', async () => {
    jest.useFakeTimers();
    const { error, text } = quiet();
    const { job, leads } = setup([...failed], follower);
    leads.mockRejectedValueOnce(new Error(MARKER));
    await job.initialize();
    await jest.advanceTimersByTimeAsync(MINUTE + 15 * MINUTE);
    expect(leads).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledWith('[events] redelivery pass failed', { error: 'Error' });
    expect(text()).not.toContain(MARKER);
    await job.stop();
  });

  it('does not start, and does not throw, when the config cannot be read', async () => {
    jest.useFakeTimers();
    const { error, text } = quiet();
    const { job, leads, getAppConfig } = setup([...failed], follower);
    getAppConfig.mockRejectedValueOnce(new Error(MARKER));
    await expect(job.initialize()).resolves.toBeUndefined();
    await jest.advanceTimersByTimeAsync(HOUR);
    expect(leads).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith('[events] redelivery could not start', { error: 'Error' });
    expect(text()).not.toContain(MARKER);
    await job.stop();
  });
});
