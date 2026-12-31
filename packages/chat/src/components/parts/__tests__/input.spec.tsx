/**
 * @jest-environment jsdom
 */
import { createStore, Provider } from 'jotai';
import userEvent from '@testing-library/user-event';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import type { Agents, ToolInputForm } from 'librechat-data-provider';
import type { ApprovalResumeCallbacks, ApprovalResumeHost } from '../../../react/approval';
import type { ToolRenderProps } from '../../partTypes';
import { ApprovalResumeHostProvider, pendingApprovalActionFamily } from '../../../react/approval';
import { keepSentToolInputs, toolInputDraftsAtom } from '../../../react/parts/inputs';
import { createMessagesHost } from '../../../__fixtures__/messagesHost';
import { MessagesHostProvider } from '../../../react/messages/host';
import { useToolPause } from '../../../react/parts/pause';
import { initEnglish } from '../../../__fixtures__/i18n';
import { HostedToolInput } from '../../approval/hosted';
import { partRenderers } from '../../partRenderers';
import AnsweredInputs from '../input/Answers';
import NestedInputs from '../input/Nested';

beforeAll(initEnglish);

const event: ToolInputForm = {
  server: 'Calendar',
  questions: [
    {
      key: 'event',
      kind: 'form',
      message: 'I need a few details to create the event.',
      fields: [
        { name: 'title', label: 'Title', kind: 'text', required: true },
        { name: 'length', label: 'Length in minutes', kind: 'number', min: 5, max: 480 },
        { name: 'invite', label: 'Send invitations', kind: 'boolean', default: true },
      ],
    },
  ],
};
const url = 'https://pay.invoices.example/approve/8f21c07e?invoice=2026-118';
const pay: ToolInputForm = {
  server: 'Invoices',
  questions: [{ key: 'pay', kind: 'link', message: 'Please approve the payment.', url }],
};

let send: jest.Mock<void, Parameters<NonNullable<ApprovalResumeHost['submitToolInputs']>>>;

function show(
  calls: Record<string, ToolInputForm>,
  { canAnswer = true, earlier = [] as Agents.ToolInputRecord[] } = {},
) {
  const store = createStore();
  const actionId = `action-${Math.random()}`;
  store.set(pendingApprovalActionFamily('chat'), {
    actionId,
    payload: {
      type: 'tool_input',
      id: actionId,
      requests: Object.entries(calls).map(([id, request]) => ({
        tool_call_id: id,
        name: id,
        arguments: {},
        request,
        round: 1,
      })),
    },
  } as unknown as Agents.PendingAction);
  send = jest.fn();
  const host: ApprovalResumeHost = {
    readFields: () => ({ conversationId: 'chat' }),
    submitToolApproval: jest.fn(),
    submitAskAnswer: jest.fn(),
    ...(canAnswer && { submitToolInputs: send }),
    readMessages: () => null,
  };
  const draw = (inputs: Agents.ToolInputRecord[] = []) => (
    <Provider store={store}>
      <ApprovalResumeHostProvider host={host}>
        {Object.entries(calls).map(([id, form]) => (
          <HostedToolInput
            key={id}
            toolCallId={id}
            inputs={[...earlier, { actionId, form }, ...inputs]}
          />
        ))}
      </ApprovalResumeHostProvider>
    </Provider>
  );
  const { rerender } = render(draw());
  return { store, actionId, ask: (input: Agents.ToolInputRecord) => rerender(draw([input])) };
}

const settle = (outcome: (callbacks: ApprovalResumeCallbacks) => void) =>
  act(() => outcome(send.mock.calls[send.mock.calls.length - 1][1]));

const press = (name: string) => userEvent.click(screen.getByRole('button', { name }));

describe('the question of a tool', () => {
  it('names who asks, and sends what the reader filled in', async () => {
    const { actionId, store } = show({ one: event });
    const card = screen.getByRole('form', {
      name: 'Calendar is asking I need a few details to create the event.',
    });
    expect(within(card).getByText(/Never enter a password here/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/^Title/), 'Lunch');
    await userEvent.type(screen.getByLabelText('Length in minutes'), '45{Enter}');
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toEqual({
      actionId,
      conversationId: 'chat',
      inputs: {
        one: {
          replies: {
            event: { action: 'accept', content: { title: 'Lunch', length: 45, invite: true } },
          },
        },
      },
    });
    expect(screen.getByText('Sending to Calendar')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
    settle(({ onSuccess }) => onSuccess());
    expect(store.get(pendingApprovalActionFamily('chat'))).toBeNull();
    expect(store.get(toolInputDraftsAtom)).toEqual({});
  });

  it('lets the call run on once its answer is sent, although the stream still has the question', () => {
    const store = createStore();
    const toolCall = {
      id: 'one',
      name: 'book',
      args: '{}',
      inputs: [{ actionId: 'a1', form: event }],
    };
    const Card = () => <p>{useToolPause() ?? 'runs'}</p>;
    render(
      <Provider store={store}>
        {partRenderers().wrapTool?.(<Card />, { toolCall, isSubmitting: true } as ToolRenderProps)}
      </Provider>,
    );
    expect(screen.queryByText('runs')).toBeNull();
    const request = { tool_call_id: 'one', name: 'book', arguments: {}, request: event, round: 1 };
    const asked = { type: 'tool_input' as const, id: 'a1', requests: [request] };
    act(() => keepSentToolInputs(store, 'a1', asked, { one: { replies: {} } }));
    expect(screen.getByText('runs')).toBeInTheDocument();
  });

  it('sends nothing while a field is wrong, and leads to the first one', async () => {
    show({ one: event });
    await userEvent.type(screen.getByLabelText('Length in minutes'), '900');
    await press('Send');
    expect(send).not.toHaveBeenCalled();
    const title = screen.getByLabelText(/^Title/);
    await waitFor(() => expect(title).toHaveFocus());
    expect(title).toHaveAccessibleDescription('This field is required.');
    expect(screen.getByLabelText('Length in minutes')).toHaveAccessibleDescription(
      'Enter a number from 5 to 480.',
    );
    await userEvent.type(title, 'Lunch');
    expect(title).toBeValid();
  });

  it('tells the tool when the reader declines', async () => {
    show({ one: event });
    await press('Decline');
    expect(send.mock.calls[0][0].inputs).toEqual({
      one: { replies: { event: { action: 'decline' } } },
    });
  });

  it('keeps what was typed when sending fails', async () => {
    show({ one: event });
    await userEvent.type(screen.getByLabelText(/^Title/), 'Lunch{Enter}');
    settle(({ onError }) => onError(new Error('offline')));
    expect(screen.getByRole('alert')).toHaveTextContent('could not be sent');
    expect(screen.getByLabelText(/^Title/)).toHaveValue('Lunch');
    await press('Send');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      'a built-in rule',
      { error: 'content_filter_block', rule: 'email_address', message: 'Submitted content…' },
      'Your answer was not sent. Found: email address. Remove it and try again.',
    ],
    [
      'the older filter',
      { error: 'message_filter_pii_block', message: 'Message contains a key. Remove it.' },
      'Your answer was not sent. Message contains a key. Remove it.',
    ],
    [
      'another failure',
      { error: 'Resume failed', message: 'Internal detail' },
      'Your answer could not be sent. Please try again.',
    ],
  ])('says why an answer was not taken: %s', async (_name, data, text) => {
    show({ one: event });
    await userEvent.type(screen.getByLabelText(/^Title/), 'ann@example.com{Enter}');
    settle(({ onError }) => onError({ response: { status: 400, data } }));
    expect(screen.getByRole('alert').textContent).toBe(text);
    expect(screen.getByLabelText(/^Title/)).toHaveValue('ann@example.com');
    await press('Send');
    expect(screen.queryByRole('alert')).toBeNull();
    settle(({ onError }) => onError(new Error('offline')));
    expect(screen.getByRole('alert')).toHaveTextContent(/^Your answer could not be sent/);
  });

  it('says when the question is over', async () => {
    show({ one: event });
    await press('Decline');
    settle(({ onError }) => onError({ response: { status: 409 } }));
    expect(screen.getByText(/Calendar no longer waits for this answer/)).toBeInTheDocument();
    expect(screen.queryByRole('form')).toBeNull();
  });

  it('sends the answers of several calls together, and lets the reader change one', async () => {
    show({ one: event, two: pay });
    const [first, second] = screen.getAllByRole('form');
    await userEvent.type(within(first).getByLabelText(/^Title/), 'Lunch{Enter}');
    expect(send).not.toHaveBeenCalled();
    expect(within(first).getByText('Sent together with your other answers.')).toBeInTheDocument();
    await userEvent.click(within(first).getByRole('button', { name: 'Change' }));
    await userEvent.type(within(first).getByLabelText(/^Title/), ' today{Enter}');
    await userEvent.click(within(second).getByRole('button', { name: 'Decline' }));
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].inputs).toEqual({
      one: {
        replies: { event: { action: 'accept', content: { title: 'Lunch today', invite: true } } },
      },
      two: { replies: { pay: { action: 'decline' } } },
    });
  });

  it('shows the whole address and opens the page only when asked to', async () => {
    const open = jest.spyOn(window, 'open').mockReturnValue(null);
    show({ one: pay });
    expect(screen.getByText('pay.invoices.example')).toBeInTheDocument();
    expect(screen.getByText(url)).toBeInTheDocument();
    expect(open).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'I’m done' })).toBeNull();
    await press('Open page');
    expect(open).toHaveBeenCalledWith(url, '_blank', 'noopener,noreferrer');
    expect(send).not.toHaveBeenCalled();
    await press('I’m done');
    expect(send.mock.calls[0][0].inputs).toEqual({
      one: { replies: { pay: { action: 'accept' } } },
    });
    open.mockRestore();
  });

  it('says that the tool still waits when it asks for the same page again', () => {
    const earlier = [
      {
        actionId: 'before',
        form: pay,
        answer: { replies: { pay: { action: 'accept' as const } } },
      },
    ];
    show({ one: pay }, { earlier });
    expect(screen.getByText(/Invoices still waits for you/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open again' })).toBeInTheDocument();
  });

  it('knows an answer sent from here, although the stream has the call without it', async () => {
    const open = jest.spyOn(window, 'open').mockReturnValue(null);
    const { ask } = show({ one: pay });
    await press('Open page');
    await press('I’m done');
    settle(({ onSuccess }) => onSuccess());
    expect(screen.queryByRole('form')).toBeNull();
    ask({ actionId: 'next', form: pay });
    expect(screen.getByText(/Invoices still waits for you/)).toBeInTheDocument();
    open.mockRestore();
  });

  it('warns about an address in letters that can look like others', () => {
    const [question] = pay.questions;
    show({
      one: {
        ...pay,
        questions: [{ ...question, url: 'https://xn--invoces-g2a.example/' } as typeof question],
      },
    });
    expect(screen.getByText(/letters that can look like others/)).toBeInTheDocument();
  });

  it('offers no controls where the question cannot be answered', () => {
    show({ one: event }, { canAnswer: false });
    expect(screen.getByText(/Only the person who started this answer/)).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});

describe('the question of a tool that a subagent runs', () => {
  const ask = (
    actionId: string,
    subagent: Agents.ToolInputInterruptPayload['subagent'],
    request = event,
  ) =>
    ({
      actionId,
      responseMessageId: 'reply',
      payload: {
        type: 'tool_input',
        id: actionId,
        ...(subagent && { subagent }),
        requests: [{ tool_call_id: 'deep', name: 'book', arguments: {}, request, round: 1 }],
      },
    }) as unknown as Agents.PendingAction;

  /** Draws the rows of two subagents, and gives back how to change what the run waits for. */
  const showRows = (first: Agents.PendingAction) => {
    const store = createStore();
    const pending = pendingApprovalActionFamily('chat');
    store.set(pending, first);
    send = jest.fn();
    const host: ApprovalResumeHost = {
      readFields: () => ({ conversationId: 'chat' }),
      submitToolApproval: jest.fn(),
      submitAskAnswer: jest.fn(),
      submitToolInputs: send,
      readMessages: () => null,
    };
    const agents = { finder: { id: 'finder', name: 'Room finder' } };
    const messages = createMessagesHost({ useAgentsMap: () => agents as never });
    render(
      <Provider store={store}>
        <MessagesHostProvider host={messages}>
          <ApprovalResumeHostProvider host={host}>
            {['one', 'two'].map((id) => (
              <div key={id} data-testid={id}>
                <NestedInputs conversationId="chat" toolCallId={id} />
              </div>
            ))}
          </ApprovalResumeHostProvider>
        </MessagesHostProvider>
      </Provider>,
    );
    return (next: Agents.PendingAction) => act(() => store.set(pending, next));
  };

  it('is shown at the row of that subagent, names it, and is answered there', async () => {
    showRows(ask('a', { agent_id: 'finder', parent_tool_call_id: 'two' }));
    expect(screen.getByTestId('one')).toBeEmptyDOMElement();
    expect(
      within(screen.getByTestId('two')).getByRole('form', {
        name: /^Room finder: Calendar is asking/,
      }),
    ).toBeInTheDocument();
    await press('Decline');
    expect(send.mock.calls[0][0]).toMatchObject({
      actionId: 'a',
      inputs: { deep: { replies: { event: { action: 'decline' } } } },
    });
    settle(({ onSuccess }) => onSuccess());
    expect(screen.queryByRole('form')).toBeNull();
  });

  it('is shown at the row of the reply when a subagent of a subagent asks', () => {
    showRows(ask('a', { agent_id: 'gone', parent_tool_call_id: 'below', path: ['one', 'below'] }));
    const card = within(screen.getByTestId('one')).getByRole('form', {
      name: /^Calendar is asking/,
    });
    expect(card).toBeInTheDocument();
    expect(screen.getByTestId('two')).toBeEmptyDOMElement();
  });

  it('is left to the call itself when no subagent asks', () => {
    showRows(ask('a', undefined));
    expect(screen.queryByRole('form')).toBeNull();
  });

  it('knows that the reader was on the page when the tool asks for it again', async () => {
    const open = jest.spyOn(window, 'open').mockReturnValue(null);
    const subagent = { agent_id: 'finder', parent_tool_call_id: 'one' };
    const askNext = showRows(ask('a', subagent, pay));
    await press('Open page');
    await press('I’m done');
    settle(({ onSuccess }) => onSuccess());
    askNext(ask('b', subagent, pay));
    expect(screen.getByText(/Invoices still waits for you/)).toBeInTheDocument();
    const other = { agent_id: 'finder', parent_tool_call_id: 'two' };
    for (const fresh of [
      ask('c', other, pay),
      { ...ask('d', subagent, pay), responseMessageId: 'next-reply' },
      { ...ask('e', subagent, pay), responseMessageId: undefined },
    ]) {
      askNext(fresh);
      expect(screen.getByRole('form')).toBeInTheDocument();
      expect(screen.queryByText(/still waits for you/)).toBeNull();
    }
    open.mockRestore();
  });

  it('ignores prototype keys on subagent ids and earlier sent calls', async () => {
    const subagent = { agent_id: 'toString', parent_tool_call_id: 'one' };
    const askNext = showRows(ask('a', subagent, pay));
    await press('Decline');
    settle(({ onSuccess }) => onSuccess());
    const protoAction = {
      actionId: 'b',
      responseMessageId: 'reply',
      payload: {
        type: 'tool_input',
        id: 'b',
        subagent,
        requests: [
          { tool_call_id: 'toString', name: 'book', arguments: {}, request: pay, round: 1 },
        ],
      },
    } as unknown as Agents.PendingAction;
    askNext(protoAction);
    const card = within(screen.getByTestId('one')).getByRole('form', {
      name: /^Invoices is asking/,
    });
    expect(card).toBeInTheDocument();
    expect(screen.queryByText(/still waits for you/)).toBeNull();
  });
});

it('lists the answers of a call with the labels the reader saw', () => {
  render(
    <AnsweredInputs
      server="Calendar"
      inputs={[
        {
          actionId: 'one',
          form: event,
          answer: {
            replies: { event: { action: 'accept', content: { title: 'Lunch', invite: true } } },
          },
        },
        { actionId: 'two', form: pay },
      ]}
    />,
  );
  expect(screen.getByText('You answered Calendar')).toBeInTheDocument();
  expect(screen.getAllByRole('definition').map((item) => item.textContent)).toEqual([
    'Lunch',
    'Yes',
  ]);
  expect(screen.queryByText('Please approve the payment.')).toBeNull();
});

it('handles field names and question keys that match Object.prototype', async () => {
  const protoForm: ToolInputForm = {
    server: 'Calendar',
    questions: [
      {
        key: 'toString',
        kind: 'form',
        message: 'Details',
        fields: [
          { name: 'toString', label: 'Label', kind: 'text', default: 'ok' },
          { name: 'constructor', label: 'Count', kind: 'number', default: 5 },
          { name: 'valueOf', label: 'Optional note', kind: 'text' },
        ],
      },
    ],
  };
  show({ one: protoForm });
  const labelInput = screen.getByLabelText('Label');
  const countInput = screen.getByLabelText('Count');
  expect(labelInput).toHaveValue('ok');
  expect(labelInput).toBeValid();
  expect(countInput).toHaveValue(5);
  expect(countInput).toBeValid();

  await press('Send');
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0].inputs).toEqual({
    one: {
      replies: {
        toString: { action: 'accept', content: { toString: 'ok', constructor: 5 } },
      },
    },
  });

  const { container } = render(
    <AnsweredInputs
      server="Calendar"
      inputs={[
        {
          actionId: 'done',
          form: protoForm,
          answer: {
            replies: { toString: { action: 'accept' as const, content: { toString: 'ok' } } },
          },
        },
      ]}
    />,
  );
  expect(
    within(container)
      .getAllByRole('definition')
      .map((item) => item.textContent),
  ).toEqual(['ok']);
});
