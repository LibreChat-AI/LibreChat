import { useMemo } from 'react';
import { GitBranchPlus } from 'lucide-react';
import { cn, useLocalize, TooltipAnchor, disabledInkClasses } from '@librechat/client';
import {
  getModelLabel,
  EModelEndpoint,
  getEndpointField,
  isAgentsEndpoint,
  stripAgentIdSuffix,
  isRetiredEndpoint,
  parseEphemeralAgentId,
} from 'librechat-data-provider';
import type { Agent } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import MessageEndpointIcon from './icons/MessageEndpointIcon';
import MessageTimestamp from './messages/MessageTimestamp';
import { useMessagesHost } from '../react/messages/host';
import { useMessagePartsHost } from '../react/host';
import { NAV_CLEARANCE } from './parts/rows';

/** Who a column belongs to, for the header drawn above it. */
export type ParallelColumnHeaderProps = {
  agentId: string;
  messageId: string;
  createdAt?: string | null;
  isSubmitting: boolean;
  conversationId?: string | null;
};

/** What a host hears once a branch it was asked for has settled. */
export type ColumnBranchOutcome = { onSuccess: () => void; onError: () => void };

/** How a column's branch button reaches the host. */
export type ColumnBranch = {
  /** Starts a conversation branched from one agent's column of a message. */
  branch: (target: { messageId: string; agentId: string }) => void;
  /** Whether a branch is being created. */
  pending: boolean;
};

/** A hook that branches a conversation from one column, and reports the outcome it is given. */
export type UseColumnBranch = (
  conversationId: string | null,
  outcome: ColumnBranchOutcome,
) => ColumnBranch;

type Author = {
  name: string;
  endpoint: string;
  model?: string | null;
  agent?: Agent;
};

/** Branches the conversation from one agent's column, and reports the outcome in a toast. */
function BranchButton({
  agentId,
  messageId,
  isSubmitting,
  conversationId,
  useBranch,
}: Omit<ParallelColumnHeaderProps, 'createdAt'> & { useBranch: UseColumnBranch }): ReactNode {
  const localize = useLocalize();
  const showToast = useMessagePartsHost().useToast();
  const { branch, pending } = useBranch(conversationId ?? null, {
    onSuccess: () => showToast({ message: localize('com_ui_branch_created'), status: 'success' }),
    onError: () => showToast({ message: localize('com_ui_branch_error'), status: 'error' }),
  });
  /** Hidden rather than removed, so the header keeps its width while a reply streams. */
  const unavailable = !messageId || !agentId || isSubmitting;

  return (
    <TooltipAnchor
      description={localize('com_ui_branch_message')}
      render={
        <button
          type="button"
          onClick={() => {
            if (!unavailable && !pending) {
              branch({ messageId, agentId });
            }
          }}
          disabled={unavailable || pending}
          className={cn(
            'flex h-6 w-6 shrink-0 items-center justify-center rounded-md',
            'text-text-secondary hover:bg-surface-hover hover:text-text-primary transition-colors',
            'focus-visible:ring-focus-control focus-visible:ring-2 focus-visible:ring-offset-1 focus-visible:outline-hidden',
            'disabled:cursor-not-allowed disabled:opacity-50',
            disabledInkClasses,
            unavailable && 'invisible',
          )}
          aria-label={localize('com_ui_branch_message')}
        >
          <GitBranchPlus className="h-4 w-4" aria-hidden="true" />
        </button>
      }
    />
  );
}

const noEndpointsConfig = () => undefined;

/**
 * The header of one column where agents ran side by side: the agent's icon and name, the time of
 * the message, and a button that branches the conversation from that agent's reply when the host
 * can (`useBranch`). Without that the header has no button.
 */
export default function ColumnHeader({
  agentId,
  messageId,
  createdAt,
  isSubmitting,
  conversationId,
  useBranch,
}: ParallelColumnHeaderProps & { useBranch?: UseColumnBranch }): ReactNode {
  const localize = useLocalize();
  const { useAgentsMap, useEndpointsConfig = noEndpointsConfig } = useMessagesHost();
  const agentsMap = useAgentsMap();
  const endpointsConfig = useEndpointsConfig() ?? undefined;

  const author = useMemo<Author>(() => {
    if (!agentId) {
      return { name: localize('com_ui_agent'), endpoint: EModelEndpoint.agents };
    }
    /** A suffix tells apart parallel agents that share an id. */
    const id = stripAgentIdSuffix(agentId);
    const agent = agentsMap?.[id];
    if (agent) {
      return { name: agent.name ?? '', endpoint: EModelEndpoint.agents, model: agent.model, agent };
    }
    /** A column of a model picked for the turn names its endpoint, model and sender in its id. */
    const ephemeral = parseEphemeralAgentId(agentId);
    if (ephemeral) {
      const modelLabels =
        !isAgentsEndpoint(ephemeral.endpoint) && !isRetiredEndpoint(ephemeral.endpoint)
          ? getEndpointField(endpointsConfig, ephemeral.endpoint, 'modelLabels')
          : undefined;
      const modelDisplayName = getModelLabel(modelLabels, ephemeral.model) ?? ephemeral.model;
      return {
        name: ephemeral.sender || modelDisplayName || localize('com_endpoint_ai'),
        endpoint: ephemeral.endpoint,
        model: ephemeral.model,
      };
    }
    return { name: id, endpoint: EModelEndpoint.agents };
  }, [agentId, agentsMap, endpointsConfig, localize]);

  return (
    <div
      className={cn(
        'border-border-light mb-2 flex items-center justify-between gap-2 border-b pb-2',
        NAV_CLEARANCE.pad,
      )}
    >
      <div className="flex min-h-6 min-w-0 items-center gap-2">
        <div className="flex h-5 w-5 shrink-0 items-center justify-center overflow-hidden rounded-full">
          <MessageEndpointIcon
            endpoint={author.endpoint}
            model={author.model}
            isCreatedByUser={false}
            iconURL={author.agent?.avatar?.filepath ?? ''}
            agentName={author.agent?.name ?? ''}
            size={28.8}
          />
        </div>
        <span className="text-text-primary truncate text-sm font-medium">{author.name}</span>
        <MessageTimestamp value={createdAt} className="truncate" />
      </div>
      {useBranch != null && (
        <BranchButton
          agentId={agentId}
          messageId={messageId}
          isSubmitting={isSubmitting}
          conversationId={conversationId}
          useBranch={useBranch}
        />
      )}
    </div>
  );
}
