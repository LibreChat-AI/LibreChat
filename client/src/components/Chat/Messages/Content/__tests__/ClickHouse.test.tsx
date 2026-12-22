import { RecoilRoot } from 'recoil';
import { Constants, ContentTypes } from 'librechat-data-provider';
import { fireEvent, render, screen } from '@testing-library/react';
import type { StoredContentPart } from 'librechat-data-provider';
import '~/Providers/MessagePartsHostContext';
import Part from '../Part';

/** The card's content comes with Click UI; the package's own specs draw it. */
jest.mock('@librechat/chat/dist/components/clickhouse/Content.cjs', () => ({
  __esModule: true,
  default: ({ functionName, chart }: { functionName: string; chart?: unknown }) => (
    <div data-testid="clickhouse-card" data-chart={String(chart != null)}>
      {functionName}
    </div>
  ),
}));
jest.mock('~/hooks/MCP', () => ({
  useMCPIconMap: () => new Map(),
  useMCPServerNames: () => [],
  useMCPTitleMap: () => new Map(),
}));
jest.mock('~/components/Messages/Content/Error/register', () => ({}));
jest.mock('../toolCallSlots', () => ({}));

const open = (server: string) => {
  const part: StoredContentPart = {
    type: ContentTypes.TOOL_CALL,
    [ContentTypes.TOOL_CALL]: {
      id: 'call_1',
      name: `run_select_query${Constants.mcp_delimiter}${server}`,
      args: '{"query":"SELECT 1"}',
      output: '{"rows":[]}',
      progress: 1,
    },
  };
  render(
    <RecoilRoot>
      <Part part={part} isSubmitting={false} showCursor={false} isCreatedByUser={false} />
    </RecoilRoot>,
  );
  fireEvent.click(screen.getByRole('button', { expanded: false }));
};

describe('a ClickHouse server’s tools in the app', () => {
  it('are drawn with the package’s card, which has no chart here', async () => {
    open('My-ClickHouse');
    const card = await screen.findByTestId('clickhouse-card');
    expect(card).toHaveTextContent('run_select_query');
    expect(card).toHaveAttribute('data-chart', 'false');
  });

  it('leave the tools of other servers as they were', () => {
    open('postgres');
    expect(screen.getByText(/SELECT 1/)).toBeInTheDocument();
    expect(screen.queryByTestId('clickhouse-card')).not.toBeInTheDocument();
  });
});
