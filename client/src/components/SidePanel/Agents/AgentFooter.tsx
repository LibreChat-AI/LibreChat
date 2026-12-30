import { KeyRound, Store } from 'lucide-react';
import { useWatch, useFormContext } from 'react-hook-form';
import { Button, Spinner, TooltipAnchor, useMediaQuery } from '@librechat/client';
import { SystemRoles, ResourceType, PermissionBits } from 'librechat-data-provider';
import type { AgentForm, AgentPanelProps } from '~/common';
import type { SaveState } from './Page/Status';
import { useLocalize, useAuthContext, useShareScopes, useResourcePermissions } from '~/hooks';
import { WorkspaceActions, useWorkspace } from '~/components/Workspace/presentation';
import { SaveButton, SaveBar } from '~/components/Workspace/Page/Save';
import { usePublishEntry } from '~/components/Marketplace/Publish';
import { GenericGrantAccessDialog } from '~/components/Sharing';
import { useUpdateAgentMutation } from '~/data-provider';
import AdvancedButton from './Advanced/AdvancedButton';
import { FormStatus, StartLabel } from './Page/Status';
import VersionButton from './Version/VersionButton';
import { Panel, isEphemeralAgent } from '~/common';
import DuplicateAgent from './DuplicateAgent';
import AdminSettings from './AdminSettings';
import DeleteButton from './DeleteButton';
import Menu from './Page/Menu';
import Served from './Served';

export default function AgentFooter({
  activePanel,
  createMutation,
  updateMutation,
  setActivePanel,
  setCurrentAgentId,
  isAvatarUploading = false,
  remote = false,
  formId,
  save = 'saved',
  version,
  onStartChat,
}: Pick<
  AgentPanelProps,
  'setCurrentAgentId' | 'createMutation' | 'activePanel' | 'setActivePanel'
> & {
  updateMutation: ReturnType<typeof useUpdateAgentMutation>;
  isAvatarUploading?: boolean;
  /** The agent is bound to a runtime, also one that is not available here, and may have no model. */
  remote?: boolean;
  /** The form this footer saves, so its Save still submits from the page header. */
  formId?: string;
  /** Where the form stands against what is stored, shown beside Save on a page. */
  save?: SaveState;
  /** The stored version, named beside the saved state. */
  version?: number;
  /** Opens a chat with the stored agent, saving first when there are unsaved edits.
   *  Absent while there is nothing stored to run. */
  onStartChat?: () => void;
}) {
  const localize = useLocalize();
  const workspace = useWorkspace();
  /** A phone's header has room for the back link and Save; the rest stays on the page. */
  const compact = useMediaQuery('(max-width: 639px)');
  const { user } = useAuthContext();

  const methods = useFormContext<AgentForm>();

  const { control, formState } = methods;
  const agent = useWatch({ control, name: 'agent' });
  const agent_id = useWatch({ control, name: 'id' });
  const name = useWatch({ control, name: 'name' });
  const model = useWatch({ control, name: 'model' });
  /** The two things the server cannot create an agent without; Save waits for both
   *  instead of failing on submit. */
  const ready = (name ?? '').trim() !== '' && (remote || (model ?? '') !== '');
  const hasAccessToShareAgents = useShareScopes(ResourceType.AGENT).canShare;
  const hasAccessToShareRemoteAgents = useShareScopes(ResourceType.REMOTE_AGENT).canShare;
  const { hasPermission, isLoading: permissionsLoading } = useResourcePermissions(
    ResourceType.AGENT,
    agent?._id || '',
  );
  const { hasPermission: hasRemoteAgentPermission, isLoading: remotePermissionsLoading } =
    useResourcePermissions(ResourceType.REMOTE_AGENT, agent?._id || '');

  const publish = usePublishEntry({
    kind: 'agent',
    sourceId: agent_id && !isEphemeralAgent(agent_id) ? agent?._id : undefined,
    name: agent?.name ?? '',
    summary: agent?.description ?? undefined,
  });
  /** A listing is published from the stored agent, so unsaved edits are not in it. */
  const publishLabel = formState.isDirty
    ? localize('com_marketplace_publish_saved')
    : localize('com_marketplace_publish');

  const canShareThisAgent = hasPermission(PermissionBits.SHARE);
  const canEditThisAgent = hasPermission(PermissionBits.EDIT);
  const canDeleteThisAgent = hasPermission(PermissionBits.DELETE);
  const canShareRemoteAgent = hasRemoteAgentPermission(PermissionBits.SHARE);
  const isAdmin = user?.role === SystemRoles.ADMIN;
  const isSaving =
    save === 'saving' || createMutation.isLoading || updateMutation.isLoading || isAvatarUploading;
  const saveLabel = agent_id ? localize('com_ui_save') : localize('com_ui_create');
  const renderSaveButton = () => (
    <span className="t-icon-swap" data-state={isSaving ? 'b' : 'a'} aria-hidden={false}>
      <span className="t-icon" data-icon="a">
        {saveLabel}
      </span>
      <span className="t-icon" data-icon="b">
        <Spinner className="size-4" aria-hidden="true" />
      </span>
    </span>
  );

  const showButtons = activePanel === Panel.builder;

  /** Secondary actions share one group so they read as a set beside the primary Save. */
  const secondary = (
    <div
      role="group"
      aria-label={localize('com_ui_agent_actions')}
      className="flex flex-wrap items-center justify-end gap-2"
    >
      {(agent?.author === user?.id || user?.role === SystemRoles.ADMIN || canDeleteThisAgent) &&
        !permissionsLoading && (
          <DeleteButton
            agent_id={agent_id}
            setCurrentAgentId={setCurrentAgentId}
            createMutation={createMutation}
          />
        )}
      {(agent?.author === user?.id || isAdmin || canShareThisAgent) &&
        (hasAccessToShareAgents || isAdmin) &&
        !permissionsLoading && (
          <GenericGrantAccessDialog
            resourceDbId={agent?._id}
            resourceId={agent_id}
            resourceName={agent?.name ?? ''}
            resourceType={ResourceType.AGENT}
          />
        )}
      {publish.item && (
        <TooltipAnchor
          description={publishLabel}
          side="top"
          render={
            <Button
              ref={publish.item.ref}
              variant="outline"
              size="icon-theme"
              type="button"
              aria-label={publishLabel}
              onClick={publish.item.onClick as React.MouseEventHandler<HTMLButtonElement>}
            >
              <Store className="h-4 w-4" aria-hidden="true" />
            </Button>
          }
        />
      )}
      {publish.dialog}
      {(agent?.author === user?.id || user?.role === SystemRoles.ADMIN || canShareRemoteAgent) &&
        hasAccessToShareRemoteAgents &&
        !remotePermissionsLoading &&
        agent?._id && (
          <GenericGrantAccessDialog
            resourceDbId={agent?._id}
            resourceId={agent_id}
            resourceName={agent?.name ?? ''}
            resourceType={ResourceType.REMOTE_AGENT}
            extra={<Served agent={agent} />}
          >
            <TooltipAnchor
              description={localize('com_ui_remote_access')}
              render={
                <Button
                  variant="outline"
                  size="icon-theme"
                  type="button"
                  aria-label={localize('com_ui_remote_access')}
                >
                  <KeyRound className="h-4 w-4" aria-hidden="true" />
                </Button>
              }
            />
          </GenericGrantAccessDialog>
        )}
      {(agent?.author === user?.id || user?.role === SystemRoles.ADMIN || canEditThisAgent) &&
        !permissionsLoading && <DuplicateAgent agent_id={agent_id} />}
    </div>
  );

  const navigation = showButtons && (
    <>
      <AdvancedButton setActivePanel={setActivePanel} />
      {!!agent_id && <VersionButton setActivePanel={setActivePanel} />}
    </>
  );

  if (workspace) {
    const isOwner = agent?.author === user?.id || isAdmin;
    const saveButton = (thumb: boolean) => (
      <SaveButton
        label={saveLabel}
        formId={formId}
        saving={isSaving}
        thumb={thumb}
        disabled={!ready}
      />
    );
    return (
      <>
        {/* A phone keeps Save within reach of the thumb; the bar above keeps the rest. */}
        <SaveBar>{saveButton(true)}</SaveBar>
        <WorkspaceActions>
          {/* Not shown: Save and the inline messages carry it. It stays as the live region
            that tells a screen reader the agent is saving, saved or not saved. */}
          <FormStatus state={save} version={version} className="sr-only" />
          {agent_id && !permissionsLoading && (
            <Menu
              agentId={agent_id}
              agent={agent}
              canDuplicate={isOwner || canEditThisAgent}
              canDelete={isOwner || canDeleteThisAgent}
              apiAccess={
                (isOwner || canShareRemoteAgent) &&
                hasAccessToShareRemoteAgents &&
                !remotePermissionsLoading &&
                agent?._id
                  ? { resourceDbId: agent._id, resourceName: agent.name ?? '' }
                  : undefined
              }
              onStartChat={compact ? onStartChat : undefined}
              setCurrentAgentId={setCurrentAgentId}
              createMutation={createMutation}
            />
          )}
          {(isOwner || canShareThisAgent) &&
            (hasAccessToShareAgents || isAdmin) &&
            !permissionsLoading && (
              <GenericGrantAccessDialog
                showPeople
                compact
                resourceDbId={agent?._id}
                resourceId={agent_id}
                resourceName={agent?.name ?? ''}
                resourceType={ResourceType.AGENT}
              />
            )}
          {onStartChat && (
            <span data-agent-start="" className="max-sm:hidden">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={isSaving}
                onClick={onStartChat}
              >
                <StartLabel />
              </Button>
            </span>
          )}
          {saveButton(false)}
        </WorkspaceActions>
      </>
    );
  }

  return (
    <div className="mb-1 flex w-full flex-col gap-2">
      {/* Equal halves while both labels fit, stacked when a translation is too long. */}
      {showButtons && <div className="flex flex-wrap gap-2">{navigation}</div>}
      {user?.role === SystemRoles.ADMIN && showButtons && <AdminSettings />}
      {/* One group at the end of the row: equal squares for the icon actions, and Save
        last at their height. Like the Parameters footer, the row wraps when the panel
        cannot hold it, so no action is pushed past its edge. */}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {/* A new agent has nothing to delete, share or copy yet, so the group would only
            hold the button off the full width. */}
        {!!agent_id && secondary}
        {/* Submit Button */}
        <Button
          /* Rests as an outline until it can create, like the page's Save: a dimmed green
             reads as a muddy label on a dark panel. */
          variant={ready || isSaving ? 'submit' : 'outline'}
          size="sm"
          /* Fills what the row leaves, the whole width when there is nothing beside it
             or when it wraps below the others. */
          className="min-w-20 flex-auto"
          type="submit"
          disabled={isSaving || !ready}
          aria-busy={isSaving}
          aria-label={saveLabel}
        >
          {renderSaveButton()}
        </Button>
      </div>
    </div>
  );
}
