/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen } from '@testing-library/react';
import {
  APPROVAL_EXPIRED_ERROR,
  EModelEndpoint,
  ErrorTypes,
  ViolationTypes,
} from 'librechat-data-provider';
import type { Agent, TEndpointsConfig, TMessage } from 'librechat-data-provider';
import type { MessagePartsHost, SetKeyDialogProps } from '../../../react/host';
import type { ErrorEnvironment } from '../../../core/errors';
import { getStreamStartFailureText } from '../../../core/resumable/errors';
import { createMessagePartsHost } from '../../../__fixtures__/partsHost';
import ErrorMessage, { ERROR_CONNECTION_TEXT } from '../ErrorMessage';
import { MessagePartsHostProvider } from '../../../react/host';
import { initEnglish } from '../../../__fixtures__/i18n';
import ErrorText from '../ErrorText';

beforeAll(initEnglish);

const row = { messageId: 'reply-1', endpoint: 'openAI', model: 'gpt-x' } as TMessage;

const environment = (overrides: Partial<ErrorEnvironment> = {}): ErrorEnvironment => ({
  endpointsConfig: {
    openAI: { userProvide: true, userProvideURL: true },
    [EModelEndpoint.agents]: {},
  } as unknown as TEndpointsConfig,
  ...overrides,
});

function draw(node: React.ReactNode, host: Partial<MessagePartsHost> = {}) {
  return render(
    <MessagePartsHostProvider host={createMessagePartsHost(host)}>{node}</MessagePartsHostProvider>,
  );
}

const text = (payload: Record<string, unknown>) => JSON.stringify(payload);

describe('an error with no host members', () => {
  it('says in its own words that a request expired, naming no provider', () => {
    draw(<ErrorText text={APPROVAL_EXPIRED_ERROR} message={row} />);

    expect(screen.getByText('This request expired before it was answered.')).toBeInTheDocument();
    expect(screen.queryByText(/could not complete|provider/i)).not.toBeInTheDocument();
  });

  it('states a key failure in the generic sentence and offers no fix', () => {
    draw(<ErrorText text={text({ type: ErrorTypes.NO_USER_KEY })} message={row} />);

    expect(screen.getByText('An API key is required to send messages.')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('never claims the reader can edit the agent', () => {
    const agent = { id: 'agent_1', provider: 'openAI', model: 'gpt-x', isEditable: true } as Agent;
    draw(
      <ErrorText
        text={text({ type: ErrorTypes.INVALID_AGENT_PROVIDER, info: 'openAI' })}
        message={{ endpoint: EModelEndpoint.agents, model: 'agent_1' }}
      />,
      {
        useErrorEnvironment: () =>
          environment({ agentsMap: { agent_1: agent }, savedAgents: { agent_1: agent } }),
      },
    );

    expect(
      screen.getByText('Ask an administrator to select an available provider for this agent.'),
    ).toBeInTheDocument();
  });

  it('shows a balance in credits', () => {
    draw(
      <ErrorText
        text={text({ type: ViolationTypes.TOKEN_BALANCE, balance: 1000, tokenCost: 2500 })}
      />,
    );

    expect(
      screen.getByText(
        'You do not have enough token credits for this request. It needs 2,500 credits and your balance is 1,000.',
      ),
    ).toBeInTheDocument();
  });

  it('draws the error alone in its alert', () => {
    draw(<ErrorMessage text={text({ type: ErrorTypes.MODERATION })} message={row} />);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(/./);
    expect(alert.querySelector('button')).toBeNull();
  });
});

describe('an error with the host members', () => {
  it('names the provider and opens the host key dialog with the endpoint’s fields', () => {
    const dialogs: SetKeyDialogProps[] = [];
    draw(<ErrorText text={text({ type: ErrorTypes.NO_USER_KEY })} message={row} />, {
      useErrorEnvironment: () => environment(),
      renderSetKeyDialog: (props) => {
        dialogs.push(props);
        return <div role="dialog">key dialog</div>;
      },
    });

    expect(screen.getByText('Add your own OpenAI API key to send messages.')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button'));

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(dialogs[dialogs.length - 1]).toMatchObject({
      open: true,
      endpoint: 'openAI',
      userProvideURL: true,
    });
  });

  it('offers no key button where the host draws no key dialog', () => {
    draw(<ErrorText text={text({ type: ErrorTypes.NO_USER_KEY })} message={row} />, {
      useErrorEnvironment: () => environment(),
    });

    expect(screen.getByText('Add your own OpenAI API key to send messages.')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('sends the reader to the agent builder when the host says they may open it', () => {
    const agent = { id: 'agent_1', provider: 'openAI', model: 'gpt-x', isEditable: true } as Agent;
    draw(
      <ErrorText
        text={text({ type: ErrorTypes.INVALID_AGENT_PROVIDER, info: 'openAI' })}
        message={{ endpoint: EModelEndpoint.agents, model: 'agent_1' }}
      />,
      {
        useErrorEnvironment: () =>
          environment({ agentsMap: { agent_1: agent }, savedAgents: { agent_1: agent } }),
        useAgentBuilderAccess: () => ({ canUseBuilder: true, isAdmin: false }),
      },
    );

    expect(
      screen.getByText('Open the agent builder and select an available provider.'),
    ).toBeInTheDocument();
  });

  it('shows a balance in the host’s currency', () => {
    draw(
      <ErrorText
        text={text({
          type: ViolationTypes.TOKEN_BALANCE,
          balance: 1_000_000,
          tokenCost: 2_500_000,
        })}
      />,
      { useBalanceDisplay: () => ({ display: 'currency' }) },
    );

    expect(
      screen.getByText(
        'You do not have enough balance for this request. It costs $2.50 and your balance is $1.00.',
      ),
    ).toBeInTheDocument();
  });

  it('draws the host’s actions inside the alert, for the failed text and message', () => {
    const failure = text({ type: ErrorTypes.MODERATION });
    const renderErrorActions = jest.fn(() => <button type="button">Retry without files</button>);
    draw(<ErrorMessage text={failure} message={row} />, { renderErrorActions });

    expect(screen.getByRole('alert')).toContainElement(screen.getByRole('button'));
    expect(renderErrorActions).toHaveBeenCalledWith({ text: failure, messageId: 'reply-1' });
  });
});

describe('a failure LibreChat raised itself', () => {
  const message = 'Agent "Helper" is configured to use MCP tools, but none are available.';
  const failure = text({
    type: 'host_error',
    code: 'AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE',
    message,
  });

  it.each([
    ['at the start of a turn', failure],
    ['inside a run', `An error occurred while processing the request: ${failure}`],
    ['on a refused start', getStreamStartFailureText({ error: failure })],
  ])('names no provider %s', (_when, stored) => {
    draw(<ErrorText text={stored} message={row} />);

    expect(screen.getByText('This request could not be completed.')).toBeInTheDocument();
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(screen.queryByText(/OpenAI|provider/)).not.toBeInTheDocument();
  });

  it('renders localized copy directly for a coded pause-save host error before HostError', () => {
    const stored = text({
      type: ErrorTypes.HOST_ERROR,
      code: ErrorTypes.PAUSE_SAVE_FAILED,
      message: 'Server fallback text',
    });

    draw(<ErrorText text={stored} message={row} />);

    expect(
      screen.getByText('The reply could not be saved while it was waiting for your answer'),
    ).toBeInTheDocument();
    expect(screen.queryByText('This request could not be completed.')).not.toBeInTheDocument();
    expect(screen.queryByText('Server fallback text')).not.toBeInTheDocument();
  });

  it('falls back to the server message under HostError for an unknown host code', () => {
    const fallback = 'The reply could not be saved while it was waiting for your answer';
    const stored = text({
      type: ErrorTypes.HOST_ERROR,
      code: 'unknown_future_host_code',
      message: fallback,
    });

    draw(<ErrorText text={stored} message={row} />);

    expect(screen.getByText('This request could not be completed.')).toBeInTheDocument();
    expect(screen.getByText(fallback)).toBeInTheDocument();
    expect(screen.queryByText(/OpenAI|provider/)).not.toBeInTheDocument();
  });
});

describe('error text', () => {
  it('shows a content-filter block with its rule label, not as a provider failure', () => {
    /* The body `contentFilterBlockResponse` answers a filtered chat start with. */
    const block = getStreamStartFailureText({
      error: 'content_filter_block',
      message: 'Submitted content contains a credential (GitHub token). Remove it and try again.',
      source: 'messages',
      field: 'text',
    });
    draw(<ErrorText text={block} message={row} />);

    expect(
      screen.getByText('This message was blocked by a content filter, so it was not sent.'),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        'Submitted content contains a credential (GitHub token). Remove it and try again.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/could not complete this request/)).not.toBeInTheDocument();
    expect(screen.queryByText('content_filter_block')).not.toBeInTheDocument();
  });

  it.each([
    [{ rule: 'payment_card' }, 'Found: payment card number. Remove it and try again.'],
    [{ rule: 'phone_north_america' }, 'Found: phone number. Remove it and try again.'],
    [{ label: 'project name' }, 'Found: project name. Remove it and try again.'],
    [
      { rule: 'private-text' },
      'Private details could not be protected. Nothing was sent to the model.',
    ],
    [{ rule: 'constructor' }, 'The sentence of the server.'],
    [{}, 'The sentence of the server.'],
  ])('says in the language of the reader what was found: %j', (found, sentence) => {
    const block = getStreamStartFailureText({
      error: 'content_filter_block',
      message: 'The sentence of the server.',
      ...found,
    });
    draw(<ErrorText text={block} message={row} />);

    expect(screen.getByText(sentence)).toBeInTheDocument();
  });

  it.each([
    ['the text a failed run keeps', (text: string) => text],
    ['a failed start that carries it', (error: string) => getStreamStartFailureText({ error })],
  ])('says that a run was stopped, not that its message was not sent: %s', (_name, wrap) => {
    const text = wrap(
      JSON.stringify({
        error: 'content_filter_block',
        message: 'Submitted content contains a phone number. Remove it and try again.',
        source: 'memory',
        field: 'value',
        rule: 'phone_international',
        started: true,
      }),
    );
    draw(<ErrorText text={text} message={row} />);

    expect(screen.getByText('This response was stopped by a content filter.')).toBeInTheDocument();
    expect(screen.getByText('Found: phone number. Remove it and try again.')).toBeInTheDocument();
  });

  it('shows the sentence that an older server kept of a refused run', () => {
    const text = 'Submitted content contains a phone number. Remove it and try again.';
    draw(<ErrorText text={text} message={row} />);

    expect(screen.getByText(text, { exact: false })).toBeInTheDocument();
  });

  it('says a chat start refused for its agent is an access problem, not a provider failure', () => {
    /* The body the agents chat route answers a refused agent with, as a failed start keeps it. */
    const refusal = getStreamStartFailureText({
      error: 'Forbidden',
      message: 'Insufficient permissions to access this agent',
      type: ErrorTypes.AGENT_ACCESS,
    });
    draw(
      <ErrorText text={refusal} message={{ endpoint: EModelEndpoint.agents, model: 'agent_1' }} />,
    );

    expect(screen.getByText('You do not have access to this agent.')).toBeInTheDocument();
    expect(screen.queryByText(/model provider could not complete/)).not.toBeInTheDocument();
    expect(screen.queryByText('Forbidden')).not.toBeInTheDocument();
  });

  it.each([
    [
      'refused by the chat route',
      /* The body the agents chat route answers a deleted agent with, as a failed start keeps it. */
      getStreamStartFailureText({
        error: 'Not Found',
        message: 'agent not found',
        type: ErrorTypes.AGENT_NOT_FOUND,
      }),
    ],
    [
      'failed once its run started',
      /* An agent manager skips the route's check, so the run's own start names the code. */
      text({ status: 404, code: ErrorTypes.AGENT_NOT_FOUND, error: 'Agent not found' }),
    ],
  ])('says a turn sent to a deleted agent, %s, is about the agent', (_case, failure) => {
    draw(
      <ErrorText text={failure} message={{ endpoint: EModelEndpoint.agents, model: 'agent_1' }} />,
    );

    expect(screen.getByText('This agent is no longer available.')).toBeInTheDocument();
    expect(screen.queryByText(/model provider could not complete/)).not.toBeInTheDocument();
    expect(screen.queryByText(/not found/i)).not.toBeInTheDocument();
  });

  it.each([
    [
      'at its start',
      /* What the chat route stores for a start the subscription's host refused. */
      text({
        status: 403,
        code: ErrorTypes.SUBSCRIPTION_RUN_REFUSED,
        error: 'subscription_run_refused: binding_mismatch',
      }),
    ],
    [
      'when its owner answered an approval',
      /* What the resume route publishes for a resume the subscription's host refused. */
      text({ type: ErrorTypes.SUBSCRIPTION_RUN_REFUSED }),
    ],
  ])('says in words that a subscription run was refused %s', (_case, failure) => {
    draw(
      <ErrorText text={failure} message={{ endpoint: EModelEndpoint.agents, model: 'agent_1' }} />,
    );

    expect(screen.getByText(/^This run was not carried out\./)).toBeInTheDocument();
    expect(screen.getByText(/Events section/)).toBeInTheDocument();
    // Never a code: not the run record's, not the route's, and no MCP status to sign in for.
    expect(screen.queryByText(/subscription_run_refused|binding_mismatch|mcp_/)).toBeNull();
    expect(screen.queryByText(/model provider could not complete/)).not.toBeInTheDocument();
    expect(screen.queryByText(/did not report a reason/)).not.toBeInTheDocument();
  });

  it.each([
    [
      'refused before stream start',
      getStreamStartFailureText({
        status: 400,
        code: ErrorTypes.CODE_INTERPRETER_SPREADSHEET_UNAVAILABLE,
        error:
          'An attached spreadsheet was uploaded for Code Interpreter without extracted text. Enable Run Code or reattach the file with Run Code disabled.',
      }),
    ],
    [
      'persisted with only its code',
      text({ code: ErrorTypes.CODE_INTERPRETER_SPREADSHEET_UNAVAILABLE }),
    ],
  ])(
    'localizes an unextracted spreadsheet refusal %s without an upstream headline',
    (_case, failure) => {
      draw(
        <ErrorText
          text={failure}
          message={{ endpoint: EModelEndpoint.agents, model: 'agent_1' }}
        />,
      );

      expect(
        screen.getByText(
          'An attached spreadsheet was uploaded for Code Interpreter without extracted text. Enable Run Code or reattach the file with Run Code disabled.',
        ),
      ).toBeInTheDocument();
      expect(screen.queryByText(/model provider could not complete/)).not.toBeInTheDocument();
      expect(screen.queryByText(/did not report a reason/)).not.toBeInTheDocument();
    },
  );

  it('treats a payload typed with an inherited name as unexplained, not as a card', () => {
    draw(<ErrorText text={text({ type: 'constructor' })} />);

    expect(
      screen.getByText('This response failed and the provider did not report a reason.'),
    ).toBeInTheDocument();
  });

  it('opens a long provider detail on request', () => {
    const detail = 'line one\nline two of the provider body';
    draw(<ErrorText text={text({ type: ErrorTypes.GOOGLE_ERROR, info: detail })} />);

    const disclosure = screen.getByRole('button', { name: 'Provider response' });
    const panel = document.getElementById(disclosure.getAttribute('aria-controls') ?? '');
    expect(disclosure).toHaveAttribute('aria-expanded', 'false');
    expect(panel).toHaveAttribute('data-expanded', 'false');
    expect(panel).toHaveClass('part-expand');
    expect(panel?.firstElementChild).toHaveClass('min-w-0');

    fireEvent.click(disclosure);

    expect(disclosure).toHaveAttribute('aria-expanded', 'true');
    expect(panel).toHaveAttribute('data-expanded', 'true');
  });

  it('constrains unbreakable URLs and emails within the error alert box', () => {
    const longUrl =
      'https://example.com/workspaces/acme/projects/2026-q3-launch/docs/9f8e7d6c5b4a?tab=comments&filter=unresolved';
    draw(<ErrorMessage text={`Upstream error at ${longUrl}`} message={row} />);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveClass('max-w-full', 'min-w-0', 'wrap-anywhere');
    expect(alert).toHaveTextContent(longUrl);
  });

  it('allows long action button labels to wrap instead of overflowing narrow error boxes', () => {
    draw(<ErrorText text={text({ type: ErrorTypes.NO_USER_KEY })} message={row} />, {
      useErrorEnvironment: () => environment(),
      renderSetKeyDialog: () => null,
    });

    const action = screen.getByRole('button');
    expect(action).toHaveClass('max-w-full', 'whitespace-normal', 'h-auto');
  });

  it('names a remote A2A or coding runtime agent instead of its unused stored provider', () => {
    const a2aAgent = {
      id: 'agent_a2a',
      name: 'Atlas Live A2A',
      provider: 'openAI',
      model: 'gpt-x',
      runtime: 'a2a',
    } as unknown as Agent;
    const codingAgent = {
      id: 'agent_coding',
      name: 'Codex Runner',
      provider: 'openAI',
      model: 'gpt-x',
      runtime: 'other',
    } as unknown as Agent;
    const unnamedA2A = {
      id: 'agent_a2a_unnamed',
      name: '  ',
      provider: 'openAI',
      model: 'gpt-x',
      runtime: 'a2a',
    } as unknown as Agent;
    const normalAgent = {
      id: 'agent_normal',
      name: 'Local Helper',
      provider: 'openAI',
      model: 'gpt-x',
    } as Agent;
    const agentsMap = {
      agent_a2a: a2aAgent,
      agent_coding: codingAgent,
      agent_a2a_unnamed: unnamedA2A,
      agent_normal: normalAgent,
    };
    const host = {
      useErrorEnvironment: () => environment({ agentsMap, savedAgents: agentsMap }),
      renderSetKeyDialog: () => <div role="dialog">key dialog</div>,
    };

    const reason = 'The run stopped before it finished';
    const { rerender } = draw(
      <ErrorText text={reason} message={{ endpoint: EModelEndpoint.agents, model: 'agent_a2a' }} />,
      host,
    );
    expect(screen.getByText('Atlas Live A2A could not complete this request.')).toBeInTheDocument();
    expect(screen.queryByText(/OpenAI/)).not.toBeInTheDocument();

    rerender(
      <MessagePartsHostProvider host={createMessagePartsHost(host)}>
        <ErrorText
          text={reason}
          message={{ endpoint: EModelEndpoint.agents, model: 'agent_coding' }}
        />
      </MessagePartsHostProvider>,
    );
    expect(screen.getByText('Codex Runner could not complete this request.')).toBeInTheDocument();
    expect(screen.queryByText(/OpenAI/)).not.toBeInTheDocument();

    rerender(
      <MessagePartsHostProvider host={createMessagePartsHost(host)}>
        <ErrorText
          text={reason}
          message={{ endpoint: EModelEndpoint.agents, model: 'agent_a2a_unnamed' }}
        />
      </MessagePartsHostProvider>,
    );
    expect(screen.getByText('The remote agent could not complete the task.')).toBeInTheDocument();
    expect(screen.queryByText(/OpenAI/)).not.toBeInTheDocument();

    rerender(
      <MessagePartsHostProvider host={createMessagePartsHost(host)}>
        <ErrorText
          text={text({ type: ErrorTypes.NO_USER_KEY })}
          message={{ endpoint: EModelEndpoint.agents, model: 'agent_a2a' }}
        />
      </MessagePartsHostProvider>,
    );
    expect(screen.getByText('An API key is required to send messages.')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();

    rerender(
      <MessagePartsHostProvider host={createMessagePartsHost(host)}>
        <ErrorText
          text={reason}
          message={{ endpoint: EModelEndpoint.agents, model: 'agent_normal' }}
        />
      </MessagePartsHostProvider>,
    );
    expect(screen.getByText('OpenAI could not complete this request.')).toBeInTheDocument();
  });
});

describe('a turn that never reached the server', () => {
  it.each([
    [true, 'Error connecting to server, try refreshing the page.'],
    [false, "You're offline. Check your connection and try again."],
  ])('says so in the copy color, naming an offline browser (online: %s)', (online, copy) => {
    const onLine = jest.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(online);
    draw(<ErrorMessage text={ERROR_CONNECTION_TEXT} message={row} />);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(copy);
    expect(alert).toHaveClass('text-text-secondary', 'max-w-full', 'wrap-anywhere');
    expect(alert).not.toHaveClass('text-status-error');
    onLine.mockRestore();
  });
});
