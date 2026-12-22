import type { ServerSentEvent, StreamEvent } from '~/types';

const owner = {
  messageId: 'response-1',
  conversationId: 'conversation-1',
  agentId: 'agent-1',
};

const file = (data: Record<string, unknown>): StreamEvent => ({
  event: 'attachment',
  data: { ...owner, ...data },
});

/** One event of each kind a reply sends as an attachment, shaped as the tool callbacks send it. */
export const ATTACHMENTS: Record<string, StreamEvent> = {
  file: file({
    file_id: 'file-1',
    filename: 'report.csv',
    filepath: '/uploads/report.csv',
    toolCallId: 'call-file',
  }),
  image: file({
    file_id: 'image-1',
    filename: 'chart.png',
    filepath: '/images/chart.png',
    width: 10,
    height: 10,
    toolCallId: 'call-image',
  }),
  ui_resources: file({
    type: 'ui_resources',
    stepId: 'step-ui',
    toolCallId: 'call-ui',
    ui_resources: [{ uri: 'ui://weather/card', mimeType: 'text/html', text: '<p>18</p>' }],
  }),
  web_search: file({
    type: 'web_search',
    stepId: 'step-web',
    toolCallId: 'call-web',
    web_search: { turn: 0, organic: [{ link: 'https://example.test/a' }], topStories: [] },
  }),
  file_search: file({
    type: 'file_search',
    toolCallId: 'call-citations',
    file_search: { sources: [{ fileId: 'file-9', relevance: 0.9 }] },
  }),
  memory: file({
    type: 'memory',
    toolCallId: 'call-memory',
    memory: { key: 'units', value: 'metric', type: 'update' },
  }),
};

export const KINDS = Object.keys(ATTACHMENTS);

/** The same search sent again, as each scraped source makes the search tool do. */
export const searchSnapshot = (processed: number): StreamEvent =>
  file({
    type: 'web_search',
    stepId: 'step-web',
    toolCallId: 'call-web',
    web_search: {
      turn: 0,
      organic: [0, 1, 2].map((index) => ({
        link: `https://example.test/${index}`,
        processed: index < processed,
      })),
      topStories: [],
    },
  });

export const text = (value: string): StreamEvent => ({
  event: 'on_message_delta',
  data: { id: 'step-message', delta: { content: { type: 'text', text: value } } },
});

export const attachmentData = (events: readonly ServerSentEvent[]): unknown[] =>
  events.flatMap((event) => ('event' in event && event.event === 'attachment' ? [event.data] : []));
