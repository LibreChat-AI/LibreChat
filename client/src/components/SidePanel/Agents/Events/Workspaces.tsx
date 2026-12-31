import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button, Checkbox } from '@librechat/client';
import {
  EModelEndpoint,
  MAX_ADDITIONAL_CODE_WORKSPACES,
  isCodeWorkspaceCheckoutAvailable,
} from 'librechat-data-provider';
import type { CodeWorkspaceSelection, TConversation } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import CodeWorkspaceMenu from '~/components/Chat/Input/CodeWorkspaceMenu';
import useCodeWorkspace from '~/hooks/Agents/useCodeWorkspace';
import { useLocalize } from '~/hooks';

/** The unsent agent chat the workspace picker reads its choices from. */
function agentDraft(agentId: string, selections: CodeWorkspaceSelection[] | null): TConversation {
  return {
    conversationId: 'new',
    endpoint: EModelEndpoint.agents,
    endpointType: EModelEndpoint.agents,
    agent_id: agentId,
    title: 'New Chat',
    createdAt: '',
    updatedAt: '',
    ...(selections != null && { codeEnvironmentMode: 'attached', codeWorkspaces: selections }),
  };
}

export default function Workspaces({
  agentId,
  selections,
  onApply,
  onCancel,
  saving = false,
  persists = false,
}: {
  agentId: string;
  selections: CodeWorkspaceSelection[] | null;
  onApply: (selections: CodeWorkspaceSelection[]) => void;
  onCancel: () => void;
  saving?: boolean;
  persists?: boolean;
}) {
  const localize = useLocalize();
  const [draft, setDraft] = useState<TConversation | null>(() => agentDraft(agentId, selections));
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
        <CodeWorkspaceMenu
          setConversation={setDraft}
          workspace={workspace}
          disabled={saving}
          named
        />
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
                          saving ||
                          (!checked &&
                            (attached.length >= MAX_ADDITIONAL_CODE_WORKSPACES ||
                              !isCodeWorkspaceCheckoutAvailable(
                                selection,
                                descriptor,
                                environment.configSchema?.workspaces?.allowCheckoutSelection ===
                                  true,
                              )))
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
          disabled={!ready || saving}
          onClick={() => ready && onApply(selected)}
        >
          {localize(persists ? 'com_ui_events_workspaces_save' : 'com_ui_events_workspaces_apply')}
        </Button>
        <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={onCancel}>
          {localize(persists ? 'com_ui_events_workspaces_cancel' : 'com_ui_cancel')}
        </Button>
      </div>
    </div>
  );
}

/** The same subscription workspace settings in the automation editor and Tool access. */
export function WorkspaceFields({
  agentId,
  selections,
  editing,
  onEdit,
  onChange,
  readOnly = false,
  disabled = false,
  saving = false,
  persists = false,
  note,
}: {
  agentId: string;
  selections: CodeWorkspaceSelection[] | null;
  editing: boolean;
  onEdit: (editing: boolean) => void;
  onChange: (selections: CodeWorkspaceSelection[] | null) => void;
  readOnly?: boolean;
  disabled?: boolean;
  saving?: boolean;
  persists?: boolean;
  note?: TranslationKeys;
}) {
  const localize = useLocalize();
  const title = useId();
  const blank = useMemo(() => agentDraft(agentId, null), [agentId]);
  const workspace = useCodeWorkspace(blank);
  /** With nothing chosen and no machine to choose from, the section would hold nothing. */
  const shown =
    editing || selections != null || (workspace.visible && workspace.environments.length > 0);
  const section = useRef<HTMLElement>(null);
  const choose = useRef<HTMLButtonElement>(null);
  const switched = useRef(false);
  useLayoutEffect(() => {
    if (switched.current === editing) return;
    switched.current = editing;
    if (editing) section.current?.focus();
    else choose.current?.focus();
  }, [editing]);
  if (!shown) return null;
  return (
    <section ref={section} tabIndex={-1} aria-labelledby={title} className="space-y-2">
      <h3 id={title} className="text-sm font-medium">
        {localize('com_ui_events_workspaces')}
      </h3>
      <p className="text-text-secondary text-xs">
        {localize(
          note ??
            (persists ? 'com_ui_events_workspaces_grant_note' : 'com_ui_events_workspaces_note'),
        )}
      </p>
      {(selections != null || persists) && (
        <p className="text-text-secondary text-xs break-words">
          {selections?.length
            ? selections
                .map(({ workspaceId, additionalWorkspaceIds }) =>
                  [workspaceId, ...(additionalWorkspaceIds ?? [])].join(', '),
                )
                .join('; ')
            : localize('com_ui_events_workspaces_none')}
        </p>
      )}
      {!readOnly &&
        (editing ? (
          <Workspaces
            agentId={agentId}
            selections={selections}
            onApply={onChange}
            onCancel={() => onEdit(false)}
            saving={saving}
            persists={persists}
          />
        ) : (
          <div className="flex flex-wrap gap-2">
            <Button
              ref={choose}
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled || saving}
              onClick={() => onEdit(true)}
            >
              {localize('com_ui_code_workspace_choose')}
            </Button>
            {selections != null && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={disabled || saving}
                onClick={() => onChange(null)}
              >
                {localize(persists ? 'com_ui_events_workspaces_remove' : 'com_ui_clear')}
              </Button>
            )}
          </div>
        ))}
    </section>
  );
}
