import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ChatRoot } from '@librechat/chat/host';
import * as Dialog from '@radix-ui/react-dialog';
import { clickHouseToolInfo } from '@librechat/chat/clickhouse';
import { ContentParts, extendPartRenderers } from '@librechat/chat/components';
import type { ClickHouseChartProps, ClickHouseQueryActionsProps } from '@librechat/chat/clickhouse';
import type { ContentPartsProps } from '@librechat/chat/components';
import '@librechat/chat/standalone.css';

const Chart = ({ rows, config, mode }: ClickHouseChartProps) => (
  <figure data-testid="chart">
    {[config.chartType, config.xAxis, rows.length, mode].join(' ')}
  </figure>
);
const Actions = ({ query }: ClickHouseQueryActionsProps) => (
  <button type="button">{`Open ${query}`}</button>
);

const slots: ContentPartsProps['slots'] = {
  renderers: extendPartRenderers({
    matchToolInfo: clickHouseToolInfo({ chart: Chart, queryActions: Actions }),
  }),
};

/** As it arrives from a server: text, so its part types are not the package's enums. */
const stored = JSON.stringify([
  {
    type: 'tool_call',
    tool_call: {
      id: 'query',
      name: 'run_select_query_mcp_clickhouse',
      args: JSON.stringify({ query: 'SELECT region, orders FROM sales' }),
      output: JSON.stringify([
        { region: 'North', orders: 120 },
        { region: 'South', orders: 80 },
      ]),
      progress: 1,
      type: 'tool_call',
    },
  },
]);
const content: ContentPartsProps['content'] = JSON.parse(stored);

const Reply = ({ id }: { id: string }) => (
  <ContentParts
    messageId={id}
    content={content}
    slots={slots}
    isCreatedByUser={false}
    showThinking={false}
    isSubmitting={false}
    isLast={false}
  />
);

/** The reply between controls of the page, or at the end of a dialog that keeps the focus. */
function Page() {
  const [open, setOpen] = useState(false);
  return open ? (
    <Dialog.Root open onOpenChange={setOpen}>
      <Dialog.Content aria-describedby={undefined}>
        <Dialog.Title>Full view</Dialog.Title>
        <Dialog.Close>Close</Dialog.Close>
        <Reply id="full" />
      </Dialog.Content>
    </Dialog.Root>
  ) : (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Full view
      </button>
      <div data-testid="chat">
        <Reply id="clickhouse" />
      </div>
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ChatRoot mode="dark">
      <Page />
    </ChatRoot>
    <button type="button">Behind</button>
  </StrictMode>,
);
