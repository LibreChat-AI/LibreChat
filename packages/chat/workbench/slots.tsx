import type { ChatPanelProps, ResourceSlotProps } from '@librechat/chat/host';
import type { ToolInfoProps } from '@librechat/chat/components';
import { extendPartRenderers } from '@librechat/chat/components';
import { mime } from './replay/resources';

const action = {
  border: '1px solid currentColor',
  borderRadius: 6,
  padding: '2px 10px',
  fontSize: 13,
  cursor: 'pointer',
};

type Row = Record<string, string | number>;

function parse(output: string | null | undefined): Row[] {
  try {
    const rows = JSON.parse(output ?? '');
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

/** A body the host gives one tool, inside the package's own card. */
function Table({ output }: Pick<ToolInfoProps, 'output'>) {
  const rows = parse(output);
  if (rows.length === 0) return <p className="host-note">{output || 'No rows'}</p>;
  const columns = Object.keys(rows[0]);
  return (
    <table className="host-table">
      <thead>
        <tr>
          {columns.map((column) => (
            <th key={column}>{column}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row, index) => (
          <tr key={index}>
            {columns.map((column) => (
              <td key={column}>{row[column]}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** A card the host draws whole, in place of the package's. */
function Chart({ output }: { output: string | null | undefined }) {
  const rows = parse(output);
  if (rows.length === 0) return <p className="host-note">Drawing the chart…</p>;
  const top = Math.max(...rows.map(({ growth }) => Math.abs(Number(growth))));
  return (
    <figure className="host-chart">
      <figcaption>Growth by region, %</figcaption>
      {rows.map(({ region, growth }) => (
        <div key={region} className="host-bar" data-negative={Number(growth) < 0 || undefined}>
          <span>{region}</span>
          <i style={{ width: `${(Math.abs(Number(growth)) / top) * 100}%` }} />
          <b>{growth}</b>
        </div>
      ))}
    </figure>
  );
}

/** A control that hands the reader to the host page. Its look is inline, so it is the host's own
 *  under either order of the cascade layers. */
function Action({ body }: { body: string | undefined }) {
  const { label }: { label?: string } = JSON.parse(body ?? '{}');
  return (
    <button type="button" style={action}>
      {label}
    </button>
  );
}

/** Draws the MIME types this host trusts, where a reply names one, and nothing for the rest. */
function renderResource({ resource }: ResourceSlotProps) {
  if (resource.mimeType === mime.chart) return <Chart output={resource.text} />;
  if (resource.mimeType === mime.table) return <Table output={resource.text} />;
  if (resource.mimeType === mime.action) return <Action body={resource.text} />;
  return null;
}

/** One object for the life of the page: the panel reads a new one as a change to every row. */
export const slots: ChatPanelProps['slots'] = {
  renderResource,
  renderers: extendPartRenderers({
    toolInfo: { run_select_query: Table },
    tools: { draw_chart: ({ toolCall }) => <Chart output={toolCall.output} /> },
  }),
};
