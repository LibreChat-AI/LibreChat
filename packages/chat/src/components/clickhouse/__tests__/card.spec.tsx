/**
 * @jest-environment jsdom
 */
import { useState } from 'react';
import { ThemeProvider } from '@librechat/client';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import type { ClickHouseChartProps, ClickHouseQueryActionsProps } from '../types';
import type { ClickHouseToolCardProps } from '../Card';
import { createReplyMemories, ReplyContext } from '../../../react/parts/memory';
import { ToolDisclosureKeyContext } from '../../../react/parts/disclosure';
import { createMessagePartsHost } from '../../../__fixtures__/partsHost';
import { MessagePartsHostProvider } from '../../../react/host';
import { initEnglish } from '../../../__fixtures__/i18n';
import { ClickHouseToolCard } from '../Card';

beforeAll(async () => {
  await initEnglish();
  window.matchMedia = (media) =>
    Object.assign(new EventTarget(), {
      media,
      matches: false,
      onchange: null,
      addListener: jest.fn(),
      removeListener: jest.fn(),
    });
  global.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  await import('../Content');
});

const QUERY = 'SELECT region, orders FROM sales GROUP BY region';
const rows = [
  { region: 'North', orders: 120 },
  { region: 'South', orders: 80 },
];
const args = JSON.stringify({ query: QUERY, serviceId: 'service-1' });
const data = (value: unknown) => JSON.stringify({ result: { data: value } });

const Chart = ({ rows, config, mode }: ClickHouseChartProps) => (
  <div data-testid="chart">
    {[config.chartType, config.xAxis, ...config.yAxis.map((y) => y.column), rows.length, mode].join(
      ' ',
    )}
  </div>
);
const Open = ({ query, params }: ClickHouseQueryActionsProps) => (
  <button type="button">{`Open ${query} on ${params.serviceId}`}</button>
);

const onBoundaryError = jest.fn();

function Page(props: Partial<ClickHouseToolCardProps>): ReactElement {
  return (
    <ThemeProvider initialTheme="dark">
      <MessagePartsHostProvider host={createMessagePartsHost({ onBoundaryError })}>
        <ClickHouseToolCard name="run_select_query" args={args} {...props} />
      </MessagePartsHostProvider>
    </ThemeProvider>
  );
}

/** Draws the card and waits until it has loaded. */
async function draw(props: Partial<ClickHouseToolCardProps> = {}) {
  const view = render(<Page {...props} />);
  await screen.findByRole('tab', { name: 'Details' });
  return (next: Partial<ClickHouseToolCardProps>) => view.rerender(<Page {...props} {...next} />);
}

const tabs = () => screen.getAllByRole('tab').map((tab) => tab.textContent);
const openTab = () => screen.getByRole('tab', { selected: true }).textContent;
/** Click UI's tabs follow the pointer going down, not the click. */
const choose = (name: string) => fireEvent.mouseDown(screen.getByRole('tab', { name }));
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

describe('while the query runs', () => {
  it('shows the query and its arguments', async () => {
    await draw({ queryActions: Open });
    expect(tabs()).toEqual(['Query', 'Details']);
    expect(openTab()).toBe('Query');
    const panel = screen.getByRole('tabpanel');
    expect(panel).toHaveTextContent(QUERY);
    expect(panel).toHaveTextContent('service-1');
    expect(screen.queryByText('Succeeded')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: `Open ${QUERY} on service-1` })).toBeInTheDocument();
  });

  it('moves to the result when it arrives, also from a tab the reader chose', async () => {
    const update = await draw();
    choose('Details');
    expect(openTab()).toBe('Details');
    update({ output: data(rows) });
    expect(openTab()).toBe('Result');
    expect(screen.getByText('Succeeded')).toBeInTheDocument();
  });
});

describe('the chart', () => {
  it('has no tab without a chart from the host', async () => {
    await draw({ output: data(rows) });
    expect(tabs()).toEqual(['Query', 'Result', 'Details']);
    expect(openTab()).toBe('Result');
  });

  it('opens first and draws what the rows suggest, in the mode of the chat', async () => {
    await draw({ output: data(rows), chart: Chart });
    expect(tabs()).toEqual(['Chart', 'Query', 'Result', 'Details']);
    expect(openTab()).toBe('Chart');
    expect(screen.getByTestId('chart')).toHaveTextContent('doughnut region orders 2 dark');
  });

  it.each(['list_tables', 'list_databases', 'get_services_list'])(
    'is not offered for %s, whatever numbers it returns',
    async (functionName) => {
      await draw({ functionName, output: data(rows), chart: Chart });
      expect(tabs()).not.toContain('Chart');
      expect(openTab()).toBe('Result');
    },
  );

  it('is not offered for one row or for rows without a number', async () => {
    const update = await draw({ output: data(rows.slice(0, 1)), chart: Chart });
    expect(tabs()).not.toContain('Chart');
    update({ output: data([{ region: 'North' }, { region: 'South' }]) });
    expect(tabs()).not.toContain('Chart');
  });

  it('follows the editor until other rows arrive', async () => {
    const wide = rows.map((row) => ({ ...row, refunds: 3 }));
    const update = await draw({ output: data(wide), chart: Chart });
    expect(screen.getByTestId('chart')).toHaveTextContent('bar region orders refunds');
    click('Edit chart');
    expect(screen.getByText('Chart Configuration')).toBeInTheDocument();
    click('refunds');
    click('Line');
    click('Apply');
    expect(screen.queryByText('Chart Configuration')).not.toBeInTheDocument();
    expect(screen.getByTestId('chart')).toHaveTextContent('line region orders 2');
    update({ output: data([...wide, { region: 'West', orders: 5, refunds: 0 }]) });
    expect(screen.getByTestId('chart')).toHaveTextContent('bar region orders refunds 3');
  });

  it('keeps one column for a pie and needs one to apply', async () => {
    const wide = rows.map((row) => ({ ...row, refunds: 3 }));
    await draw({ output: data(wide), chart: Chart });
    click('Edit chart');
    click('Pie');
    click('refunds');
    click('Apply');
    expect(screen.getByTestId('chart')).toHaveTextContent('pie region refunds 2');
    click('Edit chart');
    click('refunds');
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled();
    click('Cancel');
    expect(screen.getByTestId('chart')).toHaveTextContent('pie region refunds 2');
  });

  it('is not drawn again when only the tool card around it is', async () => {
    const drawn = jest.fn(Chart);
    const update = await draw({ output: data(rows), chart: drawn });
    const before = drawn.mock.calls.length;
    update({});
    expect(drawn).toHaveBeenCalledTimes(before);
  });

  it('says so when it cannot draw the rows, and the other tabs stay', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const Broken = () => {
      throw new Error('no chart');
    };
    await draw({ output: data(rows), chart: Broken });
    expect(screen.getByText('Cannot render chart with this data')).toBeInTheDocument();
    choose('Query');
    expect(screen.getByRole('tabpanel')).toHaveTextContent(QUERY);
  });
});

describe('the result', () => {
  it('reports an error, an idle service and no rows', async () => {
    const update = await draw({ output: '{"error":"Unknown table sales"}' });
    expect(screen.getByText('Unknown table sales')).toBeInTheDocument();
    expect(screen.getByText('Error')).toBeInTheDocument();

    update({ output: 'failed to run query: timeout' });
    expect(
      screen.getByText('Failed to run query, see details for more information'),
    ).toBeInTheDocument();

    const service = '00000000-0000-4000-8000-000000000001';
    update({ output: `Service ${service} is currently idle, try again shortly` });
    expect(screen.getByText('Idle')).toBeInTheDocument();
    expect(screen.getByRole('link')).toHaveAttribute(
      'href',
      `https://console.clickhouse.cloud/services/${service}`,
    );

    update({ output: data([]) });
    expect(screen.getByText('Query returned no rows.')).toBeInTheDocument();
    expect(screen.getByText('Succeeded')).toBeInTheDocument();
  });

  it('shows object, empty-message, empty-object, HTML and MCP-failed errors as failures', async () => {
    const update = await draw({ output: '{"error":{"code":60,"message":"Table missing"}}' });
    expect(screen.getByText('Error')).toBeInTheDocument();
    expect(screen.queryByText('Succeeded')).not.toBeInTheDocument();
    expect(screen.getByText('60: Table missing')).toBeInTheDocument();

    update({ output: '{"status":"error","message":""}' });
    expect(screen.getByText('Error')).toBeInTheDocument();
    expect(screen.getByText('Failed, see details for more information')).toBeInTheDocument();
    expect(screen.queryByText(/"status"/)).not.toBeInTheDocument();

    update({ output: '{"error":{}}' });
    expect(screen.getByText('Error')).toBeInTheDocument();
    expect(screen.getByText('Failed, see details for more information')).toBeInTheDocument();

    update({ output: '{"error":"<img src=x onerror=alert(1)>"}' });
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeInTheDocument();
    expect(document.querySelector('img[src="x"]')).toBeNull();

    update({ output: '{"code":497,"detail":"Denied"}', failed: true });
    expect(screen.getByText('Error')).toBeInTheDocument();
    expect(screen.getByText('497: Denied')).toBeInTheDocument();

    update({ output: '', failed: true });
    expect(screen.getByText('Error')).toBeInTheDocument();
    expect(screen.getByText('Failed, see details for more information')).toBeInTheDocument();
  });

  it('renders nested key-value entries as a vertical list of terms and values', async () => {
    await draw({
      functionName: 'get_cluster_config',
      args: '{}',
      output: JSON.stringify({
        result: { status: 'success', cluster: 'prod-eu', tier: { memory: 32 } },
      }),
    });
    expect(screen.getAllByRole('term').map((el) => el.textContent)).toEqual([
      'cluster',
      'tier.memory',
    ]);
    expect(screen.getAllByRole('definition').map((el) => el.textContent)).toEqual([
      'prod-eu',
      '32',
    ]);
  });

  it('shows what the query read', async () => {
    const statistics = { elapsed: 0.15, rows_read: 2000, bytes_read: 1536 };
    await draw({ output: JSON.stringify({ result: { data: rows, statistics } }) });
    expect(screen.getByText('Elapsed: 150.0ms')).toBeInTheDocument();
    expect(screen.getByText(/Read: 2.?000 rows \(1\.50 KiB\)/)).toBeInTheDocument();
  });

  it('opens the rows of a list one by one or all together', async () => {
    const tables = [
      { name: 'sales', engine: 'MergeTree', create_table_query: 'CREATE TABLE sales (id Int64)' },
      { name: 'stores', engine: 'Log', columns: [{ name: 'id', column_type: 'Int64' }] },
    ];
    await draw({ functionName: 'list_tables', args: '{}', output: JSON.stringify(tables) });
    const sales = screen.getByRole('button', { name: 'sales' });
    expect(sales).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(sales);
    expect(sales).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('MergeTree')).toBeInTheDocument();
    expect(screen.queryByText('Log')).not.toBeInTheDocument();
    click('Expand all');
    expect(screen.getByText('Log')).toBeInTheDocument();
    expect(screen.getByText('Int64')).toBeInTheDocument();
    click('Collapse all');
    await waitFor(() => expect(screen.queryByText('MergeTree')).not.toBeInTheDocument());
  });

  it('keeps the rows a reader opened when the result grows, and what holds them', async () => {
    const memory = createReplyMemories().read('answer');
    const reply = { memory, keyAt: String };
    const page = (names: string[]) => (
      <ReplyContext.Provider value={reply}>
        <ToolDisclosureKeyContext.Provider value="call">
          <Page
            functionName="list_tables"
            args="{}"
            output={JSON.stringify(names.map((name) => ({ name, engine: 'Log' })))}
          />
        </ToolDisclosureKeyContext.Provider>
      </ReplyContext.Provider>
    );
    const view = render(page(['sales']));
    fireEvent.click(await screen.findByRole('button', { name: 'sales' }));
    view.rerender(page(['sales', 'stores']));
    expect(screen.getByRole('button', { name: 'sales' })).toHaveAttribute('aria-expanded', 'true');
    expect(memory.chosen('group', ['call'])).toBe(true);
  });

  it('shows cells no text can be made of', async () => {
    const odd = { toString: 'x', valueOf: 'y' };
    await draw({
      functionName: 'get_service_details',
      output: JSON.stringify([{ id: 1, list: [{ odd }], enabled: true }]),
    });
    expect(screen.getByRole('tabpanel')).toHaveTextContent('{"toString":"x","valueOf":"y"}');
    expect(screen.getByText('Yes')).toBeInTheDocument();
    expect(onBoundaryError).not.toHaveBeenCalled();
  });

  it('opens one of two services with the same name', async () => {
    const costs = ['a', 'b'].map((entityId) => ({
      date: '2026-01-05',
      entityId,
      entityName: 'default',
      entityType: 'service',
      totalCHC: 1,
      metrics: { computeCHC: 1 },
    }));
    const reply = { memory: createReplyMemories().read('answer'), keyAt: String };
    render(
      <ReplyContext.Provider value={reply}>
        <ToolDisclosureKeyContext.Provider value="call">
          <Page
            functionName="get_organization_cost"
            args="{}"
            output={JSON.stringify({ grandTotalCHC: 2, costs })}
          />
        </ToolDisclosureKeyContext.Provider>
      </ReplyContext.Provider>,
    );
    const [first, second] = await screen.findAllByRole('button', { name: /default/ });
    fireEvent.click(first);
    expect(first).toHaveAttribute('aria-expanded', 'true');
    expect(second).toHaveAttribute('aria-expanded', 'false');
  });

  it('adds up costs by entity and by day', async () => {
    const cost = (date: string, entityId: string, totalCHC: number) => ({
      date,
      entityId,
      entityName: `Store ${entityId}`,
      entityType: 'service',
      totalCHC,
      metrics: { computeCHC: totalCHC },
    });
    const costs = [cost('2026-01-05', 'a', 1), cost('2026-01-14', 'b', 2)];
    await draw({
      functionName: 'get_organization_cost',
      output: JSON.stringify({ grandTotalCHC: 3, costs }),
    });
    expect(screen.getByText('Total: 3.000 CHC')).toBeInTheDocument();
    const [first] = screen.getAllByRole('button', { name: /Store/ });
    expect(first).toHaveTextContent('Store b2.000 CHC');
    fireEvent.click(first);
    expect(screen.getByText('compute')).toBeInTheDocument();
    click('By Date');
    expect(screen.getAllByRole('button', { name: /–.*CHC/ })).toHaveLength(2);
    click('Daily');
    expect(screen.getAllByRole('button', { name: /2026.*CHC/ })).toHaveLength(2);
  });
});

describe("the host's actions for a query", () => {
  const name = `Open ${QUERY} on service-1`;

  it('are drawn with the query, and with the output where that is plain text', async () => {
    const update = await draw({ output: data(rows), queryActions: Open });
    expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    choose('Query');
    expect(screen.getByRole('button', { name })).toBeInTheDocument();
    update({ output: 'something else' });
    expect(openTab()).toBe('Result');
    expect(within(screen.getByRole('tabpanel')).getByRole('button', { name })).toBeInTheDocument();
  });

  it('are left out where there is no query', async () => {
    await draw({ args: '{"serviceId":"service-1"}', output: 'something', queryActions: Open });
    expect(screen.queryByRole('button', { name: /^Open/ })).not.toBeInTheDocument();
  });

  it('do not take the card with them when they throw', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const Broken = () => {
      throw new Error('no actions');
    };
    await draw({ queryActions: Broken });
    expect(screen.getByRole('tabpanel')).toHaveTextContent(QUERY);
  });
});

it('works inside a body of the host, which keeps its own state', async () => {
  function Body() {
    const [saved, setSaved] = useState(false);
    return (
      <>
        <button type="button" onClick={() => setSaved(true)}>
          {saved ? 'Saved' : 'Save'}
        </button>
        <Page output={data(rows)} />
      </>
    );
  }
  render(<Body />);
  await screen.findByRole('tab', { name: 'Result' });
  choose('Query');
  click('Save');
  expect(screen.getByText('Saved')).toBeInTheDocument();
  expect(openTab()).toBe('Query');
});
