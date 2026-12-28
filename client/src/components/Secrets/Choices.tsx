import { useId, useRef, useState } from 'react';
import { Button, Dropdown } from '@librechat/client';
import type { AgentSecret, AgentSecretField, AgentSecretTool } from 'librechat-data-provider';
import type { Uses } from './uses';
import { findGone, findSecret, findUse, isLacking, switchField, useSaveUses } from './uses';
import { useAgentSecretsQuery } from '~/data-provider';
import { BLOCKED_TEXT, useFieldTitle } from './text';
import { useAgentPanelContext } from '~/Providers';
import { canHaveSecrets } from './shown';
import { useLocalize } from '~/hooks';
import { Panel } from '~/common';
import Editor from './Editor';
import { cn } from '~/utils';

/** A name of a secret has no such character, so none is taken for this choice. */
const NONE = '-';

/** What a tool of the agent asks for, and the agent's secrets. */
export function useToolSecrets(agentId: string, key: string) {
  const { agentsConfig } = useAgentPanelContext();
  const shown = canHaveSecrets(agentId, agentsConfig);
  const { data: listed } = useAgentSecretsQuery(agentId, shown);
  const isListed = listed == null || listed.tools.some(({ tool }) => tool === key);
  /** The agent has it only once it is saved, but its secrets can be chosen before. */
  const { data: asked } = useAgentSecretsQuery(agentId, shown && !isListed, key);
  const data = isListed ? listed : asked;
  const tool = shown ? data?.tools.find((item) => item.tool === key) : undefined;
  const isUsed = data?.secrets.some(({ uses }) => uses.fields?.some((use) => use.tool === key));
  return { data, tool, isUsed: isUsed === true };
}

function Field({
  tool,
  field,
  secrets,
  isUsed,
  saving,
  onChoose,
}: {
  tool: AgentSecretTool;
  field: AgentSecretField;
  secrets: AgentSecret[];
  isUsed: boolean;
  saving: boolean;
  onChoose: (secret: AgentSecret, uses: Uses) => void;
}) {
  const id = useId();
  const localize = useLocalize();
  const fieldTitle = useFieldTitle();
  const place = { tool: tool.tool, field: field.name };
  const chosen = findSecret(secrets, place);
  const isChanged = chosen != null && findUse(chosen, place)?.changed === true;
  const isOwn = tool.kind === 'mcp' && (tool.combines || !isUsed);
  const isMissing = isLacking(tool, field, secrets);

  let hint = '';
  if (isChanged) hint = localize('com_ui_secret_tool_changed');
  else if (chosen != null && !chosen.saved) {
    hint = localize('com_ui_secret_needs_value', { 0: chosen.name });
  } else if (chosen != null) hint = localize('com_ui_secret_choice_everyone');
  else if (isMissing) hint = localize('com_ui_secret_choice_missing');
  else if (!field.required) hint = localize('com_ui_secret_choice_optional');
  else if (isOwn) hint = localize('com_ui_secret_choice_own_info');

  const choose = (name: string) => {
    const next = secrets.find((secret) => secret.name === name);
    if (next != null) onChoose(next, switchField(next, place, true));
    else if (chosen != null) onChoose(chosen, switchField(chosen, place, false));
  };
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <span id={`${id}-title`} className="min-w-0 flex-1 basis-40 text-sm wrap-anywhere">
          {fieldTitle(field)}
        </span>
        <Dropdown
          variant="field"
          className="w-60 max-w-full max-sm:w-full"
          value={chosen?.name ?? NONE}
          disabled={saving}
          aria-labelledby={`${id}-title`}
          aria-describedby={`${id}-hint`}
          aria-invalid={isMissing || isChanged || chosen?.saved === false}
          sameWidth
          options={[
            {
              value: NONE,
              label: localize(isOwn ? 'com_ui_secret_choice_own' : 'com_ui_secret_choice_none'),
            },
            ...secrets.map(({ name }) => ({ value: name, label: name })),
          ]}
          onChange={choose}
        />
      </div>
      <p
        id={`${id}-hint`}
        className={cn(
          'min-h-4 text-xs',
          isMissing || isChanged || chosen?.saved === false
            ? 'text-status-error'
            : 'text-text-secondary',
        )}
      >
        {hint}
      </p>
      {isChanged && (
        <Button
          type="button"
          variant="outline"
          size="xs"
          className="self-start"
          disabled={saving}
          onClick={() => onChoose(chosen, switchField(chosen, place, true))}
        >
          {localize('com_ui_secret_choice_renew')}
        </Button>
      )}
    </div>
  );
}

/** In the settings of a tool or MCP server: which secret fills each thing that it asks for. */
export default function Choices({
  agentId,
  toolKey,
  onUse,
}: {
  agentId: string;
  /** A built-in tool by its key, or an MCP server with its prefix. */
  toolKey: string;
  /** After a secret was chosen for it. */
  onUse?: () => void;
}) {
  const id = useId();
  const localize = useLocalize();
  const { setActivePanel } = useAgentPanelContext();
  const ref = useRef<HTMLElement>(null);
  const [asked, setAsked] = useState<{ secret: AgentSecret; uses: Uses } | null>(null);
  const { data, tool, isUsed } = useToolSecrets(agentId, toolKey);
  const { change, saving } = useSaveUses(agentId, (secret, uses) => setAsked({ secret, uses }));
  if (data == null || tool == null || (tool.blocked === 'no_key' && !isUsed)) return null;

  const { secrets, audience, limits, tools } = data;
  const isBuiltin = tool.kind === 'builtin';
  return (
    <section
      ref={ref}
      tabIndex={-1}
      aria-labelledby={id}
      className="flex flex-col gap-3 outline-hidden"
    >
      <h3 id={id} className="text-sm font-medium">
        {localize('com_ui_secrets')}
      </h3>
      {tool.blocked != null && (
        <p className="text-text-secondary text-sm">{localize(BLOCKED_TEXT[tool.blocked])}</p>
      )}
      {isBuiltin && !isUsed && (
        <p className="text-text-secondary text-xs">{localize('com_ui_secret_choice_none_info')}</p>
      )}
      {tool.fields.map((field) => (
        <Field
          key={field.name}
          tool={tool}
          field={field}
          secrets={secrets}
          isUsed={isUsed}
          saving={saving != null}
          onChoose={(secret, uses) => {
            change(secret, uses, null);
            onUse?.();
          }}
        />
      ))}
      {findGone(tool, secrets).map(({ secret, place }) => (
        <div key={place.field} className="flex flex-col gap-1">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <span className="min-w-0 flex-1 basis-40 text-sm wrap-anywhere">{place.field}</span>
            <span className="text-text-secondary text-sm wrap-anywhere">{secret.name}</span>
            <Button
              type="button"
              variant="outline"
              size="xs"
              aria-label={localize('com_ui_secret_field_off_name', { 0: place.field })}
              disabled={saving != null}
              onClick={() => change(secret, switchField(secret, place, false), null)}
            >
              {localize('com_ui_secret_field_off')}
            </Button>
          </div>
          <p className="text-status-error min-h-4 text-xs">
            {localize('com_ui_secret_field_gone')}
          </p>
        </div>
      ))}
      <Button
        type="button"
        variant="link"
        size="bare-xs"
        className="self-start"
        onClick={() => setActivePanel(Panel.secrets)}
      >
        {localize('com_ui_secrets_open')}
      </Button>
      {asked != null && (
        <Editor
          agentId={agentId}
          secret={asked.secret}
          uses={asked.uses}
          tools={tools}
          audience={audience}
          maxNoteLength={limits.maxNoteLength}
          triggerRef={ref}
          onClose={() => setAsked(null)}
        />
      )}
    </section>
  );
}
