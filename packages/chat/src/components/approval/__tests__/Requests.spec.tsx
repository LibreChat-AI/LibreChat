/**
 * @jest-environment jsdom
 */
import React from 'react';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import { subscribeReason } from 'librechat-data-provider';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { Agents } from 'librechat-data-provider';
import type { ApprovalResumeCallbacks, ApprovalResumeHost } from '../../../react/approval';
import type { ResumeSubmitTransport } from '../context';
import type { PendingApproval } from '../reviews';
import { pendingApprovalActionFamily, ApprovalResumeHostProvider } from '../../../react/approval';
import { PendingToolApprovalPanel, ToolApprovalRequests } from '../Review';
import ApprovalProvider, { ResumeSubmitContext } from '../context';
import { approvalTextAtom } from '../../../react/parts/unsent';
import { ChatContext } from '../../../react/chat/context';
import ToolApproval from '../ToolApproval';
import { Seated } from '../../travel';

type Decision = Agents.ToolApprovalDecisionType;
type Call = {
  name?: string;
  args?: Record<string, unknown>;
  allowed?: Decision[];
  description?: string;
  config?: Partial<Agents.ToolApprovalInterruptPayload['review_configs'][number]>;
};

const CHAT = 'conversation-1';
const localize = (key: string, values?: Record<string, string | number>) =>
  values ? `${key} ${Object.values(values).join('|')}` : key;

let count = 0;
/** Every request is a new one, as the time it was first shown is kept for the page's lifetime. */
function setup(
  calls: Call[],
  { thread = false, seats = false, settle = true, known = true, changes = false } = {},
  /** Sends through the chat itself instead of a transport of its own. */
  host?: ApprovalResumeHost,
  store = createStore(),
) {
  const actionId = `action-${(count += 1)}`;
  const configs = calls.map(({ name = 'bash_tool', allowed, config }, index) => ({
    action_name: name,
    tool_call_id: `call-${index}`,
    allowed_decisions: allowed ?? (['approve', 'reject', 'edit', 'respond'] as Decision[]),
    ...config,
  }));
  const pendingAction: Agents.PendingAction = {
    actionId,
    streamId: 'stream-1',
    conversationId: CHAT,
    createdAt: 1000,
    payload: {
      type: 'tool_approval',
      action_requests: calls.map(({ name = 'bash_tool', args, description }, index) => ({
        name,
        description,
        source: name === 'bash_tool' ? 'librechat_code' : undefined,
        tool_call_id: `call-${index}`,
        arguments: args ?? { intent: `Do step ${index + 1}`, command: `step ${index + 1}` },
      })),
      review_configs: configs,
    },
  };
  store.set(pendingApprovalActionFamily(CHAT), pendingAction);
  const submit = jest.fn<Promise<void>, [string, Agents.ToolApprovalResolution[]]>(() =>
    Promise.resolve(),
  );
  const transport: ResumeSubmitTransport = {
    submitToolApproval: submit,
    submitAskAnswer: () => Promise.resolve(),
  };
  const chat = (
    <ResumeSubmitContext.Provider value={host == null ? transport : null}>
      <ChatContext.Provider value={{ conversation: { conversationId: CHAT } } as never}>
        <ApprovalProvider pendingAction={known ? pendingAction : undefined}>
          {thread &&
            configs.map((config) => (
              <ToolApproval
                key={config.tool_call_id}
                approval={{ ...config, actionId }}
                toolCallId={config.tool_call_id}
                args={{}}
              />
            ))}
          {seats && (
            <div data-chat-view="">
              <div data-chat-scroll="">
                <div data-chat-content="" data-testid="chat">
                  {configs.map(({ tool_call_id: call }) => (
                    <Seated key={call} call={call} actionId={actionId}>
                      {call}
                    </Seated>
                  ))}
                </div>
              </div>
            </div>
          )}
          <PendingToolApprovalPanel
            oneClick
            action={changes ? <button type="button">Changes</button> : undefined}
            conversationId={CHAT}
            localize={localize}
            renderRequest={() => null}
          />
        </ApprovalProvider>
      </ChatContext.Provider>
    </ResumeSubmitContext.Provider>
  );
  const draw = (isOpen: boolean) => (
    <JotaiProvider store={store}>
      {isOpen &&
        (host == null ? (
          chat
        ) : (
          <ApprovalResumeHostProvider host={host}>{chat}</ApprovalResumeHostProvider>
        ))}
    </JotaiProvider>
  );
  const view = render(draw(true));
  /** Leaves the chat, or comes back to it. */
  const show = (isOpen: boolean) => view.rerender(draw(isOpen));
  if (settle) act(() => void jest.advanceTimersByTime(600));
  /** What the server allows for each call from now on. */
  const offer = (changed: Partial<PendingApproval['payload']['review_configs'][number]>) =>
    act(() =>
      store.set(pendingApprovalActionFamily(CHAT), {
        ...pendingAction,
        payload: {
          ...pendingAction.payload,
          review_configs: configs.map((config) => ({ ...config, ...changed })),
        } as PendingApproval['payload'],
      }),
    );
  /** What each request to the server carried. */
  const sent = () => submit.mock.calls.map(([, decisions]) => decisions);
  return { ...view, submit, sent, offer, show, store, actionId };
}

const card = (title: string) => within(screen.getByRole('group', { name: new RegExp(title) }));
const button = (name: string) => screen.getByRole('button', { name });
const press = (name: string) => fireEvent.click(button(name));

beforeAll(async () => {
  const translation = {
    com_ui_approve_always_scope: 'not again for {{0}}',
    com_ui_approval_hidden_characters: 'hidden: {{0}}',
  };
  await i18next.use(initReactI18next).init({ lng: 'en', resources: { en: { translation } } });
});
beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('a request that one press decides', () => {
  it.each([1, 3])('opens the shared control without deciding any of %i requests', (count) => {
    const { sent } = setup(
      Array.from({ length: count }, () => ({})),
      { changes: true },
    );
    press('Changes');
    expect(sent()).toEqual([]);
    expect(button('Changes')).toBeEnabled();
  });

  it('sends an approval once, however often it is pressed', async () => {
    const { sent } = setup([{}]);
    const approve = button('com_ui_approve');
    fireEvent.click(approve);
    fireEvent.click(approve);
    await act(async () => undefined);
    expect(sent()).toEqual([[{ tool_call_id: 'call-0', decision: 'approve' }]]);
  });

  it('does not decide with a key that is still held from before', () => {
    setup([{}]);
    expect(fireEvent.keyDown(button('com_ui_approve'), { key: 'Enter', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(button('com_ui_approve'), { key: 'Enter' })).toBe(true);
  });

  it('takes no decision in its first moment, also after a move', async () => {
    const { sent } = setup([{}], { settle: false, seats: true });
    press('com_ui_approve');
    press('com_ui_reject');
    expect(sent()).toEqual([]);
    act(() => void jest.advanceTimersByTime(600));
    press('com_ui_approval_to_chat');
    press('com_ui_reject');
    await act(async () => undefined);
    expect(sent()).toEqual([[{ tool_call_id: 'call-0', decision: 'reject' }]]);
  });

  it('offers only what the server allows', () => {
    setup([{ allowed: ['approve', 'respond'] }]);
    expect(screen.queryByRole('button', { name: 'com_ui_reject' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'com_ui_approval_more' })).toBeNull();
    expect(button('com_ui_approve')).toBeEnabled();
    expect(button('com_ui_respond')).toBeEnabled();
  });

  it('can still be edited where a plain approval is not allowed', async () => {
    const { sent } = setup([{ allowed: ['edit', 'reject'] }]);
    press('com_ui_edit_first');
    press('com_ui_approve');
    await act(async () => undefined);
    expect(sent()[0][0]).toMatchObject({
      decision: 'edit',
      editedArguments: { command: 'step 1' },
    });
  });

  it('says so when it cannot be answered from here', () => {
    setup([{ allowed: [] }]);
    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_approval_unavailable');
    expect(screen.queryByRole('button', { name: 'com_ui_approve' })).toBeNull();
  });

  it('says why the answer did not get through and takes it again', async () => {
    const { submit, sent } = setup([{}]);
    submit.mockImplementationOnce(() => Promise.reject(new Error('offline')));
    press('com_ui_approve');
    await act(async () => undefined);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    /** The second half of a double click. */
    act(() => void jest.advanceTimersByTime(75));
    press('com_ui_approve');
    await act(async () => undefined);
    expect(sent()).toHaveLength(1);
    act(() => void jest.advanceTimersByTime(400));
    press('com_ui_approve');
    await act(async () => undefined);
    expect(sent()).toHaveLength(2);
  });

  it('says once what was decided', async () => {
    setup([{}]);
    press('com_ui_approve');
    await act(async () => undefined);
    expect(screen.getByRole('status')).toHaveTextContent('Do step 1: com_ui_approved.');
  });

  it('has nothing to decide without a request', () => {
    setup([]);
    expect(screen.queryByRole('region')).toBeNull();
  });
});

describe('what a request shows', () => {
  const file = { path: 'docs/readme.txt', content: 'abc', intent: 'Write the guide' };
  it.each([
    ['the file', { name: 'create_file', args: file }, 'docs/readme.txt'],
    [
      'the tool and its connection',
      { name: 'send_mail_mcp_demo', args: { intent: 'Send a message' } },
      'send_mail (demo)',
    ],
  ])('names %s beside the words of the agent', (_, call, touched) => {
    setup([call]);
    expect(screen.getByRole('group')).toHaveTextContent(touched);
  });

  it('has all of a long command', () => {
    setup([{ args: { command: `${'echo first\n'.repeat(200)}echo last` } }]);
    expect(screen.getByRole('group')).toHaveTextContent('echo last');
  });

  it('writes out characters nobody can see, and names them while they are edited', async () => {
    const command = 'echo a\u202eb\u200b';
    const { sent } = setup([{ args: { command } }]);
    expect(screen.getByRole('group')).toHaveTextContent('echo a\\u202eb\\u200b');
    press('com_ui_approval_more');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'com_ui_edit_first' }));
    expect(screen.getByRole('textbox')).toHaveValue(command);
    expect(screen.getByText(/U\+202E, U\+200B/)).toBeInTheDocument();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: `${command} c` } });
    press('com_ui_approve');
    await act(async () => undefined);
    expect(sent()[0][0].editedArguments).toEqual({ command: `${command} c` });
  });
});

describe('a server that offers less while the run waits', () => {
  it('closes a field whose answer it would not take any more', async () => {
    const { offer } = setup([{ allowed: ['edit', 'reject'] }]);
    press('com_ui_edit_first');
    offer({ allowed_decisions: ['reject'] });
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getAllByRole('button', { name: /^com_ui_(?!approval)/ })).toHaveLength(1);
  });

  it('opens a decided row again', async () => {
    const mail = { name: 'mail', args: { to: 'a' }, config: { allow_always: true } };
    const { offer, sent } = setup([mail, {}]);
    fireEvent.click(card('mail').getByRole('button', { name: 'com_ui_approval_more' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /com_ui_approve_always/ }));
    offer({ allow_always: false });
    expect(card('mail').getByRole('button', { name: 'com_ui_approve' })).toBeEnabled();
    fireEvent.click(card('Do step 2').getByRole('button', { name: 'com_ui_approve' }));
    await act(async () => undefined);
    expect(sent()).toEqual([]);
  });
});

describe('changing the call first', () => {
  const edit = async () => {
    press('com_ui_approval_more');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'com_ui_edit_first' }));
    return screen.getByRole('textbox');
  };

  it('opens both fields with the restored words and keeps the unedited arguments', async () => {
    const { store, actionId, sent } = setup([{ args: { command: 'original', timeout: 10 } }]);
    act(() =>
      store.set(approvalTextAtom, {
        [actionId]: { 'call-0:editText': 'updated', 'call-0:responseText': 'check first' },
      }),
    );
    press('com_ui_respond');
    expect(screen.getByRole('textbox')).toHaveValue('check first');
    press('com_ui_back');
    expect(await edit()).toHaveValue('updated');
    press('com_ui_approve');
    await act(async () => undefined);
    expect(sent()[0][0].editedArguments).toEqual({ command: 'updated', timeout: 10 });
  });

  it('changes the command and keeps the rest of the call', async () => {
    const args = { intent: 'Test it', command: 'npm test', timeout: 5 };
    const { sent } = setup([{ args }]);
    const field = await edit();
    expect(field).toHaveValue('npm test');
    fireEvent.change(field, { target: { value: ' ' } });
    expect(button('com_ui_approve')).toBeDisabled();
    fireEvent.change(field, { target: { value: 'npm test -- mail' } });
    press('com_ui_approve');
    await act(async () => undefined);
    expect(sent()).toEqual([
      [
        {
          tool_call_id: 'call-0',
          decision: 'edit',
          editedArguments: { ...args, command: 'npm test -- mail' },
        },
      ],
    ]);
  });

  it('changes all of a connected tool that has a command among its arguments', async () => {
    setup([{ name: 'remote_mcp_box', args: { host: 'shop', command: 'ls' } }]);
    expect(await edit()).toHaveValue('{\n  "host": "shop",\n  "command": "ls"\n}');
  });

  it('is an ordinary approval when nothing was changed', async () => {
    const { sent } = setup([
      { name: 'send_mail', args: { intent: 'Send a mail', to: 'a@example.com' } },
    ]);
    expect(await edit()).toHaveValue('{\n  "to": "a@example.com"\n}');
    press('com_ui_approve');
    await act(async () => undefined);
    expect(sent()).toEqual([[{ tool_call_id: 'call-0', decision: 'approve' }]]);
  });

  it('goes back with Escape and keeps what was typed', async () => {
    setup([{}]);
    const field = await edit();
    fireEvent.change(field, { target: { value: 'step one' } });
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(button('com_ui_approve')).toHaveFocus();
    expect(await edit()).toHaveValue('step one');
  });
});

describe('always allowing a tool', () => {
  it('is offered with what it covers, and sent along', async () => {
    const { sent } = setup([
      { name: 'send_mail', args: { to: 'a' }, config: { allow_always: true } },
    ]);
    press('com_ui_approval_more');
    const item = await screen.findByRole('menuitem', { name: /com_ui_approve_always/ });
    expect(item).toHaveTextContent('not again for send_mail');
    fireEvent.click(item);
    await act(async () => undefined);
    expect(sent()).toEqual([[{ tool_call_id: 'call-0', decision: 'approve', scope: 'session' }]]);
  });

  it('cannot be chosen where the server cannot remember it, and says why', async () => {
    const { sent } = setup([{ config: { remember_unavailable: 'connection' } }]);
    press('com_ui_approval_more');
    const item = await screen.findByRole('menuitem', { name: /com_ui_approve_always/ });
    expect(item).toHaveTextContent('com_ui_approve_never_connection');
    fireEvent.click(item);
    await act(async () => undefined);
    expect(sent()).toEqual([]);
  });
});

describe('several requests of one stop', () => {
  it('sends them together after the last, and lets each be taken back until then', async () => {
    const { sent } = setup([{}, {}]);
    fireEvent.click(card('Do step 1').getByRole('button', { name: 'com_ui_approve' }));
    act(() => void jest.advanceTimersByTime(400));
    press('com_ui_undo');
    act(() => void jest.advanceTimersByTime(400));
    fireEvent.click(card('Do step 2').getByRole('button', { name: 'com_ui_approve' }));
    expect(sent()).toEqual([]);
    fireEvent.click(card('Do step 1').getByRole('button', { name: 'com_ui_reject' }));
    await act(async () => undefined);
    expect(sent()).toEqual([
      [
        { tool_call_id: 'call-0', decision: 'reject' },
        { tool_call_id: 'call-1', decision: 'approve' },
      ],
    ]);
  });

  it('does not undo with the second half of a double click', () => {
    setup([{}, {}]);
    fireEvent.click(card('Do step 1').getByRole('button', { name: 'com_ui_approve' }));
    press('com_ui_undo');
    expect(card('Do step 1').getByRole('button', { name: 'com_ui_undo' })).toBeInTheDocument();
  });

  it('does not decide another row with the second half of a double click', async () => {
    const { sent } = setup([{}, {}]);
    const next = card('Do step 2').getByRole('button', { name: 'com_ui_approve' });
    fireEvent.click(card('Do step 1').getByRole('button', { name: 'com_ui_approve' }));
    fireEvent.click(next, { detail: 2 });
    await act(async () => undefined);
    expect(sent()).toEqual([]);
    fireEvent.click(next, { detail: 1 });
    await act(async () => undefined);
    expect(sent()).toHaveLength(1);
  });

  it('keeps a refusal with the only reply as it moves, without offering to resend it', async () => {
    const { submit } = setup([{}, {}], { seats: true });
    submit.mockRejectedValue({
      response: { status: 400, data: { error: 'content_filter_block', label: 'A name' } },
    });
    const first = () => card('Do step 1');
    fireEvent.click(first().getByRole('button', { name: 'com_ui_respond' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'A name' } });
    press('com_ui_tool_input_send');
    fireEvent.click(card('Do step 2').getByRole('button', { name: 'com_ui_approve' }));
    await act(async () => undefined);
    expect(first().getByRole('alert')).toHaveTextContent('com_error_filter_found');
    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).toBeNull();
    for (const title of ['Do step 1', 'Do step 2']) {
      fireEvent.click(card(title).getByRole('button', { name: 'com_ui_approval_to_chat' }));
    }
    expect(screen.getByRole('alert')).toBe(first().getByRole('alert'));
    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).toBeNull();
  });

  it('sends one retry for a double click, also from the chat', async () => {
    const { submit, sent } = setup([{}, {}], { seats: true });
    submit.mockRejectedValue(new Error('offline'));
    for (const title of ['Do step 1', 'Do step 2']) {
      fireEvent.click(card(title).getByRole('button', { name: 'com_ui_approval_to_chat' }));
      act(() => void jest.advanceTimersByTime(400));
      fireEvent.click(card(title).getByRole('button', { name: 'com_ui_approve' }));
    }
    await act(async () => undefined);
    act(() => void jest.advanceTimersByTime(400));
    const retry = within(screen.getByTestId('chat')).getByRole('button', { name: 'com_ui_retry' });
    for (const detail of [1, 2]) {
      fireEvent.click(retry, { detail });
      await act(async () => undefined);
    }
    expect(sent()).toEqual([sent()[0], sent()[0]]);
  });

  it.each([
    ['before', false],
    ['after', true],
  ])(
    'has the decisions again when the chat was left and is opened %s they fail',
    async (_, late) => {
      let answer: ApprovalResumeCallbacks | undefined;
      const decisions: unknown[] = [];
      const onUnsent = jest.fn();
      const { show } = setup(
        [{}, {}],
        {},
        {
          onUnsent,
          readFields: () => ({ conversationId: CHAT }) as never,
          readMessages: () => null,
          submitAskAnswer: () => undefined,
          submitToolApproval: (body, callbacks) => {
            decisions.push(body.decisions);
            answer = callbacks;
          },
        },
      );
      fireEvent.click(card('Do step 1').getByRole('button', { name: 'com_ui_approve' }));
      fireEvent.click(card('Do step 2').getByRole('button', { name: 'com_ui_reject' }));
      show(false);
      if (!late) show(true);
      act(() => answer?.onError(new Error('offline')));
      if (late) show(true);
      expect(onUnsent.mock.calls.flat()).toEqual(late ? [CHAT] : []);
      act(() => void jest.advanceTimersByTime(700));
      press('com_ui_retry');
      expect(decisions).toEqual([decisions[0], decisions[0]]);
      expect(decisions[0]).toHaveLength(2);
    },
  );

  it('waits for one that cannot be answered here', async () => {
    const { sent } = setup([{}, { allowed: [] }], { known: false });
    expect(card('Do step 2').getByRole('alert')).toHaveTextContent('com_ui_requests_blocked');
    fireEvent.click(card('Do step 1').getByRole('button', { name: 'com_ui_approve' }));
    await act(async () => undefined);
    expect(sent()).toEqual([]);
    expect(screen.queryByText(/com_ui_requests_decided/)).not.toBeInTheDocument();
  });

  it('shows and sends what a call was changed to, also after a move', async () => {
    const args = { intent: 'Write a message', to: 'a' };
    const { sent } = setup([{ name: 'mail', args }, {}], { thread: true, seats: true });
    const mail = () => card('Write a message');
    fireEvent.click(mail().getByRole('button', { name: 'com_ui_approval_more' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'com_ui_edit_first' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '{"to":"b"}' } });
    fireEvent.click(mail().getByRole('button', { name: 'com_ui_approve' }));
    expect(screen.getByRole('group', { name: /Write a message/ })).toHaveTextContent('"to": "b"');
    fireEvent.click(mail().getByRole('button', { name: 'com_ui_approval_to_chat' }));
    fireEvent.click(card('Do step 2').getByRole('button', { name: 'com_ui_approve' }));
    await act(async () => undefined);
    expect(sent()[0][0].editedArguments).toEqual({ ...args, to: 'b' });
  });

  it('does not count an answer that is still being written', async () => {
    const { sent } = setup([{}, {}], { thread: true });
    fireEvent.click(card('Do step 1').getByRole('button', { name: 'com_ui_respond' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Use the test shop' } });
    fireEvent.click(card('Do step 2').getByRole('button', { name: 'com_ui_approve' }));
    await act(async () => undefined);
    expect(sent()).toEqual([]);
    press('com_ui_tool_input_send');
    await act(async () => undefined);
    expect(sent()[0]).toContainEqual({
      tool_call_id: 'call-0',
      decision: 'respond',
      responseText: 'Use the test shop',
    });
  });
});

/** Not in jsdom. */
beforeAll(() => void Object.assign(global, { CSS: { escape: (value: string) => value } }));

describe('moving a request between the message field and its call', () => {
  const chat = () => within(screen.getByTestId('chat'));
  const move = (title: string, to: 'chat' | 'field') =>
    fireEvent.click(card(title).getByRole('button', { name: `com_ui_approval_to_${to}` }));

  it('keeps a move on return but starts a reused call at the field in a new pause', () => {
    const { show, store } = setup([{}], { seats: true });
    move('Do step 1', 'chat');
    show(false);
    show(true);
    expect(chat().getByRole('button', { name: 'com_ui_approval_to_field' })).toBeInTheDocument();
    show(false);
    setup([{}], { seats: true }, undefined, store);
    expect(button('com_ui_approval_to_chat')).toBeInTheDocument();
  });

  it('takes along what is being typed, there and back, and decides nothing', async () => {
    const { sent } = setup([{}, {}], { seats: true });
    fireEvent.click(card('Do step 1').getByRole('button', { name: 'com_ui_respond' }));
    const field = screen.getByRole<HTMLTextAreaElement>('textbox');
    fireEvent.change(field, { target: { value: 'Use the test shop' } });
    move('Do step 1', 'chat');
    expect(chat().getByRole('textbox')).toBe(field);
    expect(chat().queryByRole('group', { name: /Do step 2/ })).toBeNull();
    move('Do step 1', 'field');
    expect(chat().queryByRole('textbox')).toBeNull();
    expect(screen.getByRole('textbox')).toBe(field);
    expect(field).toHaveValue('Use the test shop');
    fireEvent.click(card('Do step 2').getByRole('button', { name: 'com_ui_approve' }));
    await act(async () => undefined);
    expect(sent()).toEqual([]);
  });

  it('can be decided inside its call, and leaves the focus on the arrow that moved it', async () => {
    const { sent } = setup([{}], { seats: true });
    move('Do step 1', 'chat');
    expect(chat().getByRole('button', { name: 'com_ui_approval_to_field' })).toHaveFocus();
    fireEvent.click(chat().getByRole('button', { name: 'com_ui_approve' }));
    await act(async () => undefined);
    expect(sent()).toEqual([[{ tool_call_id: 'call-0', decision: 'approve' }]]);
  });

  it('goes into the chat with Escape', () => {
    setup([{}], { seats: true });
    fireEvent.keyDown(button('com_ui_approve'), { key: 'Escape' });
    expect(chat().getByRole('button', { name: 'com_ui_approve' })).toBeInTheDocument();
  });

  it('offers no way into a chat that does not have the call', () => {
    setup([{}]);
    expect(screen.queryByRole('button', { name: 'com_ui_approval_to_chat' })).toBeNull();
  });
});

describe('guard rails for permissions, expiry, and standalone reviews', () => {
  it('hides approval controls when only reject is allowed and keeps failure visibly open', async () => {
    const { submit } = setup([{ allowed: ['reject'] }]);
    expect(screen.queryByRole('button', { name: 'com_ui_approve' })).toBeNull();
    submit.mockRejectedValueOnce(new Error('network down'));
    press('com_ui_reject');
    await act(async () => undefined);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(button('com_ui_reject')).toBeEnabled();
    expect(screen.queryByText('com_ui_rejected')).toBeNull();
  });

  it('locks controls and offers no retry when the server reports the request expired', async () => {
    const { submit, sent } = setup([{}]);
    submit.mockRejectedValueOnce({ response: { status: 409 } });
    press('com_ui_approve');
    await act(async () => undefined);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(button('com_ui_approve')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).toBeNull();
    act(() => void jest.advanceTimersByTime(500));
    press('com_ui_approve');
    await act(async () => undefined);
    expect(sent()).toHaveLength(1);
  });

  it('renders the unavailable fallback for ToolApprovalRequests without a transport, valid configs or a way to choose tools', () => {
    const payload: PendingApproval['payload'] = {
      type: 'tool_approval',
      action_requests: [
        { name: 'bash_tool', tool_call_id: 'call-0', arguments: { command: 'ls' } },
      ],
      review_configs: [
        { action_name: 'bash_tool', tool_call_id: 'call-0', allowed_decisions: ['approve'] },
      ],
    };
    const store = createStore();
    const { rerender } = render(
      <JotaiProvider store={store}>
        <ApprovalProvider>
          <ToolApprovalRequests
            actionId="standalone-1"
            payload={payload}
            localize={localize}
            unavailable={<p>Fallback unavailable</p>}
          />
        </ApprovalProvider>
      </JotaiProvider>,
    );
    expect(screen.getByText('Fallback unavailable')).toBeInTheDocument();

    const transport: ResumeSubmitTransport = {
      submitToolApproval: () => Promise.resolve(),
      submitAskAnswer: () => Promise.resolve(),
    };
    rerender(
      <JotaiProvider store={store}>
        <ResumeSubmitContext.Provider value={transport}>
          <ApprovalProvider>
            <ToolApprovalRequests
              actionId="standalone-1"
              payload={{
                ...payload,
                review_configs: [
                  { action_name: 'bash_tool', tool_call_id: 'call-0', allowed_decisions: [] },
                ],
              }}
              localize={localize}
              unavailable={<p>Fallback unavailable</p>}
            />
          </ApprovalProvider>
        </ResumeSubmitContext.Provider>
      </JotaiProvider>,
    );
    expect(screen.getByText('Fallback unavailable')).toBeInTheDocument();

    rerender(
      <JotaiProvider store={store}>
        <ResumeSubmitContext.Provider value={transport}>
          <ApprovalProvider>
            <ToolApprovalRequests
              actionId="standalone-1"
              payload={{
                type: 'tool_approval',
                action_requests: [
                  {
                    name: 'subscribe',
                    tool_call_id: 'call-0',
                    arguments: { item: 'acme/widget#42', needs: { tools: ['execute_code'] } },
                    description: subscribeReason('Lia', {
                      days: 7,
                      actors: 'write',
                      bots: false,
                      agentId: 'agent_1',
                    }),
                  },
                ],
                review_configs: [
                  {
                    action_name: 'subscribe',
                    tool_call_id: 'call-0',
                    allowed_decisions: ['approve'],
                  },
                ],
              }}
              localize={localize}
              unavailable={<p>Fallback unavailable</p>}
            />
          </ApprovalProvider>
        </ResumeSubmitContext.Provider>
      </JotaiProvider>,
    );
    expect(screen.getByText('Fallback unavailable')).toBeInTheDocument();
  });
});
