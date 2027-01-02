import { useContext, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ResourceType } from 'librechat-data-provider';
import { CopyPlus, KeyRound, MessageCircle, Trash2 } from 'lucide-react';
import type { Agent } from 'librechat-data-provider';
import type { ComponentProps } from 'react';
import type { MenuItemProps } from '~/common/menus';
import { useDuplicateAgent } from '~/components/SidePanel/Agents/DuplicateAgent';
import { DeleteAgentDialog } from '~/components/SidePanel/Agents/DeleteButton';
import { AgentEditorContext } from '~/components/Automations/useAgentEditor';
import { usePublishEntry } from '~/components/Marketplace/Publish';
import More, { hasItems } from '~/components/Workspace/Page/More';
import { GenericGrantAccessDialog } from '~/components/Sharing';
import { withAgent } from '~/components/Workspace/params';
import Served from '~/components/SidePanel/Agents/Served';
import { isEphemeralAgent } from '~/common';
import { useLocalize } from '~/hooks';

type DeleteProps = ComponentProps<typeof DeleteAgentDialog>;

/** Everything about the agent that is not its content: rare, and one of them destructive,
 *  so they stay behind one button instead of lining the bar. */
export default function Menu({
  agentId,
  agent,
  canDuplicate,
  canDelete,
  apiAccess,
  onStartChat,
  setCurrentAgentId,
  createMutation,
}: {
  agentId: string;
  /** The stored agent, which a marketplace listing is published from. */
  agent?: Partial<Pick<Agent, '_id' | 'id' | 'name' | 'description' | 'sdk_runtime'>>;
  canDuplicate: boolean;
  canDelete: boolean;
  /** Who may call this agent through the API. Absent when the user cannot manage that. */
  apiAccess?: { resourceDbId: string; resourceName: string };
  /** Present only where no Start chat button is on screen. */
  onStartChat?: () => void;
} & Pick<DeleteProps, 'setCurrentAgentId' | 'createMutation'>) {
  const localize = useLocalize();
  const editor = useContext(AgentEditorContext);
  const [deleting, setDeleting] = useState(false);
  const [managingApi, setManagingApi] = useState(false);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const apiRef = useRef<HTMLButtonElement>(null);
  const [, setParams] = useSearchParams();
  const duplicate = useDuplicateAgent();
  const publish = usePublishEntry({
    kind: 'agent',
    sourceId: agent?._id,
    name: agent?.name ?? '',
    summary: agent?.description ?? undefined,
  });

  if (isEphemeralAgent(agentId)) {
    return null;
  }

  const items: MenuItemProps[] = [
    ...(publish.item ? [publish.item] : []),
    {
      label: localize('com_agents_start_chat'),
      icon: <MessageCircle className="text-text-secondary size-4" aria-hidden="true" />,
      show: onStartChat != null,
      onClick: () => onStartChat?.(),
    },
    {
      label: localize('com_ui_remote_access'),
      icon: <KeyRound className="text-text-secondary size-4" aria-hidden="true" />,
      show: apiAccess != null,
      onClick: () => setManagingApi(true),
      hideOnClick: false,
      ref: apiRef,
      render: (props) => <button {...props} />,
    },
    {
      label: localize('com_ui_duplicate'),
      icon: <CopyPlus className="text-text-secondary size-4" aria-hidden="true" />,
      show: canDuplicate,
      onClick: () => duplicate.mutate({ agent_id: agentId }),
    },
    {
      separate: true,
      show:
        canDelete &&
        (canDuplicate || onStartChat != null || apiAccess != null || publish.item != null),
    },
    {
      label: localize('com_ui_delete_agent'),
      icon: <Trash2 className="text-text-secondary size-4" aria-hidden="true" />,
      show: canDelete,
      onClick: () => {
        const confirm = () => setDeleting(true);
        if (editor?.selection) editor.ask(confirm);
        else confirm();
      },
      /** A menu item that opens a dialog keeps the menu mounted and hands the dialog its
       *  own element, so focus has somewhere to return to. */
      hideOnClick: false,
      ref: deleteRef,
      render: (props) => <button {...props} />,
    },
  ];

  if (!hasItems(items)) {
    return null;
  }

  return (
    <>
      <More items={items} />
      {publish.dialog}
      {apiAccess != null && (
        <GenericGrantAccessDialog
          open={managingApi}
          onOpenChange={setManagingApi}
          triggerRef={apiRef}
          resourceDbId={apiAccess.resourceDbId}
          resourceId={agentId}
          resourceName={apiAccess.resourceName}
          resourceType={ResourceType.REMOTE_AGENT}
          extra={<Served agent={agent} />}
        />
      )}
      <DeleteAgentDialog
        open={deleting}
        onOpenChange={setDeleting}
        triggerRef={deleteRef}
        agent_id={agentId}
        setCurrentAgentId={setCurrentAgentId}
        createMutation={createMutation}
        onDeleted={() => setParams(withAgent())}
      />
    </>
  );
}
