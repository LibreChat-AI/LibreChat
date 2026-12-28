import { useId, useState } from 'react';
import { Tools } from 'librechat-data-provider';
import { Button, Switch } from '@librechat/client';
import { Globe, Server, Code, Wrench } from 'lucide-react';
import type { AgentSecret, AgentSecretTool } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { Uses } from './uses';
import { findGone, findSecret, findUse, switchField } from './uses';
import { BLOCKED_TEXT, useFieldTitle, useToolName } from './text';
import { useLocalize } from '~/hooks';
import { Glyph } from './parts';
import { cn } from '~/utils';

/** A tool with more fields than this shows those that the secret fills, and the others on request. */
const MAX_FIELDS = 4;

function getIcon({ kind, tool }: AgentSecretTool) {
  if (kind === 'mcp') return Server;
  return tool === Tools.web_search ? Globe : Wrench;
}

/** One switch, with who it is for and what is worth knowing about it. */
function Row({
  glyph,
  title,
  within,
  detail,
  alert = false,
  checked,
  disabled = false,
  onChange,
}: {
  /** Left out for one of several fields, whose tool has its own line above. */
  glyph?: ReactNode;
  title: string;
  within?: string;
  detail?: string;
  alert?: boolean;
  checked: boolean;
  disabled?: boolean;
  onChange: (on: boolean, from: HTMLElement | null) => void;
}) {
  const id = useId();
  return (
    <div className={cn('flex min-h-11 items-center gap-2.5 py-1.5', !glyph && 'ps-9.5')}>
      {glyph}
      <span className="min-w-0 flex-1">
        <span id={`${id}-title`} className={cn('block text-sm', glyph && 'font-medium')}>
          {within && <span className="sr-only">{`${within}: `}</span>}
          {title}
        </span>
        {detail && (
          <span
            id={`${id}-detail`}
            className={cn(
              'block text-xs wrap-anywhere',
              alert ? 'text-status-error' : 'text-text-secondary',
            )}
          >
            {detail}
          </span>
        )}
      </span>
      <Switch
        aria-labelledby={`${id}-title`}
        aria-describedby={detail ? `${id}-detail` : undefined}
        checked={checked}
        disabled={disabled}
        onCheckedChange={(on) => {
          const from = document.activeElement;
          onChange(on, from instanceof HTMLElement ? from : null);
        }}
      />
    </div>
  );
}

function ToolRows({
  tool,
  secret,
  secrets,
  saving,
  onChange,
}: {
  tool: AgentSecretTool;
  secret: AgentSecret;
  secrets: AgentSecret[];
  saving?: Uses;
  onChange: (uses: Uses, from: HTMLElement | null) => void;
}) {
  const localize = useLocalize();
  const toolName = useToolName();
  const fieldTitle = useFieldTitle();
  const name = toolName(tool);
  const glyph = <Glyph icon={getIcon(tool)} image={tool.icon} />;
  const used = (secret.uses.fields ?? []).filter((use) => use.tool === tool.tool);
  const hasMany = tool.fields.length > MAX_FIELDS;
  const [isOpen, setIsOpen] = useState(false);
  /** One that is switched off stays where it is, so that it can be switched on again. */
  const [first] = useState(used);
  if (tool.blocked != null) {
    return (
      <Row
        glyph={glyph}
        title={name}
        detail={localize(BLOCKED_TEXT[tool.blocked])}
        checked={used.length > 0}
        disabled={used.length === 0 || saving != null}
        onChange={(_on, from) => {
          const fields = (secret.uses.fields ?? []).filter((use) => use.tool !== tool.tool);
          onChange(
            {
              coding: secret.uses.coding,
              fields: fields.map(({ tool: other, field }) => ({ tool: other, field })),
            },
            from,
          );
        }}
      />
    );
  }

  const gone = findGone(tool, [secret]);
  const isSingle = tool.fields.length === 1 && gone.length === 0;
  const shown = tool.fields.filter(
    ({ name: field }) =>
      !hasMany || isOpen || [...first, ...used].some((use) => use.field === field),
  );
  const toggle = isOpen
    ? localize('com_ui_show_less')
    : localize('com_ui_secret_fields_all', { 0: tool.fields.length });
  return (
    <>
      {!isSingle && (
        <div className="flex min-h-11 items-center gap-2.5 py-1.5">
          {glyph}
          <span className="min-w-0 flex-1 text-sm font-medium">{name}</span>
          {hasMany && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              aria-expanded={isOpen}
              aria-label={`${name}: ${toggle}`}
              onClick={() => setIsOpen(!isOpen)}
            >
              {toggle}
            </Button>
          )}
        </div>
      )}
      {shown.map((field) => {
        const place = { tool: tool.tool, field: field.name };
        const isChanged = findUse(secret, place)?.changed === true;
        const other = findSecret(secrets, place);
        const isOther = other != null && other.name !== secret.name;
        const next = saving?.fields?.some(
          (use) => use.tool === place.tool && use.field === place.field,
        );
        let detail: string | undefined;
        if (isChanged) detail = localize('com_ui_secret_tool_changed');
        else if (isOther) detail = localize('com_ui_secret_tool_uses', { 0: other.name });
        return (
          <Row
            key={field.name}
            glyph={isSingle ? glyph : undefined}
            title={isSingle ? name : fieldTitle(field)}
            within={isSingle ? undefined : name}
            detail={detail}
            alert={isChanged}
            checked={next ?? (findUse(secret, place) != null && !isChanged)}
            disabled={saving != null}
            onChange={(on, from) => onChange(switchField(secret, place, on), from)}
          />
        );
      })}
      {gone.map(({ place }) => (
        <Row
          key={place.field}
          title={place.field}
          within={name}
          detail={localize('com_ui_secret_field_gone')}
          alert
          checked={
            saving == null ||
            saving.fields?.some((use) => use.tool === place.tool && use.field === place.field) ===
              true
          }
          disabled={saving != null}
          onChange={(_on, from) => onChange(switchField(secret, place, false), from)}
        />
      ))}
    </>
  );
}

/** Everything that can use a secret of the agent, each with its own switch. */
export default function Who({
  secret,
  secrets,
  tools,
  saving,
  onChange,
}: {
  secret: AgentSecret;
  secrets: AgentSecret[];
  tools: AgentSecretTool[];
  /** What the switches are on their way to, while it is saved. */
  saving?: Uses;
  onChange: (uses: Uses, from: HTMLElement | null) => void;
}) {
  const localize = useLocalize();
  const coding = saving?.coding ?? secret.uses.coding;
  const hasHost = secret.hosts.length > 0;
  const shown = tools.filter(
    ({ tool, attached }) => attached || secret.uses.fields?.some((use) => use.tool === tool),
  );
  const groups = [
    { kind: 'mcp', label: localize('com_ui_secret_mcp_servers') },
    { kind: 'builtin', label: localize('com_ui_secret_builtin_tools') },
  ].map((group) => ({ ...group, tools: shown.filter(({ kind }) => kind === group.kind) }));
  return (
    <div className="border-border-light border-t px-3 pb-2 sm:ps-10">
      <h3 className="pt-3 text-sm font-medium">{localize('com_ui_secret_who')}</h3>
      <Row
        glyph={<Glyph icon={Code} />}
        title={localize('com_ui_run_code')}
        detail={
          hasHost
            ? localize('com_ui_secret_used_as', { 0: secret.name })
            : localize('com_ui_secret_needs_host')
        }
        checked={coding}
        disabled={saving != null || (!hasHost && !coding)}
        onChange={(on, from) => onChange({ coding: on }, from)}
      />
      {groups.map(
        (group) =>
          group.tools.length > 0 && (
            <section key={group.kind} aria-label={group.label}>
              <h4 className="text-text-secondary pt-3 pb-1 text-xs font-medium">{group.label}</h4>
              {group.tools.map((tool) => (
                <ToolRows
                  key={tool.tool}
                  tool={tool}
                  secret={secret}
                  secrets={secrets}
                  saving={saving}
                  onChange={onChange}
                />
              ))}
            </section>
          ),
      )}
    </div>
  );
}
