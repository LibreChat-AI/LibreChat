/**
 * @jest-environment jsdom
 */
import { render, screen } from '@testing-library/react';
import type { ClickHouseToolCardProps } from '../Card';
import { clickHouseToolInfo, isClickHouseServer } from '../info';

/** What the card was last drawn with. */
let mockProps: ClickHouseToolCardProps | undefined;
jest.mock('../Card', () => ({
  ClickHouseToolCard: (props: ClickHouseToolCardProps) => {
    mockProps = props;
    return <div data-testid="card" />;
  },
}));

const tool = { name: 'run_query_mcp_clickhouse', functionName: 'run_query' };

describe('isClickHouseServer', () => {
  it.each(['clickhouse', 'ClickHouse-Cloud', 'my_clickhouse'])('knows %s', (domain) => {
    expect(isClickHouseServer(domain)).toBe(true);
  });

  it.each(['weather', '', undefined, null])('does not know %j', (domain) => {
    expect(isClickHouseServer(domain)).toBe(false);
  });
});

describe('clickHouseToolInfo', () => {
  it('gives the tools of a ClickHouse server one body, and no other tool', () => {
    const match = clickHouseToolInfo();
    const body = match({ ...tool, domain: 'clickhouse' });
    expect(body).toBeDefined();
    expect(match({ name: 'other', functionName: 'other', domain: 'my-clickhouse' })).toBe(body);
    expect(match({ ...tool, domain: 'weather' })).toBeUndefined();
    expect(match(tool)).toBeUndefined();
  });

  it('hands the card the call and what the host draws', () => {
    const chart = () => null;
    const queryActions = () => null;
    const Body = clickHouseToolInfo({ chart, queryActions })({ ...tool, domain: 'clickhouse' });
    if (!Body) throw new Error('no body');
    render(<Body {...tool} args="{}" output="[]" />);
    expect(screen.getByTestId('card')).toBeInTheDocument();
    expect(mockProps).toEqual({ ...tool, args: '{}', output: '[]', chart, queryActions });
  });
});
