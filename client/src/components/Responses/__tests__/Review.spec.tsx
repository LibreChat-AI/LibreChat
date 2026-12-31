import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { request } from 'librechat-data-provider';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ResponseReviewDecision, ResponseReviewView } from 'librechat-data-provider';
import translation from '~/locales/en/translation.json';
import Controls from '../Controls';
import Review from '../Review';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) =>
    jest.requireActual('~/locales/en/translation.json')[key] ?? key,
}));

/** What the review's batch Submit button says for two paused calls. */
const submitTwo = translation.com_ui_submit_decisions.replace('{{0}}', '2');

const actionId = 'action-review';
function question(): ResponseReviewView {
  return {
    responseId: 'resp_review',
    status: 'in_progress',
    oauth: [],
    canSubmitDecision: true,
    pendingAction: {
      actionId,
      expiresAt: Date.now() + 60_000,
      payload: {
        type: 'ask_user_question',
        question: {
          question: 'Which environment?',
          options: [{ label: 'Staging', value: 'staging' }],
        },
      },
    },
  };
}
function tools(): ResponseReviewView {
  return {
    ...question(),
    pendingAction: {
      actionId,
      expiresAt: Date.now() + 60_000,
      payload: {
        type: 'tool_approval',
        action_requests: [{ name: 'search', arguments: { query: 'test' }, tool_call_id: 'call-1' }],
        review_configs: [
          {
            action_name: 'search',
            tool_call_id: 'call-1',
            allowed_decisions: ['approve', 'reject', 'edit', 'respond'],
          },
        ],
      },
    },
  };
}
function toolInput(): ResponseReviewView {
  return {
    ...question(),
    pendingAction: {
      actionId,
      expiresAt: Date.now() + 60_000,
      payload: {
        type: 'tool_input',
        id: 'batch',
        requests: ['Which day?', 'Which room?'].map((message, index) => ({
          tool_call_id: `call-${index}`,
          name: 'book',
          arguments: {},
          round: 1,
          request: {
            server: 'calendar',
            questions: [
              {
                key: 'form',
                kind: 'form' as const,
                message,
                fields: [
                  {
                    kind: 'text' as const,
                    name: 'value',
                    label: message.slice(6, -1),
                    required: true,
                  },
                ],
              },
            ],
          },
        })),
      },
    },
  };
}
const accepted = (value: string) => ({
  replies: { form: { action: 'accept', content: { value } } },
});
function mount(
  review = question(),
  refresh = jest.fn().mockResolvedValue({ data: review, isError: false }),
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  const tree = (value: ResponseReviewView) => (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <Review review={value} userId="owner" tenantId="tenant" refresh={refresh} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const result = render(tree(review));
  return {
    ...result,
    refresh,
    update: (value: ResponseReviewView) => result.rerender(tree(value)),
  };
}

let post: jest.SpyInstance;
let chatRequest: jest.SpyInstance;
beforeEach(() => {
  chatRequest = jest
    .spyOn(request, 'authenticatedFetch')
    .mockRejectedValue(new Error('Unexpected chat request'));
  jest.spyOn(request, 'get').mockResolvedValue({ calendar: { title: 'Team calendar' } });
  post = jest.spyOn(request, 'post').mockResolvedValue({
    responseId: 'resp_review',
    actionId,
    intentId: 'intent-1',
    status: 'queued',
  });
});
afterEach(() => {
  const unexpectedChatCalls = chatRequest.mock.calls.length;
  jest.restoreAllMocks();
  if (unexpectedChatCalls) throw new Error('Responses review invoked the chat resume transport');
});

it('submits a single question through Responses and blocks a duplicate click', async () => {
  let finish: (value: object) => void = () => {};
  post.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  mount();
  await userEvent.click(screen.getByRole('button', { name: /Staging/ }));
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith('/api/agents/responses/resp_review/review', {
    actionId,
    answer: 'staging',
  });
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: translation.com_ui_submitting }));
  expect(post).toHaveBeenCalledTimes(1);
  await act(async () =>
    finish({ responseId: 'resp_review', actionId, intentId: 'intent-1', status: 'queued' }),
  );
  expect(
    await screen.findByText(translation.com_ui_response_review_decision_queued),
  ).toBeInTheDocument();
});

it('sends the answers to what several tools ask in one decision', async () => {
  mount(toolInput());
  expect(await screen.findAllByText(/Team calendar is asking/)).toHaveLength(2);
  const [day, room] = screen.getAllByTestId('tool-input');
  await userEvent.type(within(day).getByRole('textbox'), 'Monday');
  await userEvent.click(
    within(day).getByRole('button', { name: translation.com_ui_tool_input_send }),
  );
  expect(post).not.toHaveBeenCalled();
  await userEvent.click(
    within(room).getByRole('button', { name: translation.com_ui_tool_input_decline }),
  );
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith('/api/agents/responses/resp_review/review', {
    actionId,
    inputs: {
      'call-0': accepted('Monday'),
      'call-1': { replies: { form: { action: 'decline' } } },
    },
  });
  expect(
    await screen.findByText(translation.com_ui_response_review_decision_queued),
  ).toBeInTheDocument();
});

it('names the subagent whose tool asks', async () => {
  jest
    .spyOn(request, 'get')
    .mockImplementation(async (url) =>
      String(url).includes('agent_finder')
        ? { id: 'agent_finder', name: 'Room finder' }
        : { calendar: { title: 'Team calendar' } },
    );
  const review = toolInput();
  const { payload } = review.pendingAction!;
  if (payload.type !== 'tool_input') throw new Error('Expected a question');
  payload.subagent = { agent_id: 'agent_finder', parent_tool_call_id: 'one' };
  mount(review);
  expect(await screen.findAllByText('Room finder: Team calendar is asking')).toHaveLength(2);
});

it('keeps the form open and says why when a filter refuses an answer', async () => {
  post.mockRejectedValueOnce({
    isAxiosError: true,
    response: {
      status: 400,
      data: { error: 'content_filter_block', message: 'Blocked by Projects', category: 'pii' },
    },
  });
  mount(toolInput());
  const [day, room] = screen.getAllByTestId('tool-input');
  await userEvent.type(within(day).getByRole('textbox'), 'Secret');
  await userEvent.click(
    within(day).getByRole('button', { name: translation.com_ui_tool_input_send }),
  );
  await userEvent.click(
    within(room).getByRole('button', { name: translation.com_ui_tool_input_decline }),
  );
  expect(await screen.findAllByText(/Blocked by Projects/)).toHaveLength(2);
  expect(screen.getAllByTestId('tool-input')).toHaveLength(2);
  expect(screen.getByDisplayValue('Secret')).toBeInTheDocument();
});

it('shows saved answers to a tool as answers, not as data', () => {
  const review = toolInput();
  mount({
    ...review,
    canSubmitDecision: false,
    pendingDecision: {
      intentId: 'intent',
      decision: {
        actionId,
        inputs: { 'call-0': accepted('Monday'), 'call-1': accepted('Atlas') },
      },
    } as ResponseReviewView['pendingDecision'],
  });
  expect(screen.getByText('Monday')).toBeInTheDocument();
  expect(screen.getByText('Atlas')).toBeInTheDocument();
  expect(screen.queryByText(/replies/)).not.toBeInTheDocument();
});

describe('a decision that was sent', () => {
  const saved = (decision: Omit<ResponseReviewDecision, 'actionId'>, review: ResponseReviewView) =>
    mount({
      ...review,
      pendingDecision: { intentId: 'intent', decision: { actionId, ...decision } },
    });
  const box = () => screen.getByLabelText(translation.com_ui_response_review_saved);
  const expectNoData = () =>
    expect(box()).not.toHaveTextContent(/actionId|tool_call_id|responseText|editedArguments/);

  it('shows the question with the picked option by its label', () => {
    saved({ answer: 'staging' }, question());
    expect(box()).toHaveTextContent('Which environment?');
    expect(within(box()).getByText('Staging')).toBeInTheDocument();
    expectNoData();
  });

  it('shows each question of a batch with its answer', () => {
    const review = question();
    const questions = [
      { id: 'where', question: 'Which environment?' },
      { id: 'when', question: 'Which day?' },
    ];
    const pendingAction = {
      ...review.pendingAction!,
      payload: { type: 'ask_user_question' as const, question: questions[0], questions },
    };
    saved({ answers: { where: 'Staging', when: 'Friday' } }, { ...review, pendingAction });
    expect(box()).toHaveTextContent(/Which environment\?.*Staging.*Which day\?.*Friday/);
    expectNoData();
  });

  it.each([
    [{ decision: 'approve' }, translation.com_ui_response_review_approved, /"query": "test"/],
    [
      { decision: 'approve', scope: 'session' },
      translation.com_ui_approve_always_hint,
      /"query": "test"/,
    ],
    [
      { decision: 'reject', reason: 'Too broad.' },
      translation.com_ui_response_review_rejected,
      /Too broad\./,
    ],
    [
      { decision: 'edit', editedArguments: { query: 'narrow' } },
      translation.com_ui_response_review_edited,
      /"query": "narrow"/,
    ],
    [
      { decision: 'respond', responseText: 'Use the last result.' },
      translation.com_ui_response_review_answered,
      /Use the last result\./,
    ],
  ] as const)('says what was decided about a call: %j', (decision, words, detail) => {
    saved({ decisions: [{ tool_call_id: 'call-1', ...decision }] }, tools());
    expect(within(box()).getByText(words)).toBeInTheDocument();
    expect(within(box()).getByRole('heading', { name: 'search' })).toBeInTheDocument();
    expect(box()).toHaveTextContent(detail);
    expect(within(box()).queryByRole('button')).not.toBeInTheDocument();
    expectNoData();
  });

  it('stays readable when the request is no longer known', () => {
    const gone = { ...tools(), pendingAction: undefined };
    saved(
      { decisions: [{ tool_call_id: 'call-1', decision: 'reject', reason: 'Too broad.' }] },
      gone,
    );
    expect(box()).toHaveTextContent(translation.com_ui_response_review_rejected);
    expect(box()).toHaveTextContent('Too broad.');
    expectNoData();
  });
});

it('ignores inherited prototype keys on saved tool input call ids', () => {
  const review = toolInput();
  const { payload } = review.pendingAction!;
  if (payload.type !== 'tool_input') throw new Error('Expected a question');
  payload.requests[0].tool_call_id = 'toString';
  mount({
    ...review,
    canSubmitDecision: false,
    pendingDecision: {
      intentId: 'intent',
      decision: { actionId, inputs: { 'call-1': accepted('Atlas') } },
    } as ResponseReviewView['pendingDecision'],
  });
  expect(screen.getByText('Atlas')).toBeInTheDocument();
});

it('uses the existing batch stepper and submits all answers together', async () => {
  const review = question();
  if (!review.pendingAction || review.pendingAction.payload.type !== 'ask_user_question')
    throw new Error('missing fixture');
  review.pendingAction.payload.questions = [
    {
      id: 'env',
      question: 'Which environment?',
      options: [{ label: 'Staging', value: 'staging' }],
    },
    { id: 'time', question: 'When?', options: [{ label: 'Now', value: 'now' }] },
  ];
  mount(review);
  await userEvent.click(screen.getByRole('button', { name: /Staging/ }));
  expect(post).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole('button', { name: /Now/ }));
  await userEvent.click(screen.getByRole('button', { name: translation.com_ui_submit }));
  expect(post).toHaveBeenCalledWith('/api/agents/responses/resp_review/review', {
    actionId,
    answers: { env: 'staging', time: 'now' },
  });
});

it.each([
  ['approve', translation.com_ui_approve, undefined, undefined],
  ['reject', translation.com_ui_reject, 'Not needed', 'reason'],
  ['respond', translation.com_ui_respond, 'Use this result', 'responseText'],
  ['edit', translation.com_ui_edit, '{"query":"updated"}', 'editedArguments'],
] as const)('submits the existing tool card %s decision', async (decision, label, text, field) => {
  mount(tools());
  expect(screen.getByText('search')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: label }));
  if (text)
    fireEvent.change(screen.getByRole('textbox', { name: label }), { target: { value: text } });
  await userEvent.click(screen.getByRole('button', { name: translation.com_ui_submit }));
  expect(post).toHaveBeenCalledWith('/api/agents/responses/resp_review/review', {
    actionId,
    decisions: [
      {
        tool_call_id: 'call-1',
        decision,
        ...(field ? { [field]: field === 'editedArguments' ? { query: 'updated' } : text } : {}),
      },
    ],
  });
});

it('requires all tool decisions and joins review configuration by tool call id', async () => {
  const review = tools();
  const payload = review.pendingAction?.payload;
  if (!payload || payload.type !== 'tool_approval') throw new Error('missing fixture');
  payload.action_requests.push({
    name: 'search',
    arguments: { query: 'second' },
    tool_call_id: 'call-2',
  });
  payload.review_configs = [
    { action_name: 'search', tool_call_id: 'call-2', allowed_decisions: ['reject'] },
    { action_name: 'search', tool_call_id: 'call-1', allowed_decisions: ['approve'] },
  ];
  mount(review);
  const [first, second] = screen.getAllByTestId('tool-approval');
  await userEvent.click(within(first).getByRole('button', { name: translation.com_ui_approve }));
  expect(screen.getByRole('button', { name: submitTwo })).toBeDisabled();
  await userEvent.click(within(second).getByRole('button', { name: translation.com_ui_reject }));
  await userEvent.click(screen.getByRole('button', { name: submitTwo }));
  expect(post).toHaveBeenCalledWith('/api/agents/responses/resp_review/review', {
    actionId,
    decisions: [
      { tool_call_id: 'call-1', decision: 'approve' },
      { tool_call_id: 'call-2', decision: 'reject' },
    ],
  });
});

it('retains a rich multi-tool batch through pending and uncertain acknowledgement before exact retry', async () => {
  const review = tools();
  const payload = review.pendingAction?.payload;
  if (!payload || payload.type !== 'tool_approval') throw new Error('missing fixture');
  payload.action_requests.push({ name: 'write', arguments: {}, tool_call_id: 'call-2' });
  payload.review_configs[0].allowed_decisions = ['edit'];
  payload.review_configs.push({
    action_name: 'write',
    tool_call_id: 'call-2',
    allowed_decisions: ['respond'],
  });
  const pending = Promise.withResolvers<object>();
  post.mockImplementationOnce(() => pending.promise);
  const view = mount(review);
  const [first, second] = screen.getAllByTestId('tool-approval');
  await userEvent.click(within(first).getByRole('button', { name: translation.com_ui_edit }));
  fireEvent.change(within(first).getByRole('textbox', { name: translation.com_ui_edit }), {
    target: { value: '{"query":"safe","nested":{"retry":false}}' },
  });
  await userEvent.click(within(second).getByRole('button', { name: translation.com_ui_respond }));
  fireEvent.change(within(second).getByRole('textbox', { name: translation.com_ui_respond }), {
    target: { value: 'Use the existing output.' },
  });
  await userEvent.click(screen.getByRole('button', { name: submitTwo }));
  const decision = {
    actionId,
    decisions: [
      {
        tool_call_id: 'call-1',
        decision: 'edit',
        editedArguments: { query: 'safe', nested: { retry: false } },
      },
      { tool_call_id: 'call-2', decision: 'respond', responseText: 'Use the existing output.' },
    ],
  };
  expect(post).toHaveBeenCalledWith('/api/agents/responses/resp_review/review', decision);
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: translation.com_ui_submitting }));
  expect(post).toHaveBeenCalledTimes(1);
  await act(async () => {
    pending.reject(new Error('private acknowledgement failure'));
  });
  await waitFor(() => expect(view.refresh).toHaveBeenCalledTimes(1));
  expect(await screen.findByRole('alert')).toHaveTextContent(
    translation.com_ui_response_review_decision_error,
  );
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  expect(document.body.textContent).not.toContain('private acknowledgement failure');
  await userEvent.click(screen.getByRole('button', { name: translation.com_ui_retry }));
  expect(post).toHaveBeenNthCalledWith(2, '/api/agents/responses/resp_review/review', decision);
  expect(
    await screen.findByText(translation.com_ui_response_review_decision_queued),
  ).toBeInTheDocument();
});

it('restores only the immutable journaled decision and retries that exact payload', async () => {
  const decision: ResponseReviewDecision = { actionId, answer: 'saved answer' };
  mount({ ...question(), pendingDecision: { intentId: 'reserved-1', decision } });
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Staging/ })).not.toBeInTheDocument();
  expect(screen.getByLabelText(translation.com_ui_response_review_saved)).toHaveTextContent(
    'saved answer',
  );
  await userEvent.click(screen.getByRole('button', { name: translation.com_ui_retry }));
  expect(post).toHaveBeenCalledWith('/api/agents/responses/resp_review/review', decision);
});

it('retains the attempted answer after failure, refetches the journal, and retries without leaking diagnostics', async () => {
  post.mockRejectedValueOnce(new Error('private provider credential'));
  const view = mount();
  await userEvent.click(screen.getByRole('button', { name: /Staging/ }));
  expect(await screen.findByRole('alert')).toHaveTextContent(
    translation.com_ui_response_review_decision_error,
  );
  await waitFor(() => expect(view.refresh).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  expect(document.body.textContent).not.toContain('private provider credential');
  await userEvent.click(screen.getByRole('button', { name: translation.com_ui_retry }));
  expect(post).toHaveBeenNthCalledWith(2, '/api/agents/responses/resp_review/review', {
    actionId,
    answer: 'staging',
  });
});

it.each([
  [400, 'invalid_response_decision'],
  [403, 'response_decision_rejected'],
])(
  'allows correcting a definite %s rejection only after the owner confirms no reserved decision',
  async (status, error) => {
    post.mockRejectedValueOnce({ isAxiosError: true, response: { status, data: { error } } });
    const view = mount();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'a'.repeat(17_000) } });
    await userEvent.click(screen.getByRole('button', { name: translation.com_ui_submit }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      translation.com_ui_response_review_decision_invalid,
    );
    expect(view.refresh).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('textbox')).toHaveValue('a'.repeat(17_000));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Use staging' } });
    await userEvent.click(screen.getByRole('button', { name: translation.com_ui_submit }));
    expect(post).toHaveBeenNthCalledWith(2, '/api/agents/responses/resp_review/review', {
      actionId,
      answer: 'Use staging',
    });
  },
);

it.each([
  ['an approval', tools, translation.com_ui_approve],
  ['a rejection', tools, translation.com_ui_reject],
  ['an answer', question, 'Staging'],
])('names an empty balance as the reason and lets %s be sent again', async (_name, view, label) => {
  post.mockRejectedValueOnce({
    isAxiosError: true,
    response: { status: 429, data: { error: 'token_balance' } },
  });
  mount(view());
  const submit = () =>
    userEvent.click(screen.getByRole('button', { name: translation.com_ui_submit }));
  await userEvent.click(screen.getByRole('button', { name: new RegExp(label) }));
  if (view === tools) await submit();
  expect(await screen.findByRole('alert')).toHaveTextContent(
    translation.com_error_token_balance_hidden,
  );
  expect(document.body).not.toHaveTextContent(translation.com_ui_approval_error);
  expect(document.body).not.toHaveTextContent(translation.com_ui_response_review_saved);
  // A tool decision stays chosen; an answer is given again.
  if (view === tools) await submit();
  else await userEvent.click(screen.getByRole('button', { name: new RegExp(label) }));
  expect(post).toHaveBeenCalledTimes(2);
  expect(post.mock.calls[1]).toEqual(post.mock.calls[0]);
  expect(
    await screen.findByText(translation.com_ui_response_review_decision_queued),
  ).toBeInTheDocument();
});

it('keeps a rejected attempt immutable when an owner refresh finds a reserved decision', async () => {
  const review = question();
  post.mockRejectedValueOnce({
    isAxiosError: true,
    response: { status: 400, data: { error: 'invalid_response_decision' } },
  });
  const refresh = jest.fn().mockResolvedValue({
    data: {
      ...review,
      pendingDecision: { intentId: 'reserved', decision: { actionId, answer: 'staging' } },
    },
    isError: false,
  });
  mount(review, refresh);
  await userEvent.click(screen.getByRole('button', { name: /Staging/ }));
  expect(await screen.findByRole('alert')).toHaveTextContent(
    translation.com_ui_response_review_decision_error,
  );
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: translation.com_ui_retry }));
  expect(post).toHaveBeenNthCalledWith(2, '/api/agents/responses/resp_review/review', {
    actionId,
    answer: 'staging',
  });
});

it('keeps a definite rejection immutable when the owner refresh fails', async () => {
  post.mockRejectedValueOnce({
    isAxiosError: true,
    response: { status: 400, data: { error: 'invalid_response_decision' } },
  });
  const refresh = jest.fn().mockResolvedValue({ isError: true });
  mount(question(), refresh);
  await userEvent.click(screen.getByRole('button', { name: /Staging/ }));
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  expect(await screen.findByRole('alert')).toHaveTextContent(
    translation.com_ui_response_review_decision_error,
  );
});

it('shows a localized unavailable state when a tool lacks review configuration', () => {
  const review = tools();
  if (review.pendingAction?.payload.type === 'tool_approval')
    review.pendingAction.payload.review_configs = [];
  mount(review);
  expect(screen.getByRole('alert')).toHaveTextContent(translation.com_ui_response_review_disabled);
  expect(screen.queryByRole('button')).not.toBeInTheDocument();
  expect(post).not.toHaveBeenCalled();
});

it.each(['expired', 'capability', 'terminal'] as const)(
  'does not expose editable controls when %s',
  (condition) => {
    const review = question();
    if (condition === 'expired' && review.pendingAction)
      review.pendingAction.expiresAt = Date.now() - 1;
    if (condition === 'capability') review.canSubmitDecision = false;
    if (condition === 'terminal') review.status = 'completed';
    mount(review);
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  },
);

it('removes controls at expiry without waiting for a server refresh', () => {
  jest.useFakeTimers();
  try {
    const review = question();
    if (review.pendingAction) review.pendingAction.expiresAt = Date.now() + 1000;
    mount(review);
    expect(screen.getByRole('textbox')).toBeInTheDocument();
    act(() => {
      jest.advanceTimersByTime(1001);
    });
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(translation.com_ui_approval_expired);
    expect(post).not.toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
});

it('disables recovery when the journal action differs from the current action', () => {
  mount({
    ...question(),
    pendingDecision: {
      intentId: 'reserved-1',
      decision: { actionId: 'old-action', answer: 'old' },
    },
  });
  expect(screen.getByRole('button', { name: translation.com_ui_retry })).toBeDisabled();
  expect(post).not.toHaveBeenCalled();
});

it('does not refresh or reopen an old owner view when an acknowledgement fails after unmount', async () => {
  let rejectDecision!: (error: Error) => void;
  post.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        rejectDecision = reject;
      }),
  );
  const view = mount();
  await userEvent.click(screen.getByRole('button', { name: /Staging/ }));
  expect(post).toHaveBeenCalledTimes(1);
  view.unmount();
  await act(async () => {
    rejectDecision(new Error('late acknowledgement failure'));
  });
  expect(view.refresh).not.toHaveBeenCalled();
  expect(post).toHaveBeenCalledTimes(1);
});

it('keeps long-lived decisions available across chunks and removes them at the real deadline', () => {
  jest.useFakeTimers();
  try {
    const limit = 2147483647;
    const review = question();
    if (review.pendingAction) review.pendingAction.expiresAt = Date.now() + limit + 2000;
    mount(review);
    act(() => jest.advanceTimersByTime(limit));
    expect(screen.getByRole('textbox')).toBeInTheDocument();
    act(() => jest.advanceTimersByTime(1999));
    expect(screen.getByRole('textbox')).toBeInTheDocument();
    act(() => jest.advanceTimersByTime(1));
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(translation.com_ui_approval_expired);
    expect(post).not.toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
});

it('suppresses the unavailable notice while host policy is pending without enabling controls', async () => {
  const review = question();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  const renderWithControls = (enabled: boolean, pending: boolean) => (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <Controls responseId={review.responseId} userId="owner" tenantId="tenant" enabled={enabled}>
          <Review
            review={review}
            userId="owner"
            tenantId="tenant"
            refresh={jest.fn().mockResolvedValue({ data: review, isError: false })}
            pending={pending}
          />
        </Controls>
      </MemoryRouter>
    </QueryClientProvider>
  );
  const view = render(renderWithControls(false, true));
  expect(screen.queryByText(translation.com_ui_response_review_disabled)).not.toBeInTheDocument();
  expect(screen.getByRole('textbox')).toBeDisabled();
  const staging = screen.getByRole('button', { name: /Staging/ });
  expect(staging).toBeDisabled();
  await userEvent.click(staging);
  expect(post).not.toHaveBeenCalled();

  view.rerender(renderWithControls(false, false));
  expect(screen.getByRole('status')).toHaveTextContent(translation.com_ui_response_review_disabled);
  expect(screen.getByRole('textbox')).toBeDisabled();
});

it('still shows the expired notice when an action expires while host policy is pending', () => {
  const review = question();
  if (review.pendingAction) review.pendingAction.expiresAt = Date.now() - 1;
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <Controls responseId={review.responseId} userId="owner" tenantId="tenant" enabled={false}>
          <Review
            review={review}
            userId="owner"
            tenantId="tenant"
            refresh={jest.fn().mockResolvedValue({ data: review, isError: false })}
            pending
          />
        </Controls>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(screen.getByRole('status')).toHaveTextContent(translation.com_ui_approval_expired);
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
});
