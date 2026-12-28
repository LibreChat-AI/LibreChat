import { createHmac } from 'node:crypto';
import type { AllMethods, SessionReaderScope, SessionReadMethods } from '@librechat/data-schemas';
import type { HookCallback } from '@librechat/agents';
import type { SessionApproval } from './contract';
import type { SessionOwner } from './owner';
import { fitsApprovalCard, isLockedChatQuestion, LOCKED_CHAT } from './contract';
import { isSessionOwner } from './owner';

type SessionAccess = NonNullable<Awaited<ReturnType<SessionReadMethods['checkSession']>>>;
export type SessionOwnerMethods = Pick<AllMethods, 'getUserById' | 'isAgentTriggerPrincipalActive'>;

export interface LockedReads {
  hook: HookCallback<'PreToolUse'>;
  /** Checks a chat for one call, or takes over the check its hook just made. */
  open: (call: string, conversationId: string) => Promise<SessionAccess | null>;
}

function question(title: string, conversationId: string): string {
  const describe = (name: string) =>
    `This agent wants to read your chat ${name}. You can no longer use the agent of that chat.`;
  const named = describe(JSON.stringify(title));
  // A title with nothing visible in it would not say which chat is meant.
  return /[\p{L}\p{N}\p{P}\p{S}]/u.test(title) && fitsApprovalCard(named)
    ? named
    : describe(conversationId);
}

/**
 * Lets one run read its owner's chats whose agent they may no longer use, each after they
 * approve it. An approval lives in this run only and replaces the agent grant, nothing else.
 */
export function createLockedReads({
  agentId,
  owner,
  scope,
  key,
  reader,
  users,
  target,
  approval,
  asksAnyway,
}: {
  agentId: string;
  owner: SessionOwner;
  scope: SessionReaderScope;
  key: string;
  reader: SessionReadMethods;
  users: SessionOwnerMethods;
  /** The chat a valid call reads. */
  target: (toolName: string, input: Record<string, unknown>) => string | undefined;
  approval?: SessionApproval;
  /** Whether the policy asks about every call of a tool, so that this run pauses again. */
  asksAnyway?: (toolName: string) => boolean;
}): LockedReads {
  const secret = createHmac('sha256', key).update('librechat:session-reads:locked:v1').digest();
  /** Ties a question to the chat's agent without showing which agent that is. */
  const seal = ({ conversationId, agentId: chatAgent }: SessionAccess['session']) =>
    createHmac('sha256', secret)
      .update(JSON.stringify([owner.id, owner.tenantId, agentId, conversationId, chatAgent]))
      .digest('base64url');

  const requests = new Map(
    approval?.payload.action_requests.map((request) => [request.tool_call_id, request]),
  );
  const approved = new Set(
    approval?.decisions
      .filter(({ decision, scope: kept }) => decision === 'approve' && (!kept || kept === 'once'))
      .map(({ tool_call_id }) => tool_call_id),
  );
  /** Arguments of the calls this run was paused about because their chat is locked. */
  const questions = new Map<string, Record<string, unknown>>();
  const grants = new Map<unknown, unknown>();
  for (const [call, request] of requests) {
    if (!isLockedChatQuestion(request) || typeof request.arguments === 'string') continue;
    questions.set(call, request.arguments);
    if (approved.has(call))
      grants.set(request.arguments.conversation_id, request.arguments[LOCKED_CHAT]);
  }
  const asked = new Set<string>();
  const ready = new Map<string, { conversationId: string; access: SessionAccess | null }>();

  const currentScope = async (): Promise<SessionReaderScope | undefined> => {
    const user = await users.getUserById(owner.id, 'role tenantId idOnTheSource');
    if (
      !user?.role ||
      (user.tenantId || undefined) !== owner.tenantId ||
      !(await users.isAgentTriggerPrincipalActive(owner.id))
    )
      return;
    return { ...scope, role: user.role, idOnTheSource: user.idOnTheSource ?? null };
  };

  const deny = (reason: string) => ({ decision: 'deny' as const, reason });
  const ask = (reason?: string) => ({
    decision: 'ask' as const,
    allowedDecisions: ['approve' as const, 'reject' as const],
    reason,
  });

  return {
    async hook({ executingAgentId, toolName, toolUseId, toolInput }) {
      if (executingAgentId !== agentId) return {};
      const conversationId = target(toolName, toolInput);
      const request = requests.get(toolUseId);
      const paused = questions.get(toolUseId);
      if (request && paused) {
        // Refuse here: the SDK answers a rejected call with the question, which names the title.
        return approved.has(toolUseId) &&
          request.name === toolName &&
          paused.conversation_id === conversationId
          ? ask(request.description)
          : deny('your owner did not approve reading this chat');
      }
      if (!conversationId || !isSessionOwner(owner)) return {};
      try {
        const access = (await reader.canReadAgentSessions(scope))
          ? await reader.checkSession(scope, conversationId)
          : null;
        if (!access?.locked) {
          ready.set(toolUseId, { conversationId, access });
          return {};
        }
        if (grants.has(conversationId) && !asksAnyway?.(toolName)) return {};
        // Already answered as an ordinary call; a new question cannot replace that one.
        if (request) return {};
        // Only one of several simultaneous questions survives the pause.
        if (asked.has(conversationId))
          return deny('your owner is being asked about this chat; call again after their answer');
        asked.add(conversationId);
        return {
          ...ask(question(access.title, conversationId)),
          updatedInput: { ...toolInput, [LOCKED_CHAT]: seal(access.session) },
        };
      } catch {
        // The SDK turns a failed hook into a question. The read reports the failure instead.
        return {};
      }
    },
    async open(call, conversationId) {
      const found = ready.get(call);
      ready.delete(call);
      if (found?.conversationId === conversationId) return found.access;
      const grant = grants.get(conversationId);
      const current = grant == null ? scope : await currentScope();
      if (!current || !(await reader.canReadAgentSessions(current))) return null;
      const access = await reader.checkSession(current, conversationId);
      if (!access || (!access.locked && !questions.has(call))) return access;
      return grant != null && grant === seal(access.session) ? access : null;
    },
  };
}
