/**
 * @jest-environment jsdom
 */
import { ContentTypes } from 'librechat-data-provider';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { StoredContentPart } from 'librechat-data-provider';
import type { ParallelContentRendererProps } from '../Parallel';
import type { UseColumnBranch } from '../ColumnHeader';
import { createMessagePartsHost } from '../../__fixtures__/partsHost';
import { MessagePartsHostProvider } from '../../react/host';
import { initEnglish } from '../../__fixtures__/i18n';
import { ParallelContentRenderer } from '../Parallel';

jest.mock('../icons/MessageEndpointIcon', () => ({
  __esModule: true,
  default: () => <span data-testid="column-icon" />,
}));

beforeAll(initEnglish);

const BRANCH = 'Create branch from this response';

const lane = (text: string, agentId: string) =>
  ({ type: ContentTypes.TEXT, text, groupId: 1, agentId }) as StoredContentPart;

const content = [
  lane('first reply', 'openAI__gpt-5.6___Planner'),
  lane('second reply', 'agent_reviewer____1'),
];

const columns = (props: Partial<ParallelContentRendererProps> = {}) => (
  <ParallelContentRenderer
    content={content}
    messageId="message-1"
    conversationId="convo-1"
    isSubmitting={false}
    showDecorations={false}
    renderPart={(part, idx) => (
      <p key={idx}>{part.type === ContentTypes.TEXT ? String(part.text) : null}</p>
    )}
    {...props}
  />
);

/** No host of any kind around the columns, as in an app that registered none. */
const renderColumns = (props: Partial<ParallelContentRendererProps> = {}) => render(columns(props));

const column = (text: string) =>
  within(screen.getByText(text).closest('[data-fold-column]') as HTMLElement);

describe('ParallelContentRenderer column headers', () => {
  it("heads each column with its agent's name when the host draws none", () => {
    renderColumns();

    expect(column('first reply').getByText('Planner')).toBeInTheDocument();
    expect(column('second reply').getByText('agent_reviewer')).toBeInTheDocument();
    expect(screen.getAllByTestId('column-icon')).toHaveLength(2);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('gives each header the branch the host supplies', () => {
    const branch = jest.fn();
    const useColumnBranch: UseColumnBranch = () => ({ branch, pending: false });
    render(
      <MessagePartsHostProvider host={createMessagePartsHost()}>
        {columns({ useColumnBranch })}
      </MessagePartsHostProvider>,
    );

    fireEvent.click(column('second reply').getByRole('button', { name: BRANCH }));

    expect(branch).toHaveBeenCalledWith({ messageId: 'message-1', agentId: 'agent_reviewer____1' });
    expect(screen.getAllByRole('button', { name: BRANCH })).toHaveLength(2);
  });

  it("draws the host's header in place of its own", () => {
    const useColumnBranch: UseColumnBranch = () => ({ branch: jest.fn(), pending: false });
    renderColumns({
      useColumnBranch,
      renderColumnHeader: ({ agentId, messageId, conversationId }) => (
        <h3>{`${agentId} in ${messageId} of ${conversationId}`}</h3>
      ),
    });

    expect(
      column('first reply').getByRole('heading', {
        name: 'openAI__gpt-5.6___Planner in message-1 of convo-1',
      }),
    ).toBeInTheDocument();
    expect(screen.queryByText('Planner')).not.toBeInTheDocument();
    expect(screen.queryByTestId('column-icon')).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});
