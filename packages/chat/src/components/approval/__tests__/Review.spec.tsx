/**
 * @jest-environment jsdom
 */
import React, { useEffect } from 'react';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { SCHEDULE_APPROVAL_REASON } from 'librechat-data-provider';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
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
        arguments: { command: 'npm test -- new' },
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

function renderApproval(initialAutoExpand = true) {
  const jotaiStore = createStore();
  let conversationId = 'conversation-1';
  let action: Agents.PendingAction | null = pendingAction;
  let autoExpand = initialAutoExpand;
  jotaiStore.set(pendingApprovalActionFamily(conversationId), action);
  const tree = () => (
    <JotaiProvider store={jotaiStore}>
      <ApprovalProvider pendingAction={action}>
        <PendingToolApprovalPanel
          conversationId={conversationId}
          autoExpand={autoExpand}
          localize={localize}
          renderRequest={renderRequest}
        />
        <PendingToolApprovalButton conversationId={conversationId} localize={localize} />
      </ApprovalProvider>
    </JotaiProvider>
  );
  const result = render(tree());
  return {
    configure: (value: boolean) => {
      autoExpand = value;
      result.rerender(tree());
    },
    setAction: (value: Agents.PendingAction | null) => {
      action = value;
      act(() => jotaiStore.set(pendingApprovalActionFamily(conversationId), value));
      result.rerender(tree());
    },
    showConversation: (value: string) => {
      conversationId = value;
      action = { ...pendingAction, conversationId };
      act(() => jotaiStore.set(pendingApprovalActionFamily(conversationId), action));
      result.rerender(tree());
    },
  };
}

describe('PendingToolApproval', () => {
  test('autoExpand false waits for the toggle and still allows manual collapse', () => {
    renderApproval(false);
    expect(screen.queryByRole('region', { name: 'Review 2 actions' })).not.toBeInTheDocument();
    const toggle = screen.getByTestId('pending-tool-approval-button');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(toggle);
    expect(screen.getByRole('region', { name: 'Review 2 actions' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Collapse' }));
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
  });

  test('late configuration can retract and restore automatic expansion', () => {
    const { configure } = renderApproval();
    expect(screen.getByRole('region', { name: 'Review 2 actions' })).toBeInTheDocument();
    configure(false);
    expect(screen.queryByRole('region', { name: 'Review 2 actions' })).not.toBeInTheDocument();
    configure(true);
    expect(screen.getByRole('region', { name: 'Review 2 actions' })).toBeInTheDocument();
  });

  test('manual close survives configuration changes, a gap and a new pending action', () => {
    const { configure, setAction } = renderApproval();
    fireEvent.keyDown(screen.getByRole('button', { name: 'Collapse' }), { key: 'Escape' });
    configure(false);
    configure(true);
    setAction(null);
    setAction({ ...pendingAction, actionId: 'action-2' });
    expect(screen.queryByRole('region', { name: 'Review 2 actions' })).not.toBeInTheDocument();
  });

  test('manual reopen survives late collapsed configuration and subsequent actions', () => {
    const { configure, setAction } = renderApproval();
    const toggle = screen.getByTestId('pending-tool-approval-button');
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    configure(false);
    setAction(null);
    setAction({ ...pendingAction, actionId: 'action-2' });
    expect(screen.getByRole('region', { name: 'Review 2 actions' })).toBeInTheDocument();
  });

  test('a manual choice belongs to its conversation', () => {
    const { showConversation } = renderApproval();
    fireEvent.click(screen.getByRole('button', { name: 'Collapse' }));
    showConversation('conversation-2');
    expect(screen.getByRole('region', { name: 'Review 2 actions' })).toBeInTheDocument();
    showConversation('conversation-1');
    expect(screen.queryByRole('region', { name: 'Review 2 actions' })).not.toBeInTheDocument();
  });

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
