import { ContentTypes } from 'librechat-data-provider';
import type { StoredContentPart } from 'librechat-data-provider';
import { tool } from './parts';

/* The tools of a ClickHouse server, as an agent calls them. Every name and number is invented. */
const SERVER = '_mcp_clickhouse';
const serviceId = '00000000-0000-4000-8000-000000000001';
const organizationId = '00000000-0000-4000-8000-0000000000aa';

const sql = [
  'SELECT',
  '    toStartOfMonth(ordered_at) AS month,',
  '    countIf(returned = 0) AS orders, -- kept by the buyer',
  "    sumIf(amount, currency = 'EUR') AS revenue",
  'FROM garden.orders',
  'WHERE ordered_at >= now() - INTERVAL 6 MONTH',
  'GROUP BY month',
  'ORDER BY month',
].join('\n');

const months = [
  { month: '2026-01-01', orders: 412, revenue: 18240.5 },
  { month: '2026-02-01', orders: 468, revenue: 20115 },
  { month: '2026-03-01', orders: 731, revenue: 33920.75 },
  { month: '2026-04-01', orders: 1204, revenue: 58310.2 },
  { month: '2026-05-01', orders: 1380, revenue: 64002.9 },
  { month: '2026-06-01', orders: 1127, revenue: 51877.35 },
];
const statistics = { elapsed: 0.0184, rows_read: 5322, bytes_read: 212_880 };

/** Enough rows for two pages and enough columns for the column filter. */
const plants = Array.from({ length: 64 }, (_, i) => ({
  sku: `GP-${1000 + i}`,
  name: ['Lavender', 'Fern', 'Thyme', 'Hosta'][i % 4],
  pot_cm: 9 + (i % 5) * 2,
  in_stock: i % 3 !== 0,
  supplier: ['North nursery', 'River nursery'][i % 2],
  restocked_at: `2026-05-${String((i % 28) + 1).padStart(2, '0')}T08:30:00Z`,
}));

const service = (index: number, name: string, state: string, region: string) => ({
  id: `00000000-0000-4000-8000-00000000000${index}`,
  name,
  state,
  region,
  provider: 'aws',
  clickhouseVersion: '26.3',
  minReplicaMemoryGb: 8,
  idleScaling: index !== 2,
  createdAt: '2026-02-03T09:15:00Z',
  ipAccessList: [{ source: '192.0.2.0/24', description: 'Office' }],
  endpoints: [{ protocol: 'https', host: 'orders.example.com', port: 8443 }],
});
const services = [
  service(1, 'garden-orders', 'running', 'eu-west-1'),
  service(2, 'garden-stock', 'idle', 'eu-west-1'),
  service(3, 'garden-archive', 'stopped', 'us-east-1'),
];

const tables = [
  {
    name: 'orders',
    database: 'garden',
    engine: 'MergeTree',
    total_rows: 148_220,
    create_table_query:
      'CREATE TABLE garden.orders (id UInt64, ordered_at DateTime, amount Decimal(10, 2), currency LowCardinality(String)) ENGINE = MergeTree ORDER BY (ordered_at, id)',
    columns: [
      { name: 'id', column_type: 'UInt64' },
      { name: 'ordered_at', column_type: 'DateTime' },
      { name: 'amount', column_type: 'Decimal(10, 2)' },
    ],
  },
  {
    name: 'plants',
    database: 'garden',
    engine: 'ReplacingMergeTree',
    total_rows: 64,
    columns: [
      { name: 'sku', column_type: 'String' },
      { name: 'name', column_type: 'String' },
    ],
  },
];

const costs = services.slice(0, 2).flatMap(({ id, name }, index) =>
  Array.from({ length: 10 }, (_, day) => {
    const computeCHC = (index + 1) * 1.2 + day * 0.15;
    const storageCHC = 0.08 * (index + 1);
    return {
      date: `2026-06-${String(day + 1).padStart(2, '0')}`,
      entityId: id,
      entityName: name,
      entityType: 'service',
      totalCHC: computeCHC + storageCHC,
      metrics: { computeCHC, storageCHC, backupCHC: 0 },
    };
  }),
);

type State = { name: string; args: object; output: string };

const result = (value: object) => JSON.stringify({ status: 200, result: value });
const query = { name: 'run_select_query', args: { query: sql, serviceId } };

/** What a tool of the server can leave behind, by the state it shows. */
export const finished: Record<string, State> = {
  'query with a chart': { ...query, output: result({ data: months, rows: 6, statistics }) },
  'long table': {
    ...query,
    args: { query: 'SELECT * FROM garden.plants', serviceId },
    output: result({ data: plants, rows: plants.length, statistics }),
  },
  'no rows': { ...query, output: result({ data: [], rows: 0, statistics }) },
  error: {
    ...query,
    output: JSON.stringify({ error: "Unknown table expression identifier 'garden.order'" }),
  },
  'idle service': {
    ...query,
    output: `Service ${serviceId} is currently idle and waking up. Try again shortly.`,
  },
  services: {
    name: 'get_services_list',
    args: { organizationId },
    output: result(services),
  },
  'one service': {
    name: 'get_service_details',
    args: { organizationId, serviceId },
    output: result(services[0]),
  },
  tables: {
    name: 'list_tables',
    args: { serviceId, database: 'garden' },
    output: result(tables),
  },
  costs: {
    name: 'get_organization_cost',
    args: { organizationId, from_date: '2026-06-01', to_date: '2026-06-10' },
    output: result({
      grandTotalCHC: costs.reduce((total, { totalCHC }) => total + totalCHC, 0),
      costs,
    }),
  },
  'unknown output': { ...query, output: 'The server answered with a plain sentence.' },
};

/** A query that still runs, at the end of the progress a card shows without news from its tool. */
export const running: StoredContentPart = {
  type: ContentTypes.TOOL_CALL,
  tool_call: {
    id: 'clickhouse-running',
    name: `${query.name}${SERVER}`,
    args: JSON.stringify(query.args),
    output: '',
    progress: 0.95,
    type: ContentTypes.TOOL_CALL,
  },
};

export const partOf = (state: string, { name, args, output }: State): StoredContentPart =>
  tool({ id: `clickhouse-${state}`, name: `${name}${SERVER}`, args, output });
