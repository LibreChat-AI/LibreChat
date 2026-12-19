/**
 * @jest-environment jsdom
 */
import { EModelEndpoint } from 'librechat-data-provider';
import { fireEvent, render, screen } from '@testing-library/react';
import type { Agent, TEndpointsConfig } from 'librechat-data-provider';
import type { ColumnBranchOutcome, UseColumnBranch } from '../ColumnHeader';
import type { MessagePartsToast } from '../../react/host';
import { createMessagePartsHost } from '../../__fixtures__/partsHost';
import { createMessagesHost } from '../../__fixtures__/messagesHost';
import { MessagesHostProvider } from '../../react/messages/host';
import { MessagePartsHostProvider } from '../../react/host';
import { initEnglish } from '../../__fixtures__/i18n';
import ColumnHeader from '../ColumnHeader';

jest.mock('../icons/MessageEndpointIcon', () => ({
  __esModule: true,
  default: (props: Record<string, unknown>) => (
    <span
      data-testid="column-icon"
      data-endpoint={String(props.endpoint)}
      data-model={String(props.model)}
      data-icon-url={String(props.iconURL)}
      data-agent-name={String(props.agentName)}
    />
  ),
}));

beforeAll(initEnglish);

const BRANCH = 'Create branch from this response';

const researcher = {
  id: 'agent_research',
  name: 'Researcher',
  model: 'claude-fable-5-2',
  avatar: { filepath: '/images/researcher.png' },
  is_official: true,
} as Agent;

type Props = Parameters<typeof ColumnHeader>[0];

const renderHeader = (
  props: Partial<Props> = {},
  {
    toast = jest.fn(),
    endpointsConfig,
  }: { toast?: MessagePartsToast; endpointsConfig?: TEndpointsConfig } = {},
) =>
  render(
    <MessagePartsHostProvider host={createMessagePartsHost({ useToast: () => toast })}>
      <MessagesHostProvider
        host={createMessagesHost({
          useAgentsMap: () => ({ agent_research: researcher }),
          useEndpointsConfig: () => endpointsConfig,
          renderOfficialAgentAdornment: () => <span role="img" aria-label="Official" />,
        })}
      >
        <ColumnHeader
          agentId="agent_research"
          messageId="message-1"
          conversationId="convo-1"
          isSubmitting={false}
          {...props}
        />
      </MessagesHostProvider>
    </MessagePartsHostProvider>,
  );

/** A branch hook that records what it is asked and keeps the outcome it was handed. */
const createBranch = (pending = false) => {
  const branch = jest.fn();
  const seen: { conversationId?: string | null; outcome?: ColumnBranchOutcome } = {};
  const useBranch: UseColumnBranch = (conversationId, outcome) => {
    seen.conversationId = conversationId;
    seen.outcome = outcome;
    return { branch, pending };
  };
  return { branch, seen, useBranch };
};

describe('ColumnHeader', () => {
  it('names a saved agent and draws its avatar, whatever suffix tells its column apart', () => {
    renderHeader({ agentId: 'agent_research____1' });

    expect(screen.getByText('Researcher')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Official' })).toBeInTheDocument();
    const icon = screen.getByTestId('column-icon');
    expect(icon).toHaveAttribute('data-endpoint', EModelEndpoint.agents);
    expect(icon).toHaveAttribute('data-model', 'claude-fable-5-2');
    expect(icon).toHaveAttribute('data-icon-url', '/images/researcher.png');
    expect(icon).toHaveAttribute('data-agent-name', 'Researcher');
  });

  it('does not draw an official badge for an uncertified agent', () => {
    render(
      <MessagesHostProvider
        host={createMessagesHost({
          useAgentsMap: () => ({
            agent_research: { ...researcher, is_official: false },
          }),
          renderOfficialAgentAdornment: () => <span role="img" aria-label="Official" />,
        })}
      >
        <MessagePartsHostProvider host={createMessagePartsHost()}>
          <ColumnHeader agentId="agent_research" messageId="message-1" isSubmitting={false} />
        </MessagePartsHostProvider>
      </MessagesHostProvider>,
    );

    expect(screen.queryByRole('img', { name: 'Official' })).not.toBeInTheDocument();
  });

  it('names a model picked for the turn by its sender, on its own endpoint', () => {
    renderHeader({ agentId: 'openAI__gpt-5.6___Planner____1' });

    expect(screen.getByText('Planner')).toBeInTheDocument();
    const icon = screen.getByTestId('column-icon');
    expect(icon).toHaveAttribute('data-endpoint', 'openAI');
    expect(icon).toHaveAttribute('data-model', 'gpt-5.6');
    expect(icon).toHaveAttribute('data-icon-url', '');
  });

  it('names a model with no sender by the model', () => {
    renderHeader({ agentId: 'anthropic__claude-fable-5-2' });

    expect(screen.getByText('claude-fable-5-2')).toBeInTheDocument();
    expect(screen.getByTestId('column-icon')).toHaveAttribute('data-endpoint', 'anthropic');
  });

  it('uses a configured custom endpoint model label when no sender is set', () => {
    renderHeader(
      { agentId: 'Gateway__claude-opus-4-8' },
      {
        endpointsConfig: {
          Gateway: { order: 0, modelLabels: { 'claude-opus-4-8': 'Opus 4.8' } },
        },
      },
    );

    expect(screen.getByText('Opus 4.8')).toBeInTheDocument();
    expect(screen.getByTestId('column-icon')).toHaveAttribute('data-model', 'claude-opus-4-8');
  });

  it('prefers an explicit sender over a model label', () => {
    renderHeader(
      { agentId: 'Gateway__claude-opus-4-8___MyGateway' },
      {
        endpointsConfig: {
          Gateway: { order: 0, modelLabels: { 'claude-opus-4-8': 'Opus 4.8' } },
        },
      },
    );

    expect(screen.getByText('MyGateway')).toBeInTheDocument();
  });

  it('shows an id it cannot place as it is, without its suffix', () => {
    renderHeader({ agentId: 'agent_unknown____2' });

    expect(screen.getByText('agent_unknown')).toBeInTheDocument();
    expect(screen.getByTestId('column-icon')).toHaveAttribute(
      'data-endpoint',
      EModelEndpoint.agents,
    );
  });

  it('falls back to a localized name for a column with no agent', () => {
    renderHeader({ agentId: '' });

    expect(screen.getByText('Agent')).toBeInTheDocument();
  });

  it('shows when the message was sent', () => {
    renderHeader({ createdAt: '2026-11-29T10:15:00.000Z' });

    expect(document.querySelector('time')).toHaveAttribute('dateTime', '2026-11-29T10:15:00.000Z');
  });

  it('has no branch button in an app that cannot branch', () => {
    renderHeader();

    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it("branches from its agent's column through the host", () => {
    const { branch, seen, useBranch } = createBranch();
    renderHeader({ agentId: 'agent_research____1', useBranch });

    fireEvent.click(screen.getByRole('button', { name: BRANCH }));

    expect(seen.conversationId).toBe('convo-1');
    expect(branch).toHaveBeenCalledTimes(1);
    expect(branch).toHaveBeenCalledWith({
      messageId: 'message-1',
      agentId: 'agent_research____1',
    });
  });

  it('keeps the button out of reach, in place, while the reply is still streaming', () => {
    const { branch, useBranch } = createBranch();
    renderHeader({ isSubmitting: true, useBranch });

    const button = screen.getByRole('button', { name: BRANCH, hidden: true });
    expect(button).toBeDisabled();
    expect(button).toHaveClass('invisible');
    fireEvent.click(button);
    expect(branch).not.toHaveBeenCalled();
  });

  it('disables the button, still visible, while a branch is being created', () => {
    const { branch, useBranch } = createBranch(true);
    renderHeader({ useBranch });

    const button = screen.getByRole('button', { name: BRANCH });
    expect(button).toBeDisabled();
    expect(button).not.toHaveClass('invisible');
    fireEvent.click(button);
    expect(branch).not.toHaveBeenCalled();
  });

  it('reports how the branch settled in a toast', () => {
    const toast = jest.fn();
    const { seen, useBranch } = createBranch();
    renderHeader({ useBranch }, { toast });

    seen.outcome?.onSuccess();
    expect(toast).toHaveBeenLastCalledWith({
      message: 'Branch created successfully',
      status: 'success',
    });

    seen.outcome?.onError();
    expect(toast).toHaveBeenLastCalledWith({ message: 'Failed to create branch', status: 'error' });
  });
});
