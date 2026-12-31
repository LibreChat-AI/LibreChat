import { useState } from 'react';
import { CheckCircle2 } from 'lucide-react';
import { useFormContext } from 'react-hook-form';
import { imageGenTools } from 'librechat-data-provider';
import { Button, useToastContext } from '@librechat/client';
import { useUpdateUserPluginsMutation } from 'librechat-data-provider/react-query';
import type { TError, TPluginAction } from 'librechat-data-provider';
import type { ToolItem } from '../../items/types';
import type { AgentForm } from '~/common';
import PluginAuthForm from '~/components/Plugins/Store/PluginAuthForm';
import Choices, { useToolSecrets } from '~/components/Secrets/Choices';
import { useUninstallToolCredentials } from '../../hooks';
import { pluginNeedsAuth } from '../../items/auth';
import Background from '../../../Background';
import { useLocalize } from '~/hooks';

interface Props {
  item: ToolItem;
  agentId: string;
  onClose?: () => void;
}

/** Client mirror of the server's image-gen background exclusion
 *  (`EXCLUDED_BACKGROUND_TOOL_NAMES`): artifact-first tools whose files can't
 *  attach to an already-saved turn never get the switch. */
const isBackgroundEligibleTool = (toolId: string): boolean =>
  !imageGenTools.has(toolId) && toolId !== 'image_gen_oai' && toolId !== 'image_edit_oai';

export default function ToolSection({ item, agentId, onClose }: Props) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const { getValues, setValue } = useFormContext<AgentForm>();
  const updateUserPlugins = useUpdateUserPluginsMutation();
  const uninstallToolCredentials = useUninstallToolCredentials();

  const requiresAuth = !item.unavailable && pluginNeedsAuth(item.plugin);
  const [savedAuth, setSavedAuth] = useState(false);
  const [editing, setEditing] = useState(false);

  /** With a secret of the agent, nobody's own key is used. */
  const { isUsed } = useToolSecrets(agentId, item.id);
  const showForm = requiresAuth && !isUsed && (!savedAuth || editing);
  const showConfigured = requiresAuth && savedAuth && !editing;

  if (item.unavailable) {
    const handleRemove = () => {
      const current = (getValues('tools') ?? []) as string[];
      setValue(
        'tools',
        current.filter((tool) => tool !== item.id),
        { shouldDirty: true },
      );
      uninstallToolCredentials(item.id);
      onClose?.();
    };
    return (
      <div className="flex flex-col items-start gap-4">
        <p className="text-text-secondary text-sm leading-relaxed">
          {localize('com_ui_tools_unavailable_description')}
        </p>
        <Button type="button" variant="outline" onClick={handleRemove}>
          {localize('com_ui_tools_remove')}
        </Button>
      </div>
    );
  }

  /** Add this tool's pluginKey to the agent's tools so it becomes usable. */
  const enableTool = () => {
    const current = (getValues('tools') ?? []) as string[];
    if (!current.includes(item.id)) {
      setValue('tools', [...current, item.id], { shouldDirty: true });
    }
  };

  const handleSubmit = (data: TPluginAction) => {
    const hasAuth = data.auth != null && Object.keys(data.auth).length > 0;
    if (!hasAuth) {
      enableTool();
      setSavedAuth(true);
      setEditing(false);
      return;
    }
    updateUserPlugins.mutate(data, {
      onError: (error: unknown) => {
        showToast({
          message: (error as TError)?.message || localize('com_nav_plugin_auth_error'),
          status: 'error',
        });
      },
      onSuccess: () => {
        enableTool();
        setSavedAuth(true);
        setEditing(false);
        showToast({ message: localize('com_ui_tool_credentials_saved'), status: 'success' });
      },
    });
  };

  return (
    <div className="flex flex-col gap-5">
      {item.description ? (
        <p className="text-text-secondary max-h-40 overflow-y-auto text-sm leading-relaxed whitespace-pre-wrap">
          {item.description}
        </p>
      ) : (
        <p className="text-text-tertiary text-sm italic">
          {localize('com_ui_tools_no_description')}
        </p>
      )}
      {showConfigured && (
        <div className="border-border-light bg-surface-secondary flex items-center justify-between rounded-xl border px-3 py-2.5">
          <span className="text-text-primary flex items-center gap-2 text-sm font-medium">
            <CheckCircle2 className="text-status-success size-4" aria-hidden="true" />
            {localize('com_ui_tools_info_configured')}
          </span>
          <Button
            variant="quiet"
            size="xs"
            onClick={() => setEditing(true)}
            className="h-auto px-2 py-1 font-medium"
          >
            {localize('com_ui_edit')}
          </Button>
        </div>
      )}
      {showForm && (
        <PluginAuthForm
          plugin={item.plugin}
          isEntityTool
          isSaving={updateUserPlugins.isLoading}
          onCancel={editing ? () => setEditing(false) : undefined}
          onSubmit={handleSubmit}
        />
      )}
      <Choices agentId={agentId} toolKey={item.id} onUse={enableTool} />
      {isBackgroundEligibleTool(item.id) && (
        <Background
          toolIds={[item.id]}
          switchId="tool-background"
          labelKey="com_ui_tool_background"
          infoKey="com_nav_info_tool_background"
        />
      )}
    </div>
  );
}
