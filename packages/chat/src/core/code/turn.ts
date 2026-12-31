import type { TConversation } from 'librechat-data-provider';
import type { CodeWorkspaceBlockReason, CodeWorkspaceInputs } from './workspace';
import type { CodeApprovalModeInputs } from './approval';
import type { BuildTurnInput } from '../turns';
import { resolveCodeApprovalModes, resolveSubmittedCodeApprovalMode } from './approval';
import { codeWorkspaceBlockReason, resolveCodeWorkspace } from './workspace';
import { withSubmittedCodeDecision } from '../decision';

/** What a send's code decision reads, as the app stores it: no defaults and no derivation. */
export interface TurnCodeInputs {
  workspace: CodeWorkspaceInputs;
  /** The approval mode's mode is the one the workspace resolves, so it is not an input. */
  approval: Omit<CodeApprovalModeInputs, 'codeEnvironmentMode'>;
  /** The pane's conversation at send time, which can be ahead of the one last rendered. */
  latest: TConversation | null;
}

/** The code workspace and approval a send carries. */
export interface TurnCodeDecision {
  code: BuildTurnInput['code'];
  /** Records the decision on the pane's conversation once the send is published. */
  apply: (conversation: TConversation) => TConversation | null;
}

/** The code decision for one send, or the specific reason sending is blocked. */
export type TurnCodeResult =
  | { ok: true; decision: TurnCodeDecision }
  | { ok: false; reason: CodeWorkspaceBlockReason };

/**
 * Resolves the code decision for one send, or returns why the send is blocked:
 * a recovery or replacement is in flight, the workspace is still loading, or no
 * attached workspace is available.
 */
export function resolveTurnCodeResult(
  { workspace, approval, latest }: TurnCodeInputs,
  submitted: TConversation | null,
): TurnCodeResult {
  const derivation = resolveCodeWorkspace(workspace);
  const latestApprovalMode = latest?.codeApprovalMode;
  const submission = derivation.resolveSubmission(
    latest?.codeWorkspaces ?? submitted?.codeWorkspaces,
    latest?.codeEnvironmentMode ?? submitted?.codeEnvironmentMode,
  );
  if (submission == null) {
    return { ok: false, reason: codeWorkspaceBlockReason(derivation.state, workspace) };
  }
  const { modes, selected } = resolveCodeApprovalModes({
    ...approval,
    codeEnvironmentMode: derivation.mode,
  });
  const { codeEnvironmentMode, codeWorkspaces } = submission;
  const decision: TurnCodeDecision = {
    code: {
      approvalMode: resolveSubmittedCodeApprovalMode({
        requested: latestApprovalMode,
        modes,
        fallback: selected,
        codeEnvironmentMode,
      }),
      latestApprovalMode,
      environmentMode: codeEnvironmentMode,
      workspaces: codeWorkspaces,
    },
    apply: (current) => withSubmittedCodeDecision(current, submission),
  };
  return { ok: true, decision };
}

/**
 * The code decision for one send, or `null` when the send has to wait: a recovery or replacement
 * is in flight, or the attached workspaces cannot be resolved yet.
 */
export function resolveTurnCode(
  inputs: TurnCodeInputs,
  submitted: TConversation | null,
): TurnCodeDecision | null {
  const result = resolveTurnCodeResult(inputs, submitted);
  return result.ok ? result.decision : null;
}
