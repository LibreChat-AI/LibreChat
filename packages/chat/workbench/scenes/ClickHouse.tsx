import { useEffect, useMemo, useRef } from 'react';
import { clickHouseToolInfo } from '@librechat/chat/clickhouse';
import { ContentParts, extendPartRenderers } from '@librechat/chat/components';
import { MessagePartsHostProvider, useMessagePartsHost } from '@librechat/chat/react';
import type { ClickHouseChartProps, ClickHouseQueryActionsProps } from '@librechat/chat/clickhouse';
import type { StoredContentPart } from 'librechat-data-provider';
import type { SceneProps } from '../scenarios';
import { finished, partOf, running } from '../replay/clickhouse';

/** Stands in for a host's chart: a bar for each value, whatever type the editor names. */
function Chart({ rows, config, mode }: ClickHouseChartProps) {
  const { chartType, xAxis, yAxis, title } = config;
  const top = Math.max(
    ...yAxis.flatMap(({ column }) => rows.map((row) => Math.abs(Number(row[column])))),
  );
  return (
    <figure
      style={{ margin: 0, padding: 12, fontSize: 12, color: mode === 'dark' ? '#fff' : '#161517' }}
    >
      <figcaption>{title ?? `${chartType}: ${yAxis.map((y) => y.column).join(', ')}`}</figcaption>
      <div style={{ display: 'flex', alignItems: 'end', height: 160, marginTop: 8 }}>
        {rows.map((row, index) => (
          <div
            key={index}
            title={String(row[xAxis])}
            style={{ display: 'flex', flex: 1, alignItems: 'end', height: '100%' }}
          >
            {yAxis.map(({ column, color }) => (
              <i
                key={column}
                style={{
                  flex: 1,
                  marginInlineEnd: '10%',
                  background: color,
                  height: `${(Math.abs(Number(row[column])) / top) * 100}%`,
                }}
              />
            ))}
          </div>
        ))}
      </div>
    </figure>
  );
}

/* Inline, so that the look is the host's under either order of the cascade layers. */
const BUTTON = {
  border: '1px solid currentColor',
  borderRadius: 6,
  padding: '2px 10px',
  fontSize: 13,
};

/** Stands in for what a host can do with a query. */
const Actions = ({ query }: ClickHouseQueryActionsProps) => (
  <button type="button" style={BUTTON} onClick={() => void navigator.clipboard.writeText(query)}>
    Open in the host
  </button>
);

const bare = { renderers: extendPartRenderers({ matchToolInfo: clickHouseToolInfo() }) };
const full = {
  renderers: extendPartRenderers({
    matchToolInfo: clickHouseToolInfo({ chart: Chart, queryActions: Actions }),
  }),
};

type Shown = { part: StoredContentPart; slots: typeof full; isLive?: boolean };

const states: Record<string, Shown> = {
  'query running': { part: running, slots: full, isLive: true },
  ...Object.fromEntries(
    Object.entries(finished).map(([state, call]) => [
      state,
      { part: partOf(state, call), slots: full },
    ]),
  ),
  'without a chart or actions': {
    part: partOf('bare', finished['query with a chart']),
    slots: bare,
  },
};

/** The card for a ClickHouse server's tools, open in each state. Over once every card is drawn. */
export function ClickHouse({ done }: SceneProps) {
  const host = useMessagePartsHost();
  const open = useMemo(() => ({ ...host, useAutoExpandTools: () => true }), [host]);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const element = root.current;
    if (!element) return;
    /* A card opens by itself once it has output, so the running one is opened as a reader would. */
    element.querySelector<HTMLElement>('[aria-expanded="false"]')?.click();
    const check = () => {
      const drawn = element.querySelectorAll('[role="tablist"]').length;
      if (drawn < Object.keys(states).length) return;
      observer.disconnect();
      done();
    };
    const observer = new MutationObserver(check);
    observer.observe(element, { childList: true, subtree: true });
    check();
    return () => observer.disconnect();
  }, [done]);

  return (
    <div ref={root}>
      <MessagePartsHostProvider host={open}>
        {Object.entries(states).map(([state, { part, slots, isLive = false }]) => (
          <section key={state} aria-label={state} style={{ marginBottom: 16 }}>
            <h3 className="text-text-secondary text-xs">{state}</h3>
            <ContentParts
              messageId={`clickhouse-${state}`}
              content={[part]}
              slots={slots}
              isCreatedByUser={false}
              showThinking={false}
              isSubmitting={isLive}
              isLast={isLive}
              isLatestMessage={isLive}
            />
          </section>
        ))}
      </MessagePartsHostProvider>
    </div>
  );
}
