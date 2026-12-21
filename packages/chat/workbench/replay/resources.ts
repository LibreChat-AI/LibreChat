import { Tools } from 'librechat-data-provider';
import type { StoredContentPart, TAttachment, UIResource } from 'librechat-data-provider';
import { text, tool } from './parts';

/** What this host's tools return and its `renderResource` knows how to draw. */
export const mime = {
  chart: 'application/vnd.example.chart+json',
  table: 'application/vnd.example.table+json',
  action: 'application/vnd.example.action+json',
} as const;

const resource = (resourceId: string, mimeType: string, body: object): UIResource => ({
  resourceId,
  uri: `ui://reports/${resourceId}`,
  mimeType,
  text: JSON.stringify(body),
});

/** The resources one call returned, as the message that holds the call stores them. */
const returned = (toolCallId: string, resources: UIResource[]): TAttachment => ({
  type: Tools.ui_resources,
  toolCallId,
  messageId: '',
  conversationId: '',
  [Tools.ui_resources]: resources,
});

const call = (id: string, report: string): StoredContentPart =>
  tool({
    id,
    name: 'build_report',
    args: { report },
    output: 'Built a chart, a table and a link.',
  });

const growth = [
  { region: 'North', growth: 12.4 },
  { region: 'West', growth: 9.8 },
  { region: 'South', growth: 4.1 },
  { region: 'East', growth: -1.3 },
];
const renewals = [
  { month: 'July', renewals: 41, late: 2 },
  { month: 'August', renewals: 38, late: 5 },
  { month: 'September', renewals: 52, late: 1 },
];

/** A reply that places each resource at its own marker, one of them inside a sentence. */
export const placed: { reply: StoredContentPart[]; attachments: TAttachment[] } = {
  reply: [
    call('placed-report', 'growth'),
    text(
      [
        'Growth by region last quarter:',
        '\\ui{growth_chart}',
        'North led and East shrank. The renewals behind it:',
        '\\ui{renewals_table}',
        'August is the month to look at, with five late renewals. \\ui{open_planner}',
        'A resource this host does not draw leaves nothing here: \\ui{unknown_page}',
      ].join('\n\n'),
    ),
  ],
  attachments: [
    returned('placed-report', [
      resource('growth_chart', mime.chart, growth),
      resource('renewals_table', mime.table, renewals),
      resource('open_planner', mime.action, { label: 'Open in planner' }),
      resource('unknown_page', 'text/html', {}),
    ]),
  ],
};

/** A reply with two resources in one marker, and one that the saved reply's call returned. */
export const beside: typeof placed = {
  reply: [
    call('beside-report', 'renewals'),
    text(
      [
        'The late renewals came from two regions. Here they are side by side:',
        '\\ui{late_chart,late_table}',
        'For comparison, this is the growth chart from before:',
        '\\ui{growth_chart}',
        'Moving both reviews a week earlier would cover them. \\ui{open_review}',
        'I can draft the message to the two teams if that helps.',
      ].join('\n\n'),
    ),
  ],
  attachments: [
    returned('beside-report', [
      resource('late_chart', mime.chart, [
        { region: 'East', growth: 5 },
        { region: 'South', growth: 3 },
      ]),
      resource('late_table', mime.table, [
        { region: 'East', late: 5, days: 11 },
        { region: 'South', late: 3, days: 4 },
      ]),
      resource('open_review', mime.action, { label: 'Move the reviews' }),
    ]),
  ],
};
