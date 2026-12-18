import { ContentTypes } from 'librechat-data-provider';
import type { StoredContentPart, TAttachment, TMessage } from 'librechat-data-provider';
import type { ComponentType } from 'react';
import type { Phase } from './report.mts';
import type { Speed } from './view.mts';
import { converse, saved, text, think, tool } from './replay/parts';
import { beside, placed } from './replay/resources';
import { ClickHouse } from './scenes/ClickHouse';
import { Artifacts } from './scenes/Artifacts';
import { Cards } from './scenes/Cards';

/** A conversation, opened in the stock panel. */
export type Chat = {
  id: string;
  title: string;
  /** What the conversation holds when the page opens it; none for a new chat. */
  messages: TMessage[];
  /** The turn a send replays, whatever was typed. */
  prompt: string;
  reply: StoredContentPart[];
  /** What the reply's tools returned beside their output, by the call that returned it. */
  attachments?: TAttachment[];
  /** Sends `prompt` as soon as the conversation is open. */
  send?: boolean;
  /** Opens the card of this tool, so the body the host gives it is drawn. */
  expand?: string;
  /** Opens the conversation with the reply this far along, from 0 to 1. */
  joinAt?: number;
};

export type SceneProps = {
  speed: Speed;
  /** Moves the counts to the next phase, for a scene that plays something. */
  enter: (phase: Phase) => void;
  /** Ends a scene that has `plays` set. */
  done: () => void;
};

/** Anything else the package draws, such as one card in each of its states, inside `ChatRoot`. */
export type Scene = {
  draw: ComponentType<SceneProps>;
  /** Is over when it calls `done`, not once it is drawn. */
  plays?: boolean;
};

/**
 * `looks` also measures it dark, in the reference theme and under the host's styles, and `composed`
 * on the panel put together by hand.
 */
export type Scenario =
  | (Chat & { looks?: boolean; composed?: boolean })
  | (Scene & { looks?: boolean });

const revenue = [
  { region: 'North', growth: 12.4 },
  { region: 'West', growth: 9.8 },
  { region: 'South', growth: 4.1 },
  { region: 'East', growth: -1.3 },
];

const query = (id: string) =>
  tool({
    id,
    name: 'run_select_query',
    args: { query: 'SELECT region, growth FROM revenue ORDER BY growth DESC LIMIT 4' },
    output: JSON.stringify(revenue),
  });

/** Reasoning, text, a tool the host gives a body, one the host draws whole, and rich markdown. */
const answer: StoredContentPart[] = [
  think(
    'The question is about growth by region, so I need the two most recent quarters. ' +
      'The revenue table holds one row per region and quarter. I will compare them, sort by the ' +
      'change, and check whether any region shrank before I summarise.',
  ),
  text("I'll start with last quarter's revenue by region."),
  query('live-query'),
  text('North led the quarter, with West close behind. Here is the same result as a chart:'),
  tool({
    id: 'live-chart',
    name: 'draw_chart',
    args: { title: 'Growth by region, %', kind: 'bar' },
    output: JSON.stringify(revenue),
  }),
  text(
    [
      '### What stands out',
      '- **North** grew 12.4%, its third quarter above ten percent.\n- **West** followed at 9.8%.\n- **East** is the only region that shrank, by 1.3%.',
      'You can reproduce the figures with this query:',
      '```sql\nSELECT region,\n       round(100 * (q3 - q2) / q2, 1) AS growth\nFROM revenue\nORDER BY growth DESC\nLIMIT 4;\n```',
      '| Region | Growth | Change on last quarter |\n| ------ | -----: | ---------------------: |\n| North  | 12.4%  | +1.1 |\n| West   | 9.8%   | +2.6 |\n| South  | 4.1%   | -0.4 |\n| East   | -1.3%  | -3.0 |',
      'East is worth a closer look: the drop comes from two accounts that moved their renewals into the next quarter, so it may reverse on its own.',
    ].join('\n\n'),
  ),
];

const question = 'Which regions grew fastest last quarter, and what should I look at next?';

/** Replies of the kinds a long working chat holds, in rotation. */
const kinds: ((turn: number) => StoredContentPart[])[] = [
  (turn) => [
    text(
      `Week ${turn} closed slightly ahead of plan. The largest contribution came from renewals, and new accounts were flat.\n\nNothing here needs action before the next review.`,
    ),
  ],
  (turn) => [
    text('Let me check the numbers.'),
    query(`long-query-${turn}`),
    text('North and West carried the quarter. East is the only region that shrank.'),
  ],
  (turn) => [
    text(
      `Three things changed since report ${turn - 1}:\n\n1. Renewals moved earlier in the month.\n2. Discounts fell by *two points*.\n3. One region reports weekly now, so compare \`weekly_total\` and not \`total\`.`,
    ),
  ],
  (turn) => [
    text(
      `This groups the rows by week:\n\n\`\`\`python\ndef weekly(rows, start=${turn}):\n    totals = {}\n    for row in rows:\n        week = row["day"] // 7 + start\n        totals[week] = totals.get(week, 0) + row["amount"]\n    return totals\n\`\`\``,
    ),
  ],
  () => [
    text(
      '| Segment | Accounts | Share |\n| ------- | -------: | ----: |\n| Small   | 412 | 18% |\n| Medium  | 96  | 34% |\n| Large   | 11  | 48% |\n\nLarge accounts are few, and close to half of revenue.',
    ),
  ],
];

const history = (id: string, turns: number): TMessage[] =>
  converse(
    id,
    Array.from({ length: turns }, (_, turn) => ({
      prompt: `Question ${turn + 1}: how does week ${turn + 1} compare with the plan?`,
      reply: kinds[turn % kinds.length](turn + 1),
    })),
  );

const failed: TMessage[] = converse('failed', [
  {
    prompt: 'Compare every region with the plan',
    reply: [
      text('Starting with the two largest regions. North is ahead of plan by four points and'),
      tool({
        id: 'failed-cancelled',
        name: 'run_select_query',
        args: { query: 'SELECT * FROM plan' },
        output: '',
        status: 'cancelled',
      }),
    ],
    unfinished: true,
  },
  {
    prompt: 'Try the summary table instead',
    reply: [
      tool({
        id: 'failed-query',
        name: 'run_select_query',
        args: { query: 'SELECT region FROM summary' },
        output: 'Error: table summary does not exist',
        status: 'failed',
      }),
      text('The summary table is missing, so I could not finish the comparison.'),
    ],
  },
  {
    prompt: 'Use the raw events',
    reply: [{ type: ContentTypes.ERROR, error: 'The model stopped before it could answer.' }],
  },
]);

/** Every scenario. The controls, the gallery and the measure command read their list from here. */
export const catalog: Record<string, Scenario> = {
  streaming: {
    id: 'streaming',
    composed: true,
    title: 'Regional growth',
    messages: history('streaming', 12),
    prompt: question,
    reply: answer,
    send: true,
  },
  empty: { id: 'empty', title: 'Empty', messages: [], prompt: question, reply: answer },
  short: {
    id: 'short',
    title: saved.title,
    expand: 'run_select_query',
    looks: true,
    messages: converse('short', [{ prompt: saved.prompt, reply: saved.reply }]),
    prompt: question,
    reply: answer,
  },
  long: {
    id: 'long',
    title: 'Weekly review',
    messages: history('long', 200),
    prompt: question,
    reply: answer,
  },
  reopened: {
    id: 'reopened',
    title: 'Regional growth',
    messages: history('reopened', 2),
    prompt: question,
    reply: answer,
    joinAt: 0.5,
  },
  failed: {
    id: 'failed',
    title: 'Plan comparison',
    messages: failed,
    prompt: 'Try once more',
    reply: answer,
  },
  resources: {
    id: 'resources',
    title: 'Renewals report',
    looks: true,
    messages: converse('resources', [{ prompt: 'Report on growth and renewals', ...placed }]),
    prompt: 'Where did the late renewals come from?',
    ...beside,
    send: true,
  },
  cards: { draw: Cards, looks: true },
  artifacts: { draw: Artifacts, looks: true },
  clickhouse: { draw: ClickHouse, plays: true, looks: true },
};
