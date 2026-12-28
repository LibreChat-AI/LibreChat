import express from 'express';
import type { Router } from 'express';
import type {
  TLiveCode,
  TLiveLine,
  TLiveOffer,
  TLiveQuestion,
} from '../../packages/data-provider/src/types/exhibits.ts';
import type { Fixture } from './versions.mts';

/** How long a call takes, as with a server that is near. */
const CALL_MS = 50;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Offer = Omit<TLiveOffer, 'isAllowed'>;

/** What a made-up live version may ask for, and how the calls end that do not go well. */
export interface LiveCalls {
  offers: Offer[];
  missing?: TLiveQuestion['missing'];
  codes?: Record<string, TLiveCode>;
  /** Seconds, by call. */
  refresh?: Record<string, number>;
}

export const offer = (name: string, change: Partial<Offer> = {}): Offer => ({
  name,
  tool: name,
  params: {},
  kind: 'reads',
  server: 'warehouse',
  isShared: false,
  owner: 'deployment',
  arguments: { report: `${name}_by_week` },
  ...change,
});

/** A page that shows what each call brings, and has a button that asks for a new result. */
const livePage = (names: string[]): Fixture['files'] => ({
  'index.html': `<!doctype html><title>Sales by region</title><link rel="stylesheet" href="style.css">
<h1>Sales by region</h1><p>Orders of this week, read when you open the page.</p>
<div class="tiles">${names.map((name) => `<div class="tile"><b id="${name}">…</b><span>${name}</span></div>`).join('')}</div>
<button id="fresh">Load again</button> <a href="https://example.com/">Elsewhere</a>
<script src="app.js"></script>`,
  'style.css': `:root { --bg: #fff; --fg: #1f2430; --line: #e4e7ec; }
[data-theme='dark'] { --bg: #16181d; --fg: #eceef2; --line: #2b303b; }
body { margin: 0; padding: 28px; background: var(--bg); color: var(--fg); font: 15px/1.5 system-ui, sans-serif; }
.tiles { display: flex; flex-wrap: wrap; gap: 12px; margin-bottom: 24px; }
.tile { border: 1px solid var(--line); border-radius: 10px; padding: 14px; min-width: 90px; }
.tile b { display: block; font-size: 22px; }`,
  'app.js': `const show = (name) => (answer) => {
  document.getElementById(name).textContent = answer.ok ? answer.data.total : answer.code;
};
for (const name of ${JSON.stringify(names)}) librechat.watch(name, {}, show(name));
document.getElementById('fresh').addEventListener('click', () => {
  librechat.call('${names[0]}', {}, { fresh: true }).then(show('${names[0]}'));
});`,
});

export const live = (offers: Offer[], change: Partial<LiveCalls> = {}): Fixture => {
  const names = [...offers, ...(change.missing ?? [])].map(({ name }) => name);
  return {
    title: 'Sales by region',
    kind: 'html',
    entry: 'index.html',
    files: livePage(names),
    live: { links: [], calls: { offers, ...change } },
  };
};

const sales = offer('sales', {
  tool: 'run_report',
  getsSignIn: true,
  arguments: { report: 'sales_by_week', limit: 200 },
  params: {
    region: { type: 'enum', values: ['EU', 'US', 'APAC'] },
    from: { type: 'date', min: '2026-01-01', max: '2026-12-31' },
  },
});

/** One of each thing that a person can meet with live data. */
export const liveFixtures: Record<string, Fixture> = {
  live: live([
    sales,
    offer('tickets', {
      kind: 'silent',
      owner: 'viewer',
      server: 'tickets',
      tool: 'search_open',
      arguments: { queue: 'support' },
    }),
  ]),
  'live-allowed': live([offer('sales')]),
  'live-hidden': live([
    offer('orders', {
      owner: 'other',
      ownerName: 'Sam Lee',
      isShared: true,
      tool: 'run_query',
      arguments: {
        query: `SELECT region, sum(total)\nFROM orders -- \u202Eevil\u200B\nWHERE week = 51\n${'  AND region IS NOT NULL\n'.repeat(30)}`,
      },
    }),
  ]),
  /** Asks for data at a click, and then to open a link over the question. */
  'live-double': {
    ...live([offer('sales')]),
    live: { links: ['mailto:a@example.com'], calls: { offers: [offer('sales')] } },
    files: {
      'index.html':
        '<!doctype html><button>Start</button><a href="mailto:a@example.com">Write</a><script src="app.js"></script>',
      'app.js': `document.querySelector('button').addEventListener('click', () => {
        librechat.call('sales', {});
        setTimeout(() => document.querySelector('a').click(), 1200);
      });`,
    },
  },
  'live-busy': live([offer('sales')], { codes: { sales: 'busy' } }),
  'live-failed': live([offer('sales'), offer('stock')], { codes: { stock: 'failed' } }),
  'live-connect': live([offer('sales')], {
    missing: [{ name: 'crm', server: 'crm', code: 'needs_connection' }],
  }),
  'live-company': live([offer('sales', { getsSignIn: true })], { codes: { sales: 'sign_in' } }),
  'live-missing': live([], {
    missing: [{ name: 'crm', server: 'crm', code: 'not_allowed' }],
  }),
};

export interface LiveRoutes {
  router: Router;
  /** The declaration, as the version has it. */
  declared: (calls: LiveCalls) => object;
}

/** Stands in for the live routes of LibreChat: remembers an answer, and counts what is read. */
export function createLiveRoutes(find: (id: string) => LiveCalls | undefined): LiveRoutes {
  const allowed = new Map<string, Set<string>>();
  const requests = new Map<string, string[][]>();
  let total = 0;

  const questionOf = (id: string, { offers, missing = [] }: LiveCalls): TLiveQuestion => {
    const known = allowed.get(id);
    return {
      user: 'ana',
      maker: { id: 'alex', name: 'Alex Kim' },
      publisher: { id: 'alex', name: 'Alex Kim' },
      publishedAt: '2026-12-12T09:00:00.000Z',
      offers: offers.map((entry) => ({ ...entry, isAllowed: known?.has(entry.name) === true })),
      missing,
      isAnswered: known !== undefined || offers.length === 0,
      stamp: JSON.stringify([id, [...(known ?? [])]]),
    };
  };

  const router = express.Router();
  router.use(express.json());
  router.use('/:id', (req, res, next) => {
    const calls = find(req.params.id);
    if (!calls && /\/(?:consent|calls|requests)$/.test(req.path)) {
      res.status(404).json({ error: { code: 'not_found' } });
      return;
    }
    res.locals.calls = calls;
    next();
  });
  router.get('/:id/versions/:number/consent', ({ params }, res) => {
    res.json(questionOf(params.id, res.locals.calls));
  });
  router.post('/:id/versions/:number/consent', ({ params, body }, res) => {
    const question = questionOf(params.id, res.locals.calls);
    if (body.stamp !== question.stamp) {
      res.status(409).json({ error: { code: 'live_changed', question } });
      return;
    }
    allowed.set(params.id, new Set(body.allow));
    res.json(questionOf(params.id, res.locals.calls));
  });
  router.delete('/:id/consent', ({ params }, res) => {
    res.json({ withdrawn: allowed.delete(params.id) });
  });
  router.post('/:id/versions/:number/calls', async ({ params, body }, res) => {
    const { codes = {} }: LiveCalls = res.locals.calls;
    const names: string[] = body.calls.map(({ name }: { name: string }) => name);
    requests.set(params.id, [...(requests.get(params.id) ?? []), names]);
    const write = (line: TLiveLine) => res.write(`${JSON.stringify(line)}\n`);
    res.type('application/x-ndjson');
    write({ user: 'ana' });
    await wait(CALL_MS);
    names.forEach((name, index) => {
      if (!allowed.get(params.id)?.has(name)) {
        write({ index, ok: false, code: 'declined' });
      } else if (codes[name]) {
        write({ index, ok: false, code: codes[name] });
      } else {
        const result = { content: [], structuredContent: { total: ++total } };
        write({ index, ok: true, result });
      }
    });
    res.end();
  });
  /** For the tests: the calls of each request so far. */
  router.get('/:id/requests', ({ params }, res) => {
    res.json(requests.get(params.id) ?? []);
  });
  return {
    router,
    declared: ({ offers, missing = [], refresh = {} }) => ({
      calls: Object.fromEntries(
        [...offers, ...missing.map(({ name, server }) => ({ ...offer(name), name, server }))].map(
          ({ name, server, tool, params, arguments: fixed }) => [
            name,
            {
              server,
              tool,
              params,
              arguments: fixed,
              ...(refresh[name] && { refresh: refresh[name] }),
            },
          ],
        ),
      ),
    }),
  };
}
