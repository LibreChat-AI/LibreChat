import { useState } from 'react';
import { Button, Checkbox } from '@librechat/client';
import {
  EModelEndpoint,
  MAX_ADDITIONAL_CODE_WORKSPACES,
  isCodeWorkspaceCheckoutAvailable,
} from 'librechat-data-provider';
import type { CodeWorkspaceSelection, TConversation } from 'librechat-data-provider';
import CodeWorkspaceMenu from '~/components/Chat/Input/CodeWorkspaceMenu';
import useCodeWorkspace from '~/hooks/Agents/useCodeWorkspace';
import { useLocalize } from '~/hooks';

export default function Workspaces({
  agentId,
  selections,
  onApply,
  onCancel,
}: {
  agentId: string;
  selections: CodeWorkspaceSelection[] | null;
  onApply: (selections: CodeWorkspaceSelection[]) => void;
  onCancel: () => void;
}) {
  const localize = useLocalize();
  const [draft, setDraft] = useState<TConversation | null>(() => ({
    conversationId: 'new',
    endpoint: EModelEndpoint.agents,
    endpointType: EModelEndpoint.agents,
    agent_id: agentId,
    title: 'New Chat',
    createdAt: '',
    updatedAt: '',
    ...(selections != null && { codeEnvironmentMode: 'attached', codeWorkspaces: selections }),
  }));
  const workspace = useCodeWorkspace(draft);
  const selected = workspace.mode === 'without_attached' ? undefined : workspace.selections;
  const ready = workspace.required && selected != null && selected.length > 0;
  const toggle = (selection: CodeWorkspaceSelection, id: string, checked: boolean) => {
    const base = selected ?? [];
    const { additionalWorkspaceIds = [], ...primary } = selection;
    const next = checked
      ? [...additionalWorkspaceIds, id]
      : additionalWorkspaceIds.filter((existing) => existing !== id);
    setDraft(
      (current) =>
        current && {
          ...current,
          codeEnvironmentMode: 'attached',
          codeWorkspaces: base.map((value) =>
            value.environmentId === selection.environmentId
              ? { ...primary, ...(next.length > 0 && { additionalWorkspaceIds: next }) }
              : value,
          ),
        },
    );
  };

  return (
    <div className="space-y-2">
      {workspace.visible ? (
        <CodeWorkspaceMenu setConversation={setDraft} workspace={workspace} disabled={false} />
      ) : (
        <p role="status" className="text-text-secondary text-xs">
          {localize('com_ui_events_workspaces_unavailable')}
        </p>
      )}
      {selected != null &&
        workspace.environments.map(({ environment, state, workspaces }) => {
          const selection = selected.find(({ environmentId }) => environmentId === environment.id);
          if (
            state !== 'ready' ||
            selection == null ||
            workspaces.length < 2 ||
            environment.configSchema?.workspaces?.allowAdditionalWorkspaces !== true
          )
            return null;
          return (
            <fieldset key={environment.id} className="space-y-1">
              <legend className="text-sm">
                {localize('com_ui_events_workspaces_additional', {
                  0: environment.name ?? environment.id,
                })}
              </legend>
              {workspaces
                .filter(({ id }) => id !== selection.workspaceId)
                .map((descriptor) => {
                  const { id, name } = descriptor;
                  const attached = selection.additionalWorkspaceIds ?? [];
                  const checked = attached.includes(id);
                  return (
                    <label key={id} className="flex items-center gap-2 text-sm">
                      <Checkbox
                        aria-label={name ?? id}
                        checked={checked}
                        disabled={
                          !checked &&
                          (attached.length >= MAX_ADDITIONAL_CODE_WORKSPACES ||
                            !isCodeWorkspaceCheckoutAvailable(
                              selection,
                              descriptor,
                              environment.configSchema?.workspaces?.allowCheckoutSelection === true,
                            ))
                        }
                        onCheckedChange={(value) => toggle(selection, id, value === true)}
                      />
                      {name ?? id}
                    </label>
                  );
                })}
            </fieldset>
          );
        })}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          disabled={!ready}
          onClick={() => ready && onApply(selected)}
        >
          {localize('com_ui_events_workspaces_apply')}
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
          {localize('com_ui_cancel')}
        </Button>
      </div>
    </div>
  );
}
