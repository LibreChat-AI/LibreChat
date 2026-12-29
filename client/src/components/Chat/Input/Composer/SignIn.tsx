import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { useAtom } from 'jotai';
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Constants } from 'librechat-data-provider';
import { Button, IconButton } from '@librechat/client';
import { useIsSubmitting } from '@librechat/chat/react';
import type { TConversation } from 'librechat-data-provider';
import {
  useGetAgentByIdQuery,
  useGetStartupConfig,
  useMCPConnectionStatusQuery,
} from '~/data-provider';
import { useCanUseMCP, useCatalogReady, useLocalize, useMCPServerManager } from '~/hooks';
import MCPConfigDialog from '~/components/MCP/MCPConfigDialog';
import { mcpClosedSignInsAtom } from '~/store/mcp';
import { isEphemeralAgent } from '~/common';
import { cn } from '~/utils';

const none: string[] = [];

/** One line above the message box while a sign-in to an MCP server that this chat uses has ended. */
function SignIn({
  index,
  conversation,
  chosen,
  showTools,
  onDone,
}: {
  index: number;
  conversation: TConversation | null;
  /** The servers of a chat without an agent, chosen in the message box or set by its model spec. */
  chosen?: string[];
  /** Whether the message box offers its own tools, and so has the servers' status loaded. */
  showTools: boolean;
  /** Called when the line is closed or its last sign-in is done, to give focus back. */
  onDone: () => void;
}) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const [closed, setClosed] = useAtom(mcpClosedSignInsAtom);
  /** The server whose dialog is open. */
  const [server, setServer] = useState<string | null>(null);

  const conversationId = conversation?.conversationId ?? Constants.NEW_CONVO;
  const agentId = conversation?.agent_id;
  const hasAgent = !showTools && !!agentId && !isEphemeralAgent(agentId);
  const { data: agent } = useGetAgentByIdQuery(agentId, { enabled: hasAgent });
  const used = (hasAgent ? agent?.mcpServerNames : chosen) ?? none;

  const { data: startupConfig } = useGetStartupConfig();
  const usesDefaults = !conversation?.spec && !!startupConfig?.modelSpecs?.list?.length;
  const storageContextKey = usesDefaults ? `${Constants.spec_defaults_key}` : undefined;

  /** Fills the cache that the manager reads. The tools of the message box do so elsewhere. */
  const canUseMcp = useCanUseMCP();
  const ready = useCatalogReady('mcpServers');
  const { refetch } = useMCPConnectionStatusQuery({
    enabled: canUseMcp && ready && !showTools && used.length > 0,
  });
  const { connectServer, connectionViews, availableMCPServersMap } = useMCPServerManager({
    conversationId,
    storageContextKey,
  });

  const ended = useMemo(
    () =>
      used.filter((name) => {
        const view = connectionViews[name];
        return (
          availableMCPServersMap?.[name] != null &&
          view?.observation?.signInEnded === true &&
          !view.canUse
        );
      }),
    [used, connectionViews, availableMCPServersMap],
  );
  const shown = ended.filter((name) => !closed.includes(name));
  const titleOf = (name: string) => availableMCPServersMap?.[name]?.title?.trim() || name;

  useEffect(() => {
    if (closed.some((name) => connectionViews[name]?.canUse)) {
      setClosed(closed.filter((name) => !connectionViews[name]?.canUse));
    }
  }, [closed, connectionViews, setClosed]);

  /** A sign-in can end while the chat stays open, so each finished answer reads the status once. */
  const answering = useIsSubmitting(index);
  const wasAnswering = useRef(answering);
  useEffect(() => {
    const finished = wasAnswering.current && !answering;
    wasAnswering.current = answering;
    if (finished && canUseMcp && ready && used.length > 0) {
      void refetch({ cancelRefetch: false });
    }
  }, [answering, canUseMcp, ready, used, refetch]);

  const signedIn = server != null && connectionViews[server]?.canUse === true;
  useEffect(() => {
    if (signedIn) {
      setServer(null);
      onDone();
    }
  }, [signedIn, onDone]);

  const open = (name: string) => {
    setServer(name);
    /** Nothing to fill in first, so the press already asks for the sign-in link. */
    if (Object.keys(availableMCPServersMap?.[name]?.customUserVars ?? {}).length === 0) {
      void connectServer(name);
    }
  };

  const close = () => {
    setClosed([...closed, ...shown]);
    onDone();
  };

  let text = '';
  if (shown.length === 1) {
    text = localize('com_ui_mcp_sign_in_ended', { 0: titleOf(shown[0]) });
  } else if (shown.length > 1) {
    const names = new Intl.ListFormat(i18n.language, { type: 'conjunction' });
    text = localize('com_ui_mcp_sign_ins_ended', { 0: names.format(shown.map(titleOf)) });
  }

  return (
    <>
      <div
        className={cn(
          text &&
            'border-border-light bg-surface-secondary mx-2 mb-2 flex items-center gap-2 rounded-2xl border py-1.5 ps-3.5 pe-1.5 sm:mx-0',
        )}
      >
        {text && (
          <span aria-hidden="true" className="bg-status-warning size-2 shrink-0 rounded-full" />
        )}
        {/* Mounted for good: a live region that appears with its text is often not announced. */}
        <span role="status" className="text-text-primary min-w-0 flex-1 text-sm break-words">
          {text}
        </span>
        {text && (
          <>
            <Button
              type="button"
              variant="outline"
              size="xs"
              aria-label={localize('com_ui_mcp_sign_in_server', { 0: titleOf(shown[0]) })}
              onClick={() => open(shown[0])}
            >
              {localize('com_ui_mcp_sign_in')}
            </Button>
            <IconButton
              type="button"
              label={localize('com_ui_dismiss')}
              variant="ghost"
              size="sm"
              onClick={close}
            >
              <X className="size-4" aria-hidden="true" />
            </IconButton>
          </>
        )}
      </div>
      {server != null && (
        <MCPConfigDialog
          isOpen
          serverName={server}
          conversationId={conversationId}
          storageContextKey={storageContextKey}
          onOpenChange={(isOpen) => !isOpen && setServer(null)}
        />
      )}
    </>
  );
}

export default memo(SignIn);
