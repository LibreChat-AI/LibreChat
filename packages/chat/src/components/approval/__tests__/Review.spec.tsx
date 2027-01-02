/**
 * @jest-environment jsdom
 */
import React, { useEffect } from 'react';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import {
  scheduleReason,
  SUBSCRIBE_AGENT_LABEL,
  subscribeReason,
  SCHEDULE_APPROVAL_REASON,
} from 'librechat-data-provider';
import type { Agents } from 'librechat-data-provider';
import type { ApprovalRequestRenderProps, ApprovalReviewCopy } from '../Review';
import type { ApprovalResumeHost } from '../../../react/approval';
import { ApprovalResumeHostProvider, pendingApprovalActionFamily } from '../../../react/approval';
import { PendingToolApprovalButton, PendingToolApprovalPanel } from '../Review';
import { composerOverlayCountFamily } from '../../../react/overlay';
import ApprovalProvider, { useApprovalContext } from '../context';

const localize: ApprovalReviewCopy = (key, values) => {
  const labels: Record<string, string> = {
    com_ui_review_action: 'Review 1 action',
    com_ui_review_actions: `Review ${values?.[0]} actions`,
    com_ui_review_run_command: 'Run command',
    com_ui_review_create_file: `Create ${values?.[0]}`,
    com_ui_review_create_file_generic: 'Create file',
    com_ui_review_edit_file: `Edit ${values?.[0]}`,
    com_ui_review_improve_skill: `Improve skill ${values?.[0]}`,
    com_ui_review_edit_file_generic: 'Edit file',
    com_ui_command_folder: 'Folder',
    com_ui_proposed_command: 'Proposed command',
    com_ui_proposed_contents: 'Proposed contents',
    com_ui_proposed_replacements: 'Proposed replacements',
    com_ui_proposed_arguments: 'Proposed arguments',
    com_ui_diff_stats: `${values?.[0]} additions, ${values?.[1]} deletions`,
    com_ui_decisions_selected: `${values?.[0]} of ${values?.[1]} decisions selected`,
    com_ui_approval_schedule_owner:
      'You asked to approve each use of this tool when this schedule runs.',
    com_ui_approve: 'Approve',
    com_ui_reject: 'Reject',
    com_ui_continue: 'Continue',
    com_ui_submitting: 'Submitting',
    com_ui_collapse: 'Collapse',
  };
  return labels[key] ?? key;
};

function FakeRequest({ approval, toolCallId }: ApprovalRequestRenderProps) {
  const { registerToolCall, unregisterToolCall, setDecision } = useApprovalContext();
  useEffect(() => {
    registerToolCall(approval.actionId, toolCallId);
    return () => unregisterToolCall(approval.actionId, toolCallId);
  }, [approval.actionId, toolCallId, registerToolCall, unregisterToolCall]);
  return (
    <button
      type="button"
      onClick={() =>
        setDecision(approval.actionId, toolCallId, {
          tool_call_id: toolCallId,
          decision: 'approve',
        })
      }
    >
      Approve
    </button>
  );
}

function renderRequest(props: ApprovalRequestRenderProps) {
  return <FakeRequest {...props} />;
}

jest.mock('@librechat/client', () => ({
  cn: (...names: unknown[]) => names.filter(Boolean).join(' '),
  useLocalize: () => (key: string) => key,
  Button: jest
    .requireActual('react')
    .forwardRef(
      (
        { children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>,
        ref: React.Ref<HTMLButtonElement>,
      ) => (
        <button ref={ref} {...props}>
          {children}
        </button>
      ),
    ),
  TextareaAutosize: (props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) => (
    <textarea {...props} />
  ),
  MorphIcon: () => null,
  TooltipAnchor: ({ render }: { render: React.ReactNode }) => render,
}));

const pendingAction: Agents.PendingAction = {
  actionId: 'action-1',
  streamId: 'stream-1',
  conversationId: 'conversation-1',
  createdAt: 1000,
  payload: {
    type: 'tool_approval',
    action_requests: [
      {
        name: 'create_file',
        source: 'librechat_code',
        tool_call_id: 'call-1',
        arguments: { path: 'src/new.ts', content: 'export const value = 1;' },
      },
      {
        name: 'bash_tool',
        source: 'librechat_code',
        tool_call_id: 'call-2',
        arguments: { command: 'npm test -- new', cwd: 'packages/api' },
      },
    ],
    review_configs: [
      {
        action_name: 'create_file',
        tool_call_id: 'call-1',
        allowed_decisions: ['approve', 'reject'],
      },
      {
        action_name: 'bash_tool',
        tool_call_id: 'call-2',
        allowed_decisions: ['approve', 'reject'],
      },
    ],
  },
};

describe('PendingToolApproval', () => {
  test('reviews the authoritative batch beside the composer and can be collapsed', async () => {
    const jotaiStore = createStore();
    jotaiStore.set(pendingApprovalActionFamily('conversation-1'), pendingAction);
    render(
      <JotaiProvider store={jotaiStore}>
        <ApprovalProvider pendingAction={pendingAction}>
          <PendingToolApprovalPanel
            conversationId="conversation-1"
            localize={localize}
            renderRequest={renderRequest}
          />
          <PendingToolApprovalButton conversationId="conversation-1" localize={localize} />
        </ApprovalProvider>
      </JotaiProvider>,
    );

    expect(await screen.findByRole('region', { name: 'Review 2 actions' })).toBeInTheDocument();
    expect(jotaiStore.get(composerOverlayCountFamily('conversation-1'))).toBe(1);
    expect(screen.getByText(/Create src\/new\.ts/)).toBeInTheDocument();
    expect(screen.getByText('npm test -- new')).toHaveAttribute('dir', 'ltr');
    expect(screen.getByText('packages/api').closest('p')).toHaveTextContent('Folder: packages/api');
    expect(screen.getByText('0 of 2 decisions selected')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();

    const approvals = screen.getAllByRole('button', { name: 'Approve' });
    fireEvent.click(approvals[0]);
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
    fireEvent.click(approvals[1]);
    expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled();
    expect(screen.getByText('2 of 2 decisions selected')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Collapse' }));
    expect(screen.queryByRole('region', { name: 'Review 2 actions' })).not.toBeInTheDocument();
    expect(jotaiStore.get(composerOverlayCountFamily('conversation-1'))).toBe(0);
    expect(screen.getByTestId('pending-tool-approval-button')).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });

  describe('resuming through the host', () => {
    const createHost = (fields: ReturnType<ApprovalResumeHost['readFields']>) => {
      const submitToolApproval = jest.fn();
      const host: ApprovalResumeHost = {
        readFields: () => fields,
        submitToolApproval,
        submitAskAnswer: jest.fn(),
        readMessages: () => null,
      };
      return { host, submitToolApproval };
    };

    const renderWithHost = (host: ApprovalResumeHost) => {
      const jotaiStore = createStore();
      jotaiStore.set(pendingApprovalActionFamily('conversation-1'), pendingAction);
      render(
        <JotaiProvider store={jotaiStore}>
          <ApprovalResumeHostProvider host={host}>
            <ApprovalProvider pendingAction={pendingAction}>
              <PendingToolApprovalPanel
                conversationId="conversation-1"
                localize={localize}
                renderRequest={renderRequest}
              />
            </ApprovalProvider>
          </ApprovalResumeHostProvider>
        </JotaiProvider>,
      );
      return jotaiStore;
    };

    const approveBoth = async () => {
      await screen.findByRole('region', { name: 'Review 2 actions' });
      for (const approve of screen.getAllByRole('button', { name: 'Approve' })) {
        fireEvent.click(approve);
      }
    };

    test('Continue sends the whole batch and closes the review once the host accepts it', async () => {
      const { host, submitToolApproval } = createHost({
        conversationId: 'conversation-1',
        generationCreatedAt: 1000,
      });
      const jotaiStore = renderWithHost(host);
      await approveBoth();

      fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
      expect(submitToolApproval).toHaveBeenCalledTimes(1);
      expect(submitToolApproval).toHaveBeenCalledWith(
        {
          conversationId: 'conversation-1',
          generationCreatedAt: 1000,
          actionId: 'action-1',
          decisions: [
            { tool_call_id: 'call-1', decision: 'approve' },
            { tool_call_id: 'call-2', decision: 'approve' },
          ],
        },
        expect.any(Object),
      );
      expect(screen.getByRole('button', { name: 'Submitting' })).toBeDisabled();

      act(() => submitToolApproval.mock.calls[0][1].onSuccess());
      expect(jotaiStore.get(pendingApprovalActionFamily('conversation-1'))).toBeNull();
      expect(screen.queryByRole('region', { name: 'Review 2 actions' })).not.toBeInTheDocument();
    });

    test('a failed submit keeps the batch and lets Continue retry', async () => {
      const { host, submitToolApproval } = createHost({ conversationId: 'conversation-1' });
      renderWithHost(host);
      await approveBoth();

      fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
      act(() => submitToolApproval.mock.calls[0][1].onError(new Error('offline')));
      expect(screen.getByText('2 of 2 decisions selected')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
      expect(submitToolApproval).toHaveBeenCalledTimes(2);
    });

    test('a decision the content rules refuse says so, until it is sent again', async () => {
      const { host, submitToolApproval } = createHost({ conversationId: 'conversation-1' });
      renderWithHost(host);
      await approveBoth();

      fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
      act(() =>
        submitToolApproval.mock.calls[0][1].onError({
          response: { status: 400, data: { error: 'content_filter_block', label: 'A name' } },
        }),
      );
      expect(screen.getByRole('alert')).toHaveTextContent(
        'com_ui_approval_refused com_error_filter_found',
      );

      fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
      act(() => submitToolApproval.mock.calls[1][1].onError(new Error('offline')));
      expect(screen.getByRole('alert')).toHaveTextContent(/^com_ui_approval_error$/);
    });

    test('an empty balance is named as the reason and Continue can be used again', async () => {
      const { host, submitToolApproval } = createHost({ conversationId: 'conversation-1' });
      renderWithHost(host);
      await approveBoth();

      fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
      act(() =>
        submitToolApproval.mock.calls[0][1].onError({
          response: { status: 429, data: { code: 'token_balance' } },
        }),
      );
      expect(screen.getByRole('alert')).toHaveTextContent('com_error_token_balance_hidden');

      fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
      expect(submitToolApproval).toHaveBeenCalledTimes(2);
    });

    test('Continue does nothing while the host has no live conversation', async () => {
      const { host, submitToolApproval } = createHost(null);
      renderWithHost(host);
      await approveBoth();

      fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
      expect(submitToolApproval).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled();
    });
  });

  describe('collapsing from the keyboard', () => {
    function Harness() {
      const triggerRef = React.useRef<HTMLButtonElement>(null);
      return (
        <>
          <PendingToolApprovalPanel
            conversationId="conversation-1"
            triggerRef={triggerRef}
            localize={localize}
            renderRequest={renderRequest}
          />
          <PendingToolApprovalButton
            conversationId="conversation-1"
            triggerRef={triggerRef}
            localize={localize}
          />
        </>
      );
    }

    const renderPanel = () => {
      const jotaiStore = createStore();
      jotaiStore.set(pendingApprovalActionFamily('conversation-1'), pendingAction);
      render(
        <JotaiProvider store={jotaiStore}>
          <ApprovalProvider pendingAction={pendingAction}>
            <Harness />
          </ApprovalProvider>
        </JotaiProvider>,
      );
      return jotaiStore;
    };

    test('Escape collapses the panel, keeps decisions and returns focus to the toggle', async () => {
      renderPanel();
      await screen.findByRole('region', { name: 'Review 2 actions' });
      const approve = screen.getAllByRole('button', { name: 'Approve' })[0];
      fireEvent.click(approve);
      approve.focus();

      fireEvent.keyDown(approve, { key: 'Escape', isComposing: true });
      fireEvent.keyDown(approve, { key: 'Escape', keyCode: 229 });
      fireEvent.keyDown(approve, { key: 'Escape', shiftKey: true });
      expect(screen.getByRole('region', { name: 'Review 2 actions' })).toBeInTheDocument();

      fireEvent.keyDown(approve, { key: 'Escape' });
      expect(screen.queryByRole('region', { name: 'Review 2 actions' })).not.toBeInTheDocument();
      const toggle = screen.getByTestId('pending-tool-approval-button');
      expect(toggle).toHaveFocus();
      expect(toggle).toHaveAttribute('aria-expanded', 'false');

      fireEvent.click(toggle);
      expect(screen.getByText('1 of 2 decisions selected')).toBeInTheDocument();
    });

    test('the Collapse button also returns focus to the toggle', async () => {
      renderPanel();
      await screen.findByRole('region', { name: 'Review 2 actions' });
      fireEvent.click(screen.getByRole('button', { name: 'Collapse' }));
      expect(screen.getByTestId('pending-tool-approval-button')).toHaveFocus();
    });
  });

  describe('reviewing a skill edit', () => {
    const request = (id: string, args: Record<string, unknown>): Agents.ToolApprovalRequest => ({
      name: 'edit_file',
      source: 'librechat_code',
      tool_call_id: id,
      arguments: args,
    });
    const skillEditAction: Agents.PendingAction = {
      ...pendingAction,
      actionId: 'action-2',
      payload: {
        type: 'tool_approval',
        action_requests: [
          {
            ...request('call-1', {
              path: 'skills/notes/SKILL.md',
              title: 'Switch to numbered steps',
              edits: [
                { old_text: 'Use bullets.', new_text: 'Use numbered steps.' },
                { old_text: '-- note', new_text: '' },
              ],
            }),
            description: 'The assistant wants to change the skill "notes"',
          },
          request('call-2', { path: 'src/index.ts', old_text: 'one', new_text: 'two' }),
        ],
        review_configs: ['call-1', 'call-2'].map((id) => ({
          action_name: 'edit_file',
          tool_call_id: id,
          allowed_decisions: ['approve', 'reject'],
        })),
      },
    };

    test('shows the skill and its change as a diff, and any other edit as arguments', async () => {
      const jotaiStore = createStore();
      jotaiStore.set(pendingApprovalActionFamily('conversation-1'), skillEditAction);
      render(
        <JotaiProvider store={jotaiStore}>
          <ApprovalProvider pendingAction={skillEditAction}>
            <PendingToolApprovalPanel
              conversationId="conversation-1"
              localize={localize}
              renderRequest={renderRequest}
            />
          </ApprovalProvider>
        </JotaiProvider>,
      );

      const skill = within(
        (await screen.findByRole('heading', { name: '1. Improve skill notes' })).closest(
          'section',
        ) as HTMLElement,
      );
      /* The title names the skill, so the caption drops its folder and the generic ask is not repeated. */
      expect(skill.getByText('SKILL.md')).toBeInTheDocument();
      expect(skill.queryByText('skills/notes/SKILL.md')).not.toBeInTheDocument();
      expect(skill.queryByText(/wants to change the skill/)).not.toBeInTheDocument();
      /* The counts are drawn as signed figures and said in words. */
      expect(skill.getByText('+1')).toBeInTheDocument();
      expect(skill.getByText('-2')).toBeInTheDocument();
      expect(skill.getByText('1 additions, 2 deletions')).toBeInTheDocument();
      expect(skill.getByText('Switch to numbered steps')).toBeInTheDocument();
      expect(skill.getByText('Use bullets.')).toBeInTheDocument();
      expect(skill.getByText('Use numbered steps.')).toBeInTheDocument();
      /* A removed line that begins like a file header is still a removed line. */
      expect(skill.getByText('-- note')).toBeInTheDocument();
      expect(skill.getByRole('button', { name: 'Approve' })).toBeInTheDocument();

      const other = within(
        screen
          .getByRole('heading', { name: '2. Edit src/index.ts' })
          .closest('section') as HTMLElement,
      );
      expect(other.getByText(/"old_text": "one"/)).toBeInTheDocument();
      expect(other.queryByTestId('diff-view')).not.toBeInTheDocument();
    });
  });

  describe('what a card says above its preview', () => {
    const describedAction = (description: string): Agents.PendingAction => ({
      ...pendingAction,
      actionId: 'action-3',
      payload: {
        type: 'tool_approval',
        action_requests: [
          {
            name: 'send_email',
            tool_call_id: 'call-1',
            description,
            arguments: { to: 'someone@example.com' },
          },
        ],
        review_configs: [
          {
            action_name: 'send_email',
            tool_call_id: 'call-1',
            allowed_decisions: ['approve', 'reject'],
          },
        ],
      },
    });

    const renderAction = (action: Agents.PendingAction) => {
      const jotaiStore = createStore();
      jotaiStore.set(pendingApprovalActionFamily('conversation-1'), action);
      render(
        <JotaiProvider store={jotaiStore}>
          <ApprovalProvider pendingAction={action}>
            <PendingToolApprovalPanel
              conversationId="conversation-1"
              localize={localize}
              renderRequest={renderRequest}
            />
          </ApprovalProvider>
        </JotaiProvider>,
      );
    };

    test("puts the call's description with its title, a coded one in the reader's language", async () => {
      renderAction(describedAction('Sends an email on your behalf'));
      /* A single call carries no number. */
      const card = within(
        (await screen.findByRole('heading', { name: 'send_email' })).closest(
          'section',
        ) as HTMLElement,
      );
      expect(card.getByText('Sends an email on your behalf')).toBeInTheDocument();
      expect(card.getByText('Proposed arguments')).toBeInTheDocument();

      cleanup();
      renderAction(describedAction(SCHEDULE_APPROVAL_REASON));
      expect(
        await screen.findByText(
          'You asked to approve each use of this tool when this schedule runs.',
        ),
      ).toBeInTheDocument();
      expect(screen.queryByText(SCHEDULE_APPROVAL_REASON)).not.toBeInTheDocument();
    });
  });
});

describe('reviewing a schedule', () => {
  const review = async (
    args: Record<string, unknown>,
    days?: number,
    access?: Parameters<typeof scheduleReason>[2],
    renderFollowChoice?: () => null,
  ) => {
    const action: Agents.PendingAction = {
      ...pendingAction,
      payload: {
        type: 'tool_approval',
        action_requests: [
          {
            name: 'create_schedule',
            tool_call_id: 'call-1',
            description: scheduleReason('Release helper', days, access),
            arguments: { name: 'Release check', prompt: 'Is it out?', ...args },
          },
        ],
        review_configs: [
          {
            action_name: 'create_schedule',
            tool_call_id: 'call-1',
            allowed_decisions: ['approve', 'reject'],
          },
        ],
      },
    };
    const store = createStore();
    store.set(pendingApprovalActionFamily('conversation-1'), action);
    render(
      <JotaiProvider store={store}>
        <ApprovalProvider pendingAction={action}>
          <PendingToolApprovalPanel
            conversationId="conversation-1"
            localize={(key, values) => (values ? `${key} ${Object.values(values).join('|')}` : key)}
            renderRequest={renderRequest}
            renderFollowChoice={renderFollowChoice}
          />
        </ApprovalProvider>
      </JotaiProvider>,
    );
    return within(await screen.findByTestId('approval-schedule')).getAllByRole('definition');
  };

  test('says what runs, when, and where', async () => {
    const [agent, when, where] = await review({ in_minutes: 120 });
    expect(agent).toHaveTextContent('Release helper');
    expect(when).toHaveTextContent('com_ui_approval_schedule_in in 2 hours');
    expect(where).toHaveTextContent(/^com_ui_approval_schedule_new_chat$/);
    expect(screen.getByText(/com_ui_review_create_schedule Release check/)).toBeInTheDocument();
    const prompt = screen.getByRole('region', { name: 'com_ui_prompt' });
    expect(prompt).toHaveTextContent('Is it out?');
    expect(prompt).toHaveAttribute('tabindex', '0');
  });

  test('keeps the time and the number of runs beside the question for tools', async () => {
    const args = { cron: '0 9 * * *', max_runs: 3 };
    const terms = await review(args, undefined, { agentId: 'agent_1' }, () => null);
    expect(terms[0]).toHaveTextContent('com_ui_schedule_runs_daily');
    expect(terms[1]).toHaveTextContent('3');
    expect(screen.queryByText('Release helper')).toBeNull();
    expect(screen.getByRole('button', { name: 'com_ui_prompt' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });

  test('says that the runs can use every tool where there is nothing to choose', async () => {
    await review({ in_minutes: 5 }, undefined, { allTools: true }, () => null);
    expect(screen.getByText('com_ui_schedule_all_tools Release helper')).toBeInTheDocument();
    cleanup();
    await review({ in_minutes: 5 }, undefined, undefined, () => null);
    expect(screen.queryByText(/com_ui_schedule_all_tools/)).toBeNull();
  });

  test('says how often a repeating one runs, in words, and when next', async () => {
    const [, when, where] = await review({
      cron: '0 9 * * *',
      timezone: 'Asia/Tokyo',
      where: 'this_chat',
    });
    expect(when).toHaveTextContent(
      /com_ui_approval_schedule_repeats com_ui_schedule_runs_daily 9:00.*\|.*9:00.*\|Asia\/Tokyo/,
    );
    expect(where).toHaveTextContent('com_ui_approval_schedule_here');
  });

  test('says until when a repeating one runs', async () => {
    const terms = await review({ cron: '0 9 * * *', until: '2099-07-01T09:00' });
    expect(terms).toHaveLength(4);
    expect(terms[2]).toHaveTextContent('2099-07-01 09:00');
  });

  test('says from when a repeating one runs, and how many times', async () => {
    const terms = await review({ cron: '0 9 * * *', from: '2099-01-15T00:00', max_runs: 1500 });
    expect(terms).toHaveLength(5);
    expect(terms[2]).toHaveTextContent('2099-01-15 00:00');
    expect(terms[3]).toHaveTextContent((1500).toLocaleString());
  });

  test('says when the server ends one that names no end itself', async () => {
    const terms = await review({ cron: '0 9 * * *' }, 90);
    expect(terms).toHaveLength(4);
    expect(terms[0]).toHaveTextContent(/^Release helper$/);
    expect(terms[2]).toHaveTextContent('com_ui_approval_schedule_days 90');
  });

  test('gives the shortest time between runs for any other expression', async () => {
    const [, when, where] = await review({ cron: '*/20 9-17 * * *' });
    expect(where).toHaveTextContent('com_ui_approval_schedule_new_chats');
    expect(when).toHaveTextContent('com_ui_approval_schedule_cron */20 9-17 * * *|20 minutes');
  });
});

describe('reviewing a subscription', () => {
  const review = async (
    args: Record<string, unknown>,
    description = `${SUBSCRIBE_AGENT_LABEL}Release helper`,
    renderFollowChoice?: () => null,
  ) => {
    const action: Agents.PendingAction = {
      ...pendingAction,
      payload: {
        type: 'tool_approval',
        action_requests: [
          {
            name: 'subscribe',
            tool_call_id: 'call-1',
            description,
            arguments: { item: 'acme/widget#42', ...args },
          },
        ],
        review_configs: [
          {
            action_name: 'subscribe',
            tool_call_id: 'call-1',
            allowed_decisions: ['approve', 'reject'],
          },
        ],
      },
    };
    const store = createStore();
    store.set(pendingApprovalActionFamily('conversation-1'), action);
    render(
      <JotaiProvider store={store}>
        <ApprovalProvider pendingAction={action}>
          <PendingToolApprovalPanel
            conversationId="conversation-1"
            localize={(key, values) => (values ? `${key} ${Object.values(values).join('|')}` : key)}
            renderRequest={renderRequest}
            renderFollowChoice={renderFollowChoice}
          />
        </ApprovalProvider>
      </JotaiProvider>,
    );
    return within(await screen.findByTestId('approval-subscribe')).getAllByRole('definition');
  };

  test('shows the trigger restrictions and the effective duration', async () => {
    const [, events, from, until] = await review(
      { days: 10, approvalKey: 'a'.repeat(64) },
      subscribeReason('Helper', { days: 2, actors: 'write', bots: false, checks: true }),
    );
    expect(events).toHaveTextContent('com_ui_approval_subscribe_checks');
    expect(from).toHaveTextContent('com_ui_approval_subscribe_people_write');
    expect(until).toHaveTextContent('com_ui_approval_subscribe_days 2');
  });

  test('says that the yes lets bots in, where the trigger has them out', async () => {
    const [, , from] = await review(
      { bots: true },
      subscribeReason('Helper', { days: 2, actors: 'write', bots: true, botsAdded: true }),
    );
    expect(from).toHaveTextContent('com_ui_approval_subscribe_write');
    expect(from).toHaveTextContent('com_ui_approval_subscribe_bots_added');
  });

  test('says only what the question does not, and folds the instructions', async () => {
    const terms = await review(
      { instructions: 'Tell me why' },
      subscribeReason('Helper', { days: 2, actors: 'write', bots: false, agentId: 'agent_1' }),
      () => null,
    );
    expect(terms.map((term) => term.textContent)).toEqual([
      'com_ui_approval_subscribe_events_all',
      'com_ui_approval_subscribe_people_write',
      'com_ui_approval_subscribe_days 2',
    ]);
    const name = 'com_ui_approval_subscribe_instructions';
    expect(screen.queryByRole('region', { name })).toBeNull();
    const fold = screen.getByRole('button', { name });
    expect(fold).toHaveTextContent('Tell me why');
    fireEvent.click(fold);
    expect(screen.getByRole('region', { name })).toHaveTextContent('Tell me why');
  });

  test('names an unrestricted audience, except for checks without a sender', async () => {
    const [, events, from] = await review(
      {},
      subscribeReason('Helper', { days: 2, actors: 'any', bots: true, checks: true }),
    );
    expect(events).toHaveTextContent('com_ui_approval_subscribe_checks');
    expect(from).toHaveTextContent('com_ui_approval_subscribe_anyone');
  });

  test('says what the chat follows, for how long, and what the agent may do', async () => {
    const [agent, events, until, where, may] = await review({ instructions: 'Tell me why' });
    expect(agent).toHaveTextContent('Release helper');
    expect(events).toHaveTextContent('com_ui_approval_subscribe_events_all');
    expect(until).toHaveTextContent('com_ui_approval_subscribe_longest');
    expect(where).toHaveTextContent('com_ui_approval_schedule_here');
    expect(may).toHaveTextContent('com_ui_approval_subscribe_no_tools');
    expect(screen.getByText('com_ui_review_subscribe acme/widget#42')).toBeInTheDocument();
    const body = screen.getByRole('region', { name: 'com_ui_approval_subscribe_instructions' });
    expect(body).toHaveTextContent('Tell me why');
  });

  test('names the events it is held to, and says when there are no instructions', async () => {
    const [, events, until] = await review({
      events: ['github.pull_request.closed', 'some.other'],
      days: 3,
    });
    expect(events).toHaveTextContent('com_ui_events_origin_closed · some.other');
    expect(until).toHaveTextContent('com_ui_approval_subscribe_days 3');
    expect(screen.getByText('com_ui_approval_subscribe_no_instructions')).toBeInTheDocument();
  });
});

describe('oneClick fallback for calls that ask for tools', () => {
  const show = (action: Agents.PendingAction) => {
    const store = createStore();
    store.set(pendingApprovalActionFamily('conversation-1'), action);
    return render(
      <JotaiProvider store={store}>
        <ApprovalProvider pendingAction={action}>
          <PendingToolApprovalPanel
            conversationId="conversation-1"
            oneClick
            localize={(key, values) => (values ? `${key} ${Object.values(values).join('|')}` : key)}
            renderRequest={renderRequest}
            renderFollowChoice={() => <div data-testid="legacy-choice" />}
          />
          <PendingToolApprovalButton
            conversationId="conversation-1"
            oneClick
            localize={(key, values) => (values ? `${key} ${Object.values(values).join('|')}` : key)}
          />
        </ApprovalProvider>
      </JotaiProvider>,
    );
  };

  test('keeps today panel and toggle when a follow or schedule asks for tools, also beside a command', async () => {
    const followAndCommand: Agents.PendingAction = {
      ...pendingAction,
      payload: {
        type: 'tool_approval',
        action_requests: [
          {
            name: 'subscribe',
            tool_call_id: 'call-follow',
            description: subscribeReason('Helper', {
              days: 7,
              actors: 'write',
              bots: false,
              agentId: 'agent_1',
            }),
            arguments: { item: 'acme/widget#42', instructions: 'Watch it.' },
          },
          {
            name: 'bash_tool',
            tool_call_id: 'call-cmd',
            source: 'librechat_code',
            arguments: { command: 'ls' },
          },
        ],
        review_configs: [
          {
            action_name: 'subscribe',
            tool_call_id: 'call-follow',
            allowed_decisions: ['approve', 'reject'],
          },
          {
            action_name: 'bash_tool',
            tool_call_id: 'call-cmd',
            allowed_decisions: ['approve', 'reject'],
          },
        ],
      },
    };
    show(followAndCommand);
    expect(await screen.findByRole('button', { name: 'com_ui_continue' })).toBeInTheDocument();
    expect(screen.getByTestId('pending-tool-approval-button')).toBeInTheDocument();
    expect(screen.getByTestId('approval-subscribe')).toBeInTheDocument();
    expect(screen.getByText('ls')).toBeInTheDocument();
  });

  test('uses direct cards and hides the toggle when no call asks for tools', async () => {
    show(pendingAction);
    expect(await screen.findAllByTestId('tool-request')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'com_ui_continue' })).toBeNull();
    expect(screen.queryByTestId('pending-tool-approval-button')).toBeNull();
  });
});
